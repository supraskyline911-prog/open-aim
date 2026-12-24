// openvaim-rawinput: reads unaccelerated relative motion straight from Linux evdev mouse
// devices and writes one line per HID report: `<dx> <dy> <unix_microseconds>`.
//
// Chromium on Linux refuses requestPointerLock({unadjustedMovement:true}) (X11/XWayland and
// Wayland both report NotSupportedError), so the browser applies compositor pointer
// acceleration to locked mouse movement. Reading /dev/input/event* gives the exact counts a
// game using Raw Input on Windows sees, which is what VALORANT's 0.07 deg/count sensitivity
// is defined on.
//
// Usage:
//   openvaim-rawinput [--include-virtual] [--devices event3,event13] [--list]
//
// stdout protocol:
//   RDY event3,event13     devices currently being read (emitted at start and on change)
//   <dx> <dy> <t_us>       accumulated REL_X/REL_Y at each SYN_REPORT
// stderr carries human-readable diagnostics only.

use std::collections::HashSet;
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const EV_SYN: u16 = 0x00;
const EV_REL: u16 = 0x02;
const REL_X: u16 = 0x00;
const REL_Y: u16 = 0x01;
const SYN_REPORT: u16 = 0x00;
const SYN_DROPPED: u16 = 0x03;
const INPUT_EVENT_BYTES: usize = 24;

#[derive(Clone)]
struct DeviceInfo {
    path: PathBuf,
    event: String,
    name: String,
}

fn hex_bits(value: &str) -> u64 {
    // evdev bitmaps have the most significant word first in /proc/bus/input/devices.
    // We only care about low bits (REL_X/REL_Y/EV_REL/EV_KEY/ABS presence).
    let cleaned = value.trim();
    let last = cleaned.split_whitespace().last().unwrap_or("0");
    u64::from_str_radix(last, 16).unwrap_or(0)
}

fn hex_any(value: &str) -> bool {
    value.split_whitespace().any(|w| u64::from_str_radix(w, 16).unwrap_or(0) != 0)
}

fn parse_devices(include_virtual: bool) -> Vec<DeviceInfo> {
    let text = match fs::read_to_string("/proc/bus/input/devices") {
        Ok(v) => v,
        Err(err) => {
            eprintln!("rawinput: cannot read /proc/bus/input/devices: {err}");
            return Vec::new();
        }
    };
    let mut out = Vec::new();
    let mut name = String::new();
    let mut handlers = String::new();
    let mut ev: Option<String> = None;
    let mut rel: Option<String> = None;
    let mut abs: Option<String> = None;
    let mut key: Option<String> = None;
    let mut flush = |name: &str, handlers: &str, ev: &Option<String>, rel: &Option<String>, abs: &Option<String>, key: &Option<String>| {
        let Some(ev) = ev else { return };
        let Some(rel) = rel else { return };
        let event = handlers
            .split_whitespace()
            .find(|h| h.starts_with("event"))
            .map(|s| s.to_string());
        let Some(event) = event else { return };
        let ev_mask = hex_bits(ev);
        let rel_mask = hex_bits(rel);
        let has_rel = ev_mask & 0x02 != 0; // EV_REL
        let has_key = ev_mask & 0x01 != 0; // EV_KEY
        let has_xy = rel_mask & 0x03 == 0x03; // REL_X | REL_Y
        let has_abs = abs.as_deref().map(hex_any).unwrap_or(false);
        let has_btn = key.as_deref().map(hex_any).unwrap_or(false);
        let lower = name.to_ascii_lowercase();
        let virtual_name = lower.contains("ydotool")
            || lower.contains("uinput")
            || lower.contains("virtual")
            || lower.contains("xwayland");
        if has_rel && has_key && has_xy && !has_abs && has_btn && (include_virtual || !virtual_name) {
            out.push(DeviceInfo {
                path: PathBuf::from(format!("/dev/input/{event}")),
                event,
                name: name.to_string(),
            });
        }
    };
    for line in text.lines() {
        if line.trim().is_empty() {
            flush(&name, &handlers, &ev, &rel, &abs, &key);
            name.clear();
            handlers.clear();
            ev = None;
            rel = None;
            abs = None;
            key = None;
            continue;
        }
        if let Some(rest) = line.strip_prefix("N: Name=") {
            name = rest.trim().trim_matches('"').to_string();
        } else if let Some(rest) = line.strip_prefix("H: Handlers=") {
            handlers = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("B: EV=") {
            ev = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("B: REL=") {
            rel = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("B: ABS=") {
            abs = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("B: KEY=") {
            key = Some(rest.trim().to_string());
        }
    }
    flush(&name, &handlers, &ev, &rel, &abs, &key);
    out
}

#[repr(C)]
#[derive(Clone, Copy)]
struct TimeVal {
    tv_sec: i64,
    tv_usec: i64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct InputEvent {
    time: TimeVal,
    kind: u16,
    code: u16,
    value: i32,
}

fn now_micros() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

fn read_device(mut file: File, event: String, active: Arc<Mutex<HashSet<String>>>) {
    let mut buf = [0u8; INPUT_EVENT_BYTES];
    let mut dx: i64 = 0;
    let mut dy: i64 = 0;
    let mut out = io::stdout();
    loop {
        match file.read_exact(&mut buf) {
            Ok(()) => {}
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => {
                if err.kind() != io::ErrorKind::UnexpectedEof {
                    eprintln!("rawinput: {event} closed: {err}");
                }
                active.lock().unwrap().remove(&event);
                return;
            }
        }
        // SAFETY: InputEvent is plain old data matching the 24-byte Linux input_event layout.
        let ev: InputEvent = unsafe { std::ptr::read_unaligned(buf.as_ptr() as *const InputEvent) };
        match ev.kind {
            EV_REL => match ev.code {
                REL_X => dx += ev.value as i64,
                REL_Y => dy += ev.value as i64,
                _ => {}
            },
            EV_SYN => match ev.code {
                SYN_REPORT => {
                    if dx != 0 || dy != 0 {
                        // Timestamp at report completion, which is as close to the HID IRQ as
                        // userspace can observe; Electron forwards this for latency accounting.
                        let line = format!("{dx} {dy} {}\n", now_micros());
                        let mut lock = out.lock();
                        if lock.write_all(line.as_bytes()).is_err() {
                            active.lock().unwrap().remove(&event);
                            return;
                        }
                        let _ = lock.flush();
                        dx = 0;
                        dy = 0;
                    }
                }
                SYN_DROPPED => {
                    dx = 0;
                    dy = 0;
                }
                _ => {}
            },
            _ => {}
        }
    }
}

fn main() {
    let mut include_virtual = false;
    let mut list_only = false;
    let mut forced: Option<HashSet<String>> = None;
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--include-virtual" => include_virtual = true,
            "--list" => list_only = true,
            "--devices" => {
                if let Some(v) = args.next() {
                    forced = Some(v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect());
                }
            }
            "--help" | "-h" => {
                eprintln!("openvaim-rawinput [--include-virtual] [--devices event3,event13] [--list]");
                return;
            }
            other => eprintln!("rawinput: ignoring argument {other}"),
        }
    }
    if env::var("OPENVAIM_RAW_INCLUDE_VIRTUAL").ok().as_deref() == Some("1") {
        include_virtual = true;
    }
    if forced.is_none() {
        if let Ok(v) = env::var("OPENVAIM_RAW_DEVICES") {
            let set: HashSet<String> = v.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
            if !set.is_empty() {
                forced = Some(set);
            }
        }
    }
    let discover = || -> Vec<DeviceInfo> {
        let mut devices = parse_devices(include_virtual);
        if let Some(forced) = &forced {
            devices.retain(|d| forced.contains(&d.event));
        }
        devices
    };
    if list_only {
        let devices = discover();
        for d in &devices {
            println!("{} {} {}", d.event, d.path.display(), d.name);
        }
        return;
    }

    let active: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let announced: Arc<Mutex<HashSet<String>>> = Arc::new(Mutex::new(HashSet::new()));
    let online = Arc::new(AtomicBool::new(false));

    // Initial scan and announcement.
    let scan_and_start = |announce: bool| {
        let devices = discover();
        let mut started = Vec::new();
        for d in devices {
            let mut act = active.lock().unwrap();
            if act.contains(&d.event) {
                continue;
            }
            match OpenOptions::new().read(true).open(&d.path) {
                Ok(file) => {
                    act.insert(d.event.clone());
                    drop(act);
                    started.push(d.event.clone());
                    let event = d.event.clone();
                    let active2 = active.clone();
                    thread::spawn(move || read_device(file, event, active2));
                }
                Err(err) => {
                    drop(act);
                    if announce {
                        eprintln!("rawinput: cannot open {} ({}): {err}", d.path.display(), d.name);
                    }
                }
            }
        }
        if !started.is_empty() {
            let mut names = announced.lock().unwrap();
            for s in &started {
                names.insert(s.clone());
            }
            println!("RDY {}", names.iter().cloned().collect::<Vec<_>>().join(","));
            let _ = io::stdout().flush();
            for d in discover() {
                if started.contains(&d.event) {
                    eprintln!("rawinput: reading {} ({})", d.path.display(), d.name);
                }
            }
        }
        online.store(!active.lock().unwrap().is_empty(), Ordering::Relaxed);
    };
    scan_and_start(true);

    // Hot-plug: rescan every two seconds. New devices are announced; unplugged ones are removed
    // by their reader thread when it sees EOF, and the next announcement drops their names.
    loop {
        thread::sleep(Duration::from_secs(2));
        let before = active.lock().unwrap().len();
        let devices = discover();
        let mut added = false;
        for d in devices {
            let mut act = active.lock().unwrap();
            if act.contains(&d.event) {
                continue;
            }
            drop(act);
            if let Ok(file) = OpenOptions::new().read(true).open(&d.path) {
                let mut act = active.lock().unwrap();
                if act.insert(d.event.clone()) {
                    drop(act);
                    eprintln!("rawinput: hotplug reading {} ({})", d.path.display(), d.name);
                    let event = d.event.clone();
                    let active2 = active.clone();
                    thread::spawn(move || read_device(file, event, active2));
                    added = true;
                }
            }
        }
        let after = active.lock().unwrap();
        let mut names: Vec<String> = after.iter().cloned().collect();
        names.sort();
        drop(after);
        if added || names.len() != before {
            let mut ann = announced.lock().unwrap();
            if added || names.len() != ann.len() {
                ann.retain(|n| names.contains(n));
                for n in &names {
                    ann.insert(n.clone());
                }
                if names.is_empty() {
                    println!("RDY");
                } else {
                    // Only announce the full live set; readers of stdout replace their list.
                    let mut live: Vec<String> = names.clone();
                    live.sort();
                    println!("RDY {}", live.join(","));
                }
                let _ = io::stdout().flush();
            }
        }
        online.store(!names.is_empty(), Ordering::Relaxed);
    }
}
