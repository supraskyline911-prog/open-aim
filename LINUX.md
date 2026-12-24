# openVaim on CachyOS — build, measurements and verification

This file records what was changed for the Linux-only fork, how each claim was tested, and the before/after numbers. Raw JSON for every table is in [`benchmarks/`](benchmarks/).

## 1. Route chosen

| Candidate | Result |
| --- | --- |
| Windows C++/D3D11 engine via Wine/Proton + DXVK | Rejected: 5 GB+ Windows-only engine, Win32 host pipe/window ownership, D3D11 flip model, and no engine binary in the public source; every asset pack is built locally from a VALORANT install. |
| Native C++/Rust rewrite | Rejected: the web engine already implements all 90 drills, maps, bots, recoil, movement and results in Three.js; a rewrite could not match its feature set and VALORANT-accurate weapon data in the available time. |
| **Electron + bundled web engine + Linux-native input and defaults** | **Chosen.** One AppImage, full map/drill/results functionality, raw evdev mouse, tuned worker presentation. |

The Windows-only `native/` tree (C++/D3D11 engine, MSVC/vcpkg presets, installer, launcher), NSIS/portable build, PowerShell patch updater, Windows VALORANT settings importer, macOS wrapper files and Godot native-render launcher were removed. Statically imported JS stubs inside the hash-named upstream web bundle (`native-game-bridge.mjs`, `native-link.mjs`, `native-hitbox-attachments.mjs`) remain because the minified game imports them at module load; the native IPC API they call was removed from preload, so they are inert.

## 2. Test machine and headless setup

- OS: CachyOS, kernel `7.3.9-1-cachyos` (`PREEMPT_DYNAMIC`), KDE Plasma / KWin 6.8.4 Wayland session.
- CPU/RAM: AMD Ryzen 7 5700G, 16 logical CPUs, 31 GiB RAM.
- GPU: Intel Arc B580 (BMG G21), Mesa 26.3.3, Vulkan 1.4.363 (`VK_KHR_*`), Xe kernel driver.
- Physical desktop: primary DP-1 2560×1440 @ 280 Hz, secondary DP-2 2560×1440 @ 165 Hz. The physical desktop was not driven by any test or benchmark.
- Headless test bed: `weston 16.0.93 --backend=headless --renderer=gl --width=2560 --height=1440` on `/dev/dri/renderD128` (hardware Intel Arc B580 EGL/GLES), plus optional nested `gamescope 3.17.0` extracted from the CachyOS package with `--backend headless --expose-wayland -W 2560 -H 1440 -w 2560 -h 1440 -r 280`. X11 numbers use Weston's Xwayland (`--xwayland`) so they also reach the Intel GPU.
- **Important headless limits:** Weston/gamescope headless outputs refresh at 60 Hz and never scan out to a monitor. "Display-paced" therefore measures 60 FPS here, and a 280 Hz "Match display" run cannot be reproduced headlessly. The production defaults and all comparisons below therefore use the worker's **Unlimited** pacing (rendering faster than 280 Hz) plus the game's own 280 FPS cap as a separate check. KWin direct scanout/mailbox on the physical 280 Hz panel and a photodiode input-to-photon measurement were not exercised.
- All numbers below are at **2560×1440** (canvas 2560×1440, 16:9); runs that accidentally rendered at a different window size during gamescope bring-up were discarded.

## 3. What the Linux build adds

### 3.1 Raw mouse without pointer-lock acceleration

Chromium in Electron 44.9.2 rejects `requestPointerLock({unadjustedMovement:true})` on both Ozone Wayland and X11 (`NotSupportedError`), and plain pointer lock is pointer-accelerated (measured variable `movementX` for equal uinput steps). The game's own UI even shows its "system mouse acceleration is on" warning in that state.

- `tools/rawinput` (Rust, std only, 370 KiB stripped) selects physical mouse devices from `/proc/bus/input/devices` (EV_REL + REL_X/REL_Y + EV_KEY, no ABS/touchpads, virtual/ydotool devices skipped by default), reads `/dev/input/event*` and emits one line per HID report: `dx dy unix_us`. Hot-plug rescans every 2 s.
- `app/raw-input.js` spawns the helper (bundled at `resources/rawinput/openvaim-rawinput`), waits for the first `RDY`, forwards `(dx, dy, eventEpochMs)` over IPC, and restarts it on failure. `OPENVAIM_RAW_DEVICES` and `OPENVAIM_RAW_INCLUDE_VIRTUAL=1` exist for automation.
- `app/preload.js` exposes `window.__aimDesktop.rawMouse` (`available`, `devices`, `onDelta`). `app/site/local/threaded-game-bridge.mjs` subscribes to it and writes the exact deltas into the game's shared 1024-slot mouse ring (the same path the browser's raw pointer updates used), skipping Chromium's accelerated `pointerrawupdate` path entirely. A test-only `testMode`/`testDelta(dx,dy,t)` path and simulated lock (`rawLocked`) are enabled only with `OPENVAIM_RAW_TEST=1`; production builds request a real pointer lock and read real evdev.
- The main-thread engine path (`site/aim-ui/pointer-input.mjs` → `attachRawInput`) and both copies of `OkAdunfX.js` were patched the same way, so non-worker tasks (Target Workshop) use raw counts too.
- `app/linux.css` hides Chromium's acceleration notice, which no longer applies.

Helper check on this machine (final AppImage, real mode, no test flags):

```
RAW INPUT: event3, event10, event13
RAW INPUT: reading /dev/input/event3 (Compx 2.4G Wireless Receiver Mouse)
RAW INPUT: reading /dev/input/event10 (BY Tech Gaming Keyboard Mouse)
RAW INPUT: reading /dev/input/event13 (Logitech USB Receiver Mouse)
rawMouse = { available: true, devices: ["event3","event10","event13"], testMode: false }
```

Earlier helper test with `--include-virtual --devices event29`: `ydotool mousemove -x 100` / `-x 50 -y -20` / `-x -7 -y 3` produced exactly `100 0`, `50 -20`, `-7 3` in the helper's stdout, confirming no acceleration or rescaling in the helper.

### 3.2 Sensitivity and feel (VALORANT mapping)

- Hipfire: `yawPerCount = 0.07° × sensitivity`. Verified live: **+300 raw counts at sens 0.5 turned the camera −10.5° exactly** (`yaw −179.977° → 169.523°`, frame delta −10.500°).
- ADS: VALORANT's zoomed formula `0.07 × sens × multiplier / zoomMultiplier` lives in `BiMsX6Xn.js` (`dO`: `(isScoped ? t.scoped : t.ads) / i.zoomMultiplier`). Verified live: **+200 counts with Vandal ADS (1.25×, ADS multiplier 1.0) turned the camera −5.6°** (−7.0 / 1.25 = −5.6 exactly). Scoped weapons (Operator 2.5×/5×, Marshal/Outlaw 3.5×) use the same formula with `scopedSensitivity`; the multiplier values are the stock VALORANT defaults 1.0.
- cm/360: `360 / (sens × 0.07)` counts per 360°. At 800 DPI and sens 0.5: 10,285.714 counts = 32.66 cm/360°. `app/player-tools.js` already uses `yaw: 0.07` and `360 / (valorantSens * 0.07)`; `scripts/test-linux.cjs` locks those constants and the formula.
- 0.5 sensitivity, ADS 1.0, decimal inputs and the Sens tools converter are unchanged from upstream.

### 3.3 Window, pointer lock and fullscreen

Chromium/Ozone rejects pointer lock with `WrongDocumentError` if the aura window was made fullscreen at creation (observed on Wayland). `main.js` now:

- creates the window as a normal window sized to the primary display, frameless for Fullscreen/Borderless (`frame: !startFull`), shows it, then requests fullscreen and re-asserts content size/fullscreen after 150 ms and 600 ms;
- keeps `setContentSize(primaryBounds)` so compositors that defer fullscreen (gamescope nested) still give an exact 2560×1440 viewport.

### 3.4 CachyOS performance defaults

`app/linux-main.cjs` patches the shipped game bundle at read time (same mechanism as the upstream installer):

1. **GPU frames in flight = 3** (`const yE=3,a0=2,...` → `a0=3`): the renderer's `LL` fence queue (`gpuReady()`) defaulted to 2 in-flight frames. At 2560×1440 the 2-frame queue stalled on fence checks every other frame (measured 2–3 GPU retries on ~60% of slow frames). 3 in flight removes most stalls.
2. **Unlimited pacing by default** (`frameMode:"refresh"` → `"unlimited"` in the default display settings): with a GPU that renders 2× the 280 Hz refresh, the worker's own 280 FPS timer cap was less even (p99 7.6 ms) than rendering unpaced (p99 4.6–5.0 ms). F8 and Settings → Video → Frame mode still switch back to display pacing.
3. **Low-latency/desynchronized off:** Chromium refuses the attribute here (`__aimWorkerLowLatency = {requested:true, desynchronized:false, antialias:false}` even with `lowLatency:true`), matching upstream's Windows finding; keeping it off avoids the failed request.

F8 still toggles pacing and F9 still cycles map culling; the dev badge is hidden in packaged builds.

## 4. Functional verification (headless, final AppImage)

Command (headless Weston already running on the Intel GPU):

```bash
OPENVAIM_RAW_TEST=1 AIM_PERF_METER=1 AIM_PROFILE=/tmp/openvaim-test \
  app/dist/openVaim-CachyOS-x86_64.AppImage --remote-debugging-port=9228 &
node scripts/linux-headless-test.mjs --port 9228
```

Result on the final AppImage (sha256 `68f267e4…`): **7/7 checks passed**, recorded in `benchmarks/linux-headless-test.json`:

| Check | Measured |
| --- | --- |
| AppImage launches headless at 2560×1440 on Intel Arc B580 | `ANGLE (Intel, Mesa Intel(R) Arc(tm) B580 Graphics (BMG G21), OpenGL ES 3.2)`, raw bridge available |
| Round starts (Aim Rush — Layout 1) | HUD `SCORE 0 / TIME 5:00`, live worker frames |
| Raw hipfire: +300 counts at sens 0.5 | −10.500° (expected −10.5° = 300 × 0.07 × 0.5) |
| ADS (Vandal 1.25×): +200 counts while right mouse held | −5.600° (expected −5.6° = 200 × 0.07 × 0.5 ÷ 1.25) |
| Movement: hold W 450 ms | 1.509 m displacement |
| Shooting: steer to tracked bot NDC, fire burst | HIT RATE went from `—`/`0%` to `33%`/`100%` in two runs (hits registered) |
| Results: full 60 s Ascent pre-aim drill | Results overlay: `VALORANT TRAINING · COMPLETE`, `Time 60.0s`, `TIME'S UP · Time ran out · 14 left standing`, `Bots killed 0 / 14`, `Hit rate 0.0%`, `PLAY AGAIN`, `BACK TO VALORANT TRAINING` |

The HUD during the live round showed 436–535 FPS at 2560×1440 on the test bed.

## 5. Performance measurements

### 5.1 Workload and capture

`scripts/linux-benchmark.mjs` reloads to the lobby, opens **Aim Rush — Layout 1**, starts the round, waits 3 s warm-up, then runs 15 s of scripted input: raw mouse deltas every 16 ms (`dx = 20·sin(1.7·t) + 16·sin(0.37·t)`, `dy = 9·sin(1.13·t)` counts), continuous A/D/W/S strafing switching every 700 ms, and 230 ms Vandal trigger bursts every 1.15 s. All input is injected inside the page; no OS pointer/keyboard is touched.

The worker's own detailed capture (AIM_PERF_METER=1) writes `worker-frames.f64`; metrics use rows with `running=1` in the last 15 s before flush. 1% low = reciprocal of the mean of the slowest 1% frame intervals; 0.1% low likewise. GPU ms comes from `EXT_disjoint_timer_query_webgl2` samples in `timeline.jsonl` (75–76 samples per run). "Mean" is frames / captured interval sum.

### 5.2 Before → after (direct Wayland, ANGLE OpenGL, 2560×1440, Unlimited)

"Before" is the shipped upstream worker defaults with F8 Unlimited (queue depth 2, no Linux tuning). "After" is the final AppImage with CachyOS defaults (queue depth 3, Unlimited default). Files: `gl-unlimited-run1/2.json`, `baseline-gl-unlimited.json`, `final-appimage-defaults-run1/2.json`.

| Metric | Before (3 runs) | After: final AppImage (2 runs) |
| --- | --- | --- |
| Mean FPS | 367.3 – 391.0 | **597.9 – 612.2** |
| 1% low FPS | 133.8 – 167.8 | **186.8 – 193.3** |
| 0.1% low FPS | 76.4 – 127.4 | **148.8 – 157.7** |
| p50 frame | 2.2 – 2.4 ms | **1.3 – 1.4 ms** |
| p95 frame | 5.0 – 5.3 ms | **2.9 – 4.1 ms** |
| p99 frame | 5.5 – 6.3 ms | **4.6 – 5.0 ms** |
| Worst frame | 11.2 – 22.2 ms | **10.2 – 11.9 ms** |
| GPU timer (mean) | 1.38 – 1.45 ms | 1.41 – 1.44 ms |

Mean FPS rose ~57–67%, 1% lows ~12–44% (range overlap), 0.1% lows ~17–106%, and p99 frame time fell ~15–27%.

### 5.3 Why: GPU frames in flight

Direct Wayland + ANGLE OpenGL at 2560×1440, Unlimited, varying `al-exp-gpu-backpressure` (renderer's existing `LL` fence queue, max 3):

| Frames in flight | Mean FPS | 1% low | 0.1% low | p95 / p99 / worst | Verdict |
| --- | --- | --- | --- | --- | --- |
| 0 (no fence queue) | 637.2 | 21.7 | 2.4 | 2.2 / 3.0 / **3631.9 ms** | Rejected: multi-second GPU queue stall. |
| 1 | 188.5 | 118.7 | 77.5 | 6.8 / 7.5 / 18.5 ms | Rejected: frequent fence blocks. |
| 2 (upstream default) | 367–391 | 134–168 | 76–127 | 5.0–5.3 / 5.5–6.3 / 11–22 ms | Baseline. |
| **3 (chosen default)** | **590–615** | **190–197** | **141–158** | **2.9–3.8 / 4.6–4.9 / 9–12 ms** | **Kept.** |

Files: `gl-bp0-unlimited.json`, `gl-bp1-unlimited.json`, `gl-bp3-unlimited*.json`, `defaults-weston-gl-1440p.json`.

### 5.4 GPU backend / compositor / display-path comparison (2560×1440, Unlimited)

Queue depth 3 (tuned) unless noted; "queue 2" rows are the untuned defaults.

| Path | Renderer | Mean FPS | 1% low | 0.1% low | p95 / p99 ms | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| **Wayland, ANGLE OpenGL, queue 3 (shipped default)** | Mesa 26.3.3 GLES 3.2, Intel B580 | **598–615** | 187–197 | 149–158 | 2.9–4.1 / 4.6–5.0 | Chosen: tied-fastest, best p95/p99, no Vulkan/X11 cliff. |
| Wayland, ANGLE Vulkan, queue 3 | Intel ANV Vulkan 1.4.363 | 608–611 | 182–183 | 141–145 | 3.5–4.0 / 5.0 | Tied within noise; e.g. `vulkan-bp3-unlimited*.json`. |
| Wayland, OpenGL, queue 2 | — | 367–391 | 134–168 | 76–127 | 5.0–5.3 / 5.5–6.3 | Baseline. |
| Wayland, Vulkan, queue 2 | — | 367–376 | 153 | 102–128 | 5.2–5.3 / 5.7–6.1 | No gain before queue fix. |
| X11/Xwayland, OpenGL, queue 2 | Mesa GL 4.6 | 361.4 | 144.8 | 105.4 | 5.4 / 6.1 | Slightly behind Wayland; not used. |
| X11/Xwayland, Vulkan, queue 2 | Intel ANV | **42.4–43.6** | 24–25 | 23 | 33–35 / 38.5–38.6 | **Avoid:** ~28 ms frames under Xwayland with ANGLE Vulkan (reproduced twice). |
| Gamescope headless, OpenGL, queue 3 | Intel GLES 3.2 | 586–595 | 184–191 | 115–150 | 3.1–3.4 / 4.6–4.7 | No reliable gain over direct Wayland; not bundled. |
| Gamescope headless, Vulkan, queue 3 | Intel ANV | 594–625 | 185–188 | 150–151 | 3.5–3.8 / 4.9 | Same band; no consistent win, added complexity. |
| Gamescope headless, OpenGL, queue 2 | — | 377.3 | 155.4 | 121.2 | 5.1 / 5.9 | Untuned. |
| Gamescope headless, Vulkan, queue 2 | — | 363.9 | 150.9 | 121.2 | 5.3 / 6.1 | Untuned. |
| Gamescope headless, display-paced | — | 60.0 | 47.4 | 37.7 | 18.1 / 19.5 | 60 Hz headless output, so capped at 60. |
| Wayland, worker **280 FPS cap**, queue 3 | Intel GLES 3.2 | 275.1 | 115.3 | 91.9 | 4.2 / 7.6 | Worse tails than Unlimited on this GPU; not the default. |

Files: `gamescope-gl-bp3-1440p*.json`, `gamescope-vulkan-bp3-1440p*.json`, `x11-gl-unlimited.json`, `x11-vulkan-unlimited*.json`, `weston-gl-bp3-cap280-1440p.json`, `gamescope-vulkan-paced.json`.

Notes on present mode and latency extensions:

- **Present mode:** Electron's main process always passes `disable-gpu-vsync`; the worker's `lowLatency` option requests a desynchronized canvas, but Chromium on this Linux build reports `{requested:true, desynchronized:false, antialias:false}` (file `gl-cap280-lowlatency.json`), so no desynchronized/immediate present mode is available inside Electron here. Under direct Wayland and gamescope the compositor controls presentation (KWin/Weston/gamescope mailbox); the game's own "Unlimited" pacing simply keeps the latest frame fresh.
- **Vulkan low-latency extensions:** `vulkaninfo` lists neither `VK_NV_low_latency2` (NVIDIA-only) nor `VK_EXT_low_latency*` on this Intel Arc/Mesa ANV stack, so there is no Vulkan low-latency hint to enable. Chromium/WebGL exposes no equivalent hint.

### 5.5 Input-to-render latency

`scripts/linux-latency-probe.mjs` injects 50 spaced raw deltas (+24 counts, 90 ms apart) through the rawMouse bridge and measures the worker frame timestamp of the first frame whose camera yaw changed, minus the injection timestamp. This is **input → frame render submitted/complete** inside the game pipeline (page callback → shared ring → worker frame). It excludes the OS evdev helper read/IPC hop (sub-millisecond in real mode) and excludes GPU completion, compositor and scanout.

| Configuration (2560×1440, Unlimited) | Mean | p50 | p95 | p99 | GPU mean | Fence queue |
| --- | --- | --- | --- | --- | --- | --- |
| Gamescope OpenGL, queue 2 | 3.51 ms | 3.30 | 5.40 | 5.60 | 1.94 ms | max 2, completed 2910 |
| Gamescope OpenGL, queue 3 | **2.16 ms** | 2.00 | 4.10 | 4.90 | 1.46 ms | max 3, completed 4407 |
| Gamescope Vulkan, queue 2 | 3.60 ms | 3.50 | 5.50 | 6.50 | 1.65 ms | max 2, completed 2754 |
| Gamescope Vulkan, queue 3 | **2.26 ms** | 2.00 | 4.00 | 5.10 | 1.46 ms | max 3, completed 4882 |
| Direct Wayland OpenGL, queue 3 (explicit) | 2.11 ms | 1.90 | 3.60 | 5.20 | 1.57 ms | max 3, completed 4155 |
| Direct Wayland OpenGL, defaults | 2.86 ms | 2.70 | 5.00 | 5.40 | 1.53 ms | max 3, completed 4563 |
| Direct Wayland Vulkan, defaults | 2.45 ms | 2.00 | 4.90 | 6.20 | 1.71 ms | max 3, completed 4347 |
| Gamescope OpenGL, defaults | 2.59 ms | 2.50 | 4.00 | 4.10 | 1.53 ms | max 3, completed 4554 |
| **Final AppImage, defaults** | **2.37 ms** | **2.20** | **4.20** | **4.80** | **1.39 ms** | max 3, completed 4809 |

Queue depth 3 improved latency as well as throughput at 1440p: with depth 2 the worker blocked on fence checks and started the next frame later; with depth 3 fewer blocks occur and the input-bearing frame completes sooner (e.g. Gamescope OpenGL mean 3.51 → 2.16 ms, p99 5.60 → 4.90 ms).

**Input-to-photon:** photons were not captured (no high-speed camera or photodiode, and the compositor is headless). As a comparable proxy, taking `input → frame-render-complete + GPU mean + half of one 280 Hz refresh (1.79 ms)` gives **≈5.6 ms** for the final AppImage (2.37 + 1.39 + 1.79), versus ≈7.2 ms for the queue-2 Gamescope OpenGL baseline (3.51 + 1.94 + 1.79). Actual photon latency will additionally include the compositor's submit/scanout pipeline (game's default display-paced mode adds up to a full refresh); treat these as pipeline proxies, not photodiode measurements.

### 5.6 Frame-time shape

- Queue 2 baseline: interval alternates ~4.4 ms (GPU fence block, 2–3 `gpuRetries`) and ~1.1 ms (fence free), producing ~367–391 FPS mean but large p99 (5.5–6.3 ms) and 1% low (134–168).
- Queue 3: most intervals are 0.6–1.4 ms with 1% low 187–197 FPS and p99 4.6–5.0 ms; residual 4–5 ms outliers are Chromium OffscreenCanvas commit/compositor scheduling, not CPU simulation (simulation 0.09–0.13 ms, render 1.1–1.35 ms, draw 0.5–0.7 ms per frame).
- Headroom: at ~600 FPS mean the game renders ~2.1× per 280 Hz refresh, so a 280 Hz display-paced run has ample headroom even during the scripted flick/strafe/fire load; no render-scale or visual-quality reduction was needed (native 1440p, SMAA, shadows and viewmodel on).

## 6. Reproduce

```bash
# Build (also builds the Rust helper and removes staging files)
cd app && npm install && npm run build && npm test

# Headless GPU compositor for tests/benchmarks
mkdir -p /tmp/ov-xdg && chmod 700 /tmp/ov-xdg
XDG_RUNTIME_DIR=/tmp/ov-xdg weston --backend=headless --renderer=gl \
  --socket=wayland-bench --width=2560 --height=1440 --idle-time=0 --no-config &

# Launch the AppImage headless in test mode (no OS input is touched)
export XDG_RUNTIME_DIR=/tmp/ov-xdg WAYLAND_DISPLAY=wayland-bench
env -u DISPLAY OPENVAIM_RAW_TEST=1 AIM_PERF_METER=1 AIM_PROFILE=/tmp/ov-prof \
  app/dist/openVaim-CachyOS-x86_64.AppImage --remote-debugging-port=9228 &

# Functional checks (7/7), throughput benchmark, input-latency probe
node scripts/linux-headless-test.mjs --port 9228
node scripts/linux-benchmark.mjs --port 9228 --label "final-appimage-defaults" --mode unlimited --seconds 15
node scripts/linux-latency-probe.mjs --port 9228 --label "final-appimage-defaults" --count 50 --gap 90
```

Drop `OPENVAIM_RAW_TEST=1` (and point `AIM_PROFILE` anywhere) to launch the real build: it starts the bundled helper, reads physical mice and uses real pointer lock.

## 7. Known gaps

- KWin direct scanout/mailbox on the physical 280 Hz panel was not measured (testing was headless by request); the equivalent headless compositor paths (Weston, gamescope) were measured.
- Physical-mouse click → pointer lock was not re-run on the final AppImage after switching to headless testing; pointer lock was exercised functionally via the test-only lock, the real helper was verified reading the three physical mice from the mounted AppImage, and earlier plain pointer-lock acquisition was verified on Wayland with the raw helper active.
- No `.deb` is produced; `npm run build` yields only `openVaim-CachyOS-x86_64.AppImage`.
- Windows-only Workshop run replays and rebuilding published Studio drills without a local copy return a clear error; Windows VALORANT settings import and the auto-updater were removed rather than ported.
