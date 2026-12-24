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
- Physical desktop: primary DP-1 2560×1440 @ 280 Hz, secondary DP-2 2560×1440 @ 165 Hz. The physical desktop **was** driven in the real KDE Wayland validation (§4.2) with real raw-evdev input, real clicks and real keyboard navigation; render benchmarks and the closed-loop recovery suite remained headless, and KWin direct scanout on the physical 280 Hz panel is still not measured.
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

Helper check on this machine (final AppImage `5ce7a96b…`, real mode, no test flags, cold launch on the KDE Wayland desktop):

```
RAW INPUT: event7, event3
RAW INPUT: reading /dev/input/event3 (Compx 2.4G Wireless Receiver Mouse)
RAW INPUT: reading /dev/input/event7 (Logitech USB Receiver Mouse)
rawMouse = { available: true, devices: ["event7","event3"], testMode: false }
```

On the diagnostic relaunch for camera telemetry the real uinput relative mouse (`Desk Relative Mouse`, hot-plugged as `event25`) was also picked up and read by the real helper (`RAW INPUT: event7, event25, event3`); `OPENVAIM_RAW_TEST` and `OPENVAIM_RAW_INCLUDE_VIRTUAL` stayed unset and `testMode` remained false. An earlier helper check read event3/event10/event13 and confirmed exact raw counts with `--include-virtual`.

Earlier helper test with `--include-virtual --devices event29`: `ydotool mousemove -x 100` / `-x 50 -y -20` / `-x -7 -y 3` produced exactly `100 0`, `50 -20`, `-7 3` in the helper's stdout, confirming no acceleration or rescaling in the helper.

### 3.2 Sensitivity and feel (VALORANT mapping)

- Hipfire: `yawPerCount = 0.07° × sensitivity`. Verified live: **+300 raw counts at sens 0.5 turned the camera −10.5° exactly** (`yaw −179.977° → 169.523°`, frame delta −10.500°).
- ADS: VALORANT's zoomed formula `0.07 × sens × multiplier / zoomMultiplier` lives in `BiMsX6Xn.js` (`dO`: `(isScoped ? t.scoped : t.ads) / i.zoomMultiplier`). Verified live: **+200 counts with Vandal ADS (1.25×, ADS multiplier 1.0) turned the camera −5.6°** (−7.0 / 1.25 = −5.6 exactly). Scoped weapons (Operator 2.5×/5×, Marshal/Outlaw 3.5×) use the same formula with `scopedSensitivity`; the multiplier values are the stock VALORANT defaults 1.0.
- cm/360: `360 / (sens × 0.07)` counts per 360°. At 800 DPI and sens 0.5: 10,285.714 counts = 32.66 cm/360°. `app/player-tools.js` already uses `yaw: 0.07` and `360 / (valorantSens * 0.07)`; `scripts/test-linux.cjs` locks those constants and the formula.
- 0.5 sensitivity, ADS 1.0, decimal inputs and the Sens tools converter are unchanged from upstream.
- **Real-desktop re-verification (final AppImage, §4.2):** hipfire +100 raw counts at sens 0.5 turned **−3.5000°** (expected −3.5°); +20 counts pitch **−0.7000°** (expected −0.7°); Vandal ADS 1.25× +100 counts turned **−2.8000°** (expected −2.8°); Finder blind ADS 1.5× at sens 0.308 with multiplier 1.2 +100 counts turned **−1.7248°** (expected 0.07 × 0.308 × 1.2 / 1.5 = −1.7248°); Finder scope 2.5× at the same sens/multiplier +100 counts turned **−1.0349°** (expected 0.07 × 0.308 × 1.2 / 2.5 = −1.0349°). All measured from worker capture `cameraYawDeg/cameraPitchDeg` with real uinput counts read by the raw helper.

### 3.3 Window, pointer lock and fullscreen

Chromium/Ozone rejects pointer lock with `WrongDocumentError` if the aura window was made fullscreen at creation (observed on Wayland). `main.js` now:

- creates the window as a normal window sized to the primary display, frameless for Fullscreen/Borderless (`frame: !startFull`), shows it, then requests fullscreen and re-asserts content size/fullscreen after 150 ms and 600 ms;
- keeps `setContentSize(primaryBounds)` so compositors that defer fullscreen (gamescope nested) still give an exact 2560×1440 viewport.

### 3.4 CachyOS performance defaults

`app/linux-main.cjs` patches the shipped game bundle at read time (same mechanism as the upstream installer):

1. **GPU frames in flight = 3** (`const yE=3,a0=2,...` → `a0=3`): the renderer's `LL` fence queue (`gpuReady()`) defaulted to 2 in-flight frames. At 2560×1440 the 2-frame queue stalled on fence checks every other frame (measured 2–3 GPU retries on ~60% of slow frames). 3 in flight removes most stalls.
2. **Unlimited pacing by default** (`frameMode:"refresh"` → `"unlimited"` in the default display settings): with a GPU that renders 2× the 280 Hz refresh, the worker's own 280 FPS timer cap was less even (p99 7.6 ms) than rendering unpaced (p99 4.6–5.0 ms). A fresh-player audit found the bundle default was silently overwritten on first launch by the store's legacy migration in `Dc2Dm9E6.js` (`aim-refresh-default-v1` wrote `frameMode:'refresh'`), so a clean profile actually booted display-paced (59.9 FPS on the 60 Hz headless Weston). `linux-main.cjs` now marks that migration key without writing `refresh`; a fresh profile boots `pacing: unlimited`, `frameMode: unlimited` without F8. F8 and Settings → Video → Frame rate limit still switch pacing, and the old "Not recommended" warning was replaced with an honest note.
3. **Low-latency/desynchronized off:** Chromium refuses the attribute here (`__aimWorkerLowLatency = {requested:true, desynchronized:false, antialias:false}` even with `lowLatency:true`), matching upstream's Windows finding; keeping it off avoids the failed request.

F8 still toggles pacing and F9 still cycles map culling; the dev badge is hidden in packaged builds.

## 4. Functional verification (headless, final AppImage)

Command (headless Weston already running on the Intel GPU):

```bash
OPENVAIM_RAW_TEST=1 AIM_PERF_METER=1 AIM_PROFILE=/tmp/openvaim-test \
  app/dist/openVaim-CachyOS-x86_64.AppImage --remote-debugging-port=9228 &
node scripts/linux-headless-test.mjs --port 9228
```

Result on the current AppImage (sha256 `9a04014b…`, 2,051,426,350 bytes): **7/7 checks passed**, recorded in `benchmarks/linux-headless-test.json`:

| Check | Measured |
| --- | --- |
| AppImage launches headless at 2560×1440 on Intel Arc B580 | `ANGLE (Intel, Mesa Intel(R) Arc(tm) B580 Graphics (BMG G21), OpenGL ES 3.2)`, raw bridge available |
| Round starts (Aim Rush — Layout 1) | HUD `SCORE 0 / TIME 5:00`, live worker frames |
| Raw hipfire: +300 counts at sens 0.5 | −10.500° (expected −10.5° = 300 × 0.07 × 0.5) |
| ADS (Vandal 1.25×): +200 counts while right mouse held | −5.600° (expected −5.6° = 200 × 0.07 × 0.5 ÷ 1.25) |
| Movement: hold W 450 ms | 1.509 m displacement (1.541 m in the earlier run) |
| Shooting: steer to tracked bot NDC, fire burst | HIT RATE rose from `—` to `100%` on the final run |
| Results: full 60 s Ascent pre-aim drill | Results overlay: `VALORANT TRAINING · COMPLETE`, `Time 60.0s`, `TIME'S UP · Time ran out · 14 left standing`, `Bots killed 0 / 14`, `Hit rate 0.0%`, `PLAY AGAIN`, `BACK TO VALORANT TRAINING` (no shots fired) |

The HUD during the live round showed 436–535 FPS at 2560×1440 on the test bed.

### 4.1 Whole-app fresh-player audit (final AppImage)

`scripts/linux-whole-app-audit.mjs` cold-launched the prior accepted polish AppImage (`42c5bf9d…`, 1957.1 MiB; the `5ce7a96b…` build is validated in §4.2 and by the refreshed headless E2E evidence) from `/tmp/opencode/whole-audit-cwd` (different cwd) with a brand-new isolated profile, then played the whole journey over 31 checks — **31/31 passed** in `benchmarks/whole-app-polish-audit.json`.

- **Cold launch:** 0.96 s to page target / 1.81 s to the 2560×1440 lobby (Intel Arc B580, ANGLE GL on Wayland, raw test bridge); zero page exceptions, console errors or HTTP errors during startup and the 5 s telemetry timer; worker context confirmed `pacing:"unlimited"`, `frameMode:"unlimited"`, `maxFps:0` without F8.
- **Discoverability & responsive UI:** at 2560×1440 the red top-bar button now shows its **Sensitivity Finder** label (108 px) beside the target icon; Tools lists Sensitivity Finder / Sens tools / Backups; at 1366×768 the lobby has no horizontal overflow (`docW 1366`), the icon-only Finder + Tools stay visible, Tools menu and Finder intro fit on-screen with the start button reachable.
- **UI rough edges fixed from this audit:** the lobby bar had hidden the Finder label behind a generic `.es-bar > .es-bar-btn span` rule (now shown at ≥2000 px); the Language settings tab kept the previous tab's subtitle (now shows "Choose the language…" and restores on leave); native-only **Raw input buffer** and **NVIDIA Reflex** rows were visible dead toggles (hidden in `linux.css`); Video's **Unlimited** warning said "Not recommended" (replaced with an accurate latency/refresh note); offline telemetry POSTs (`desktop-seen`, `lock-events`, `plays/workshop/*`) returned console 404s (now local 204 no-ops); **Backups Restore** did not come back after quitting the AppImage (Electron `app.relaunch` started from the transient mount; new detached AppImage spawn waits for the single-instance lock and closes inherited DevTools/page sockets before exec).
- **Journey verified:** Sens tools math (800 DPI / 0.5 sens → 400 eDPI, 32.7 cm/360, 12.86 in/360, CS2 1.2 → 0.377 VALORANT) and Use in trainer; a full 60 s normal pre-aim drill → real results overlay → Back to lobby → recorded in Training history; full 25-trial Finder hipfire session (virtual player, opt 0.40/current 0.25 → **0.424**, +6.0%, Medium 65%) with pause after 2 trials → close → page reload (Resume Finder, original 0.25 restored) → paused screen → Resume continues at unseen t3 → results; Export JSON + Copy summary; Apply writes 0.424; page reload keeps it; **full AppImage quit/relaunch** (normal `aim:app:quit` lets Chromium flush) keeps 0.424 and history; replaying a normal Layout 1 drill measures **−2.968° per 100 counts** (expected −2.968° = 100 × 0.07 × 0.424); History View reopens the applied result, exports again, and **Undo** restores 0.250 and clears the applied outcome; **Backups Restore** on a clean manual backup relaunches automatically, resets sensitivity to 0.5 and history to 0, and creates `before restore` + `launch` backups. Zero console/page/HTTP errors across the whole journey.

### 4.2 Real KDE Wayland desktop validation (accepted baseline build 5ce7a96b…)

On 24 Dec 2026 the accepted baseline AppImage (`app/dist/openVaim-CachyOS-x86_64.AppImage` at commit `3ca2ab42`, 1957.1 MiB, 2,052,143,608 bytes, sha256 `5ce7a96b0f29a8dca42d4f9daa376d3d3bf84f51a9b8c9c41cf2f044a1a0c4fd`) was validated on the real KDE Plasma / KWin 6.8.4 Wayland desktop (primary 2560×1440, Intel Arc B580) with no headless compositor. Cold launch ran from `/tmp/opencode/desktop-real-cwd2` with a fresh isolated `AIM_PROFILE=/tmp/opencode/prof-desktop-real2`, native Wayland (`DISPLAY` unset) and `OPENVAIM_RAW_TEST`, `OPENVAIM_RAW_INCLUDE_VIRTUAL` and `AIM_PERF_METER` unset. Evidence: `benchmarks/desktop-real/desktop-real-validation.json` (42/42 checks), per-session JSON/logs and desktop screenshots in `benchmarks/desktop-real/`. The prior analytics build `b630f808…` was subsequently retested on the same real desktop for the Sensitivity Finder UI (full 25-trial real-input hipfire session to results, Tools → Sens tools, ADS & scope mode) — see the recheck bullet below; no broken UI reproduced.

- **Cold launch & raw helper:** lobby 2560×1440; `rawMouse = {available:true, devices:["event7","event3"], testMode:false}`; helper log `RAW INPUT: event7, event3`, reading event3 (Compx 2.4G Wireless Receiver Mouse) and event7 (Logitech USB Receiver Mouse); page reload watch recorded zero console/page/HTTP errors (`cold-launch.log`).
- **Real click → pointer lock, Esc, resume:** a real click on the Start cue acquired `document.pointerLockElement = CANVAS` (`__aimRawDebug.isLocked() === true`); real relative movement was forwarded (deltas 4 / forwarded 2). Real Esc released pointer lock (`pointerLockElement = null`, `isLocked() === false`) and showed the game pause menu; moving while paused incremented `deltas` 4 → 5 but not `forwarded` (stayed 2, no stuck grab). A real click on Resume re-acquired pointer lock; Esc + real click Exit training returned to the lobby.
- **Measured yaw/pitch (real uinput counts + capture frames, diagnostic `AIM_PERF_METER=1` only):** hipfire +100 counts at sens 0.5 = **−3.5000°** (expected −3.5°), +20 counts pitch = **−0.7000°** (expected −0.7°); normal-drill Vandal ADS 1.25× +100 counts = **−2.8000°** (expected −2.8°); Finder ADS 1.5× at sens 0.308/multiplier 1.2 = **−1.7248°** (expected −1.7248°); Finder scope 2.5× = **−1.0349°** (expected −1.0349°). Errors 0.0000°.
- **Real keyboard navigation:** after removing the global Tab blocker in `app/video-settings.js`, real Tab focused lobby controls and walked to **Tools** (27 real Tab/Shift+Tab steps); Enter opened the Tools menu; Tab + Enter opened the Sensitivity Finder intro. Inside the dialog real Tab order was Close → DPI → Sens → goal radio → mode radio → Start calibration → Clear history/history rows; the focus trap wrapped last→first on Tab and first→last on Shift+Tab. Real arrow keys switched the radio cards (goal Novice/Experienced; mode Hipfire 25 trials / ADS & scope 43 trials, preview updated) and Space held the selection; Escape closed the Finder.
- **Aim Analysis (24 Dec 2026, headless only; revalidated on current build `9a04014b…`):** directional misses to the nearest enemy, spare-shot exclusion after kills, and per-kill aim paths with readjustments/overshoot/undershoot/timing are recorded by the worker, persisted in `es-aim-analysis-v1` and shown in **Tools → Aim Analysis** + a results-screen card. Full details, method and validation are in §9 below.
- **Real-desktop Finder UI recheck (24 Dec 2026):** after the user reported the Sensitivity Finder/sensitivity-calibration UI might be broken, the flow was retested on the real KDE Wayland desktop with real uinput input on both `b630f808…` and the installed `5ce7a96b…` build: intro, Start, a real scored warm-up trial, transition Pause, sensitivity restore, Resume at trial 2, the full 25-trial hipfire session to results (rec 0.316, all buttons rendered), **Tools → Sens tools** and **ADS & scope** selection all worked — no broken UI reproduced. Evidence: `benchmarks/aim-analysis/real-desktop-ui-recheck.json`. The earlier observed HUD caveat remains (in-round Pause/End buttons sit under active pointer lock, so use Esc to pause while locked; the Pause button works on the unlocked transition screen).
- **Real UI Finder sessions (closed-loop real-input autopilot, not human):** every trial was played in the real engine with real evdev relative counts + real clicks through `Desk Relative Mouse` (no `testDelta`, no test-mode lock); the autopilot planned hand counts with a synthetic trained-hand optimum 0.34. (Recorded on build `5ce7a96b…` / §4.2 below.)
  - **Hipfire (25/25 trials valid, 24 counted, fit n=24, R² 0.853):** blank warm-up with zero shots was rejected (`interrupted`, trial count 0, queue unchanged, Retry visible); Retry re-entered t1. Real Esc mid-trial t4 auto-paused (`Paused automatically because pointer lock was released`, trial count stayed 3, pending t4 sens 1.261, live sens restored to 0.500); Resume restored t4's blind sensitivity 1.261 and re-entered the same trial. Results: **0.346** vs hidden hand-model optimum 0.34 (**+1.8%**, Medium 59%). Apply wrote 0.346; Tools → Sens tools showed **0.346** (276.8 eDPI, 47.2 cm/360); History View reopened the applied result; Undo restored **0.500** (400 eDPI, 32.7 cm/360) and cleared the outcome.
  - **ADS & scope (43/43 trials valid, 24 counted hipfire, fit n=24, R² 0.870):** real Esc during blind ADS trial t28 (multiplier 1.2, sens 0.308) auto-paused and restored the live ADS multiplier 1.2 → 1.000, scoped 1.000 and lobby sens 0.308 → 0.500; Resume re-applied ADS 1.200 and sens 0.308 and re-entered t28; post-resume yaw matched the ADS formula exactly. Results: **0.308** vs hidden 0.34 (**−9.4%**, Medium 64%); ADS medians 0.8=36.9, 1.0=45.3, 1.2=47.7 (margin 2.45 < 4 → 1.00 kept), scope medians 0.8=55.7, 1.0=82.7, 1.2=73.5 → 1.00 kept; Apply/Undo restored 0.500 and 1.00/1.00.
  - **Pause/reload/discard/abort (`finder-flows.json`):** manual Pause → Back to lobby (stay paused) → `Resume Finder` label; page reload kept the paused session (1/25, pending t2, original 0.500 restored); opening Finder after reload showed the paused screen and Resume continued t2 with its blind sens 0.079. Reload during a running session restored 0.500 and showed the `SESSION IN PROGRESS` banner with Discard; Discard cleared the active session and restored 0.500. HUD End session (from a waiting trial) + confirm aborted to intro with original 0.500 restored.
- **Parity check on a normal drill (`parity-layout1.json`):** Aim Rush — Layout 1 with real right-mouse Vandal ADS (1.25×) +100 counts = **−2.8000°**; real W held 450 ms moved **1.5409 m** (headless functional: 1.541 m); real telemetry-aimed raw counts + real left click produced **100% HIT RATE** on the first aimed shot. Finder gameplay uses the same arena engine; no gameplay/weapon/ability logic was changed from upstream — only the raw-input bridge, Linux defaults/rendering tuning, Tab unlock and Finder fixes.
- **Real Settings flows (`settings-report.json`):** via real clicks and typing, sensitivity 0.5 → 0.55 persisted across page reload and returned to 0.5; ADS 1.10 / Scoped 0.90 number inputs wrote live display settings and restored to 1.00; Invert mouse Y toggled on/off; Video frame limit Unlimited → Match display (`refresh`) → Unlimited; Audio volume 70 → 65, hit sound off/on, restored to 70/on; final reload returned defaults (0.5, 1.00/1.00, invert off, frameMode unlimited).
- **Native Backups dialogs (`backups-report.json`):** Tools → Backups → Back up now created a manual backup and updated the list. **Export to folder…** opened the real KDE portal folder dialog (window `Choose where to save the backup`, navigated with real clicks to `/tmp/opencode/backup-export`); it wrote `AimTrainer backup 2026-12-24_12-42-38/` with `backup.json` + `Local Storage/leveldb`, displayed `Exported to …` and opened Dolphin at the backup. **Open backups folder** opened `AimTrainer-Backups — Dolphin`. **Import from folder…** → confirm Choose folder → real KDE dialog `Choose an AimTrainer backup folder` → picked the exported folder; the app created an `Imported` backup, a `before restore` backup and relaunched itself from the AppImage (new PID/mount), coming back to the lobby with `rawMouse` available, `testMode:false`, sens 0.5, history 2 and the Backups list showing Imported / Before a restore.

- **Real-desktop Finder UI recheck (24 Dec 2026):** on build `b630f808…` with real pointer lock and a real uinput mouse, **Tools → Sensitivity Finder** and the lobby button opened the intro at 2560×1440; Start ran a real warm-up trial (valid, 7 kills / 15 shots, score 58.3), Pause during the transition entered the paused screen and restored 0.500, Resume continued at trial 2, and the full 25-trial hipfire session reached the results screen (rec 0.316, confidence Low, 25 trials, Apply/Keep/Retest/Export/Copy buttons visible, no overflow). On the installed `5ce7a96b…` build the same smoke flow passed (warm-up 65.8), **Tools → Sens tools** opened with eDPI 400 / 32.7 cm/360, clicking **Hipfire + ADS & scope** with the real mouse selected `adsScope` (43 trials) and started the session, and a read-only copy of the user's `~/.config/AimTrainer` profile showed no stuck Finder session (closed, no active session, history 0). Evidence: `benchmarks/aim-analysis/real-desktop-ui-recheck.json`.

## 5. Performance measurements

### 5.1 Workload and capture

`scripts/linux-benchmark.mjs` reloads to the lobby, opens **Aim Rush — Layout 1**, starts the round, waits 3 s warm-up, then runs 15 s of scripted input: raw mouse deltas every 16 ms (`dx = 20·sin(1.7·t) + 16·sin(0.37·t)`, `dy = 9·sin(1.13·t)` counts), continuous A/D/W/S strafing switching every 700 ms, and 230 ms Vandal trigger bursts every 1.15 s. All input is injected inside the page; no OS pointer/keyboard is touched.

The worker's own detailed capture (AIM_PERF_METER=1) writes `worker-frames.f64`; metrics use rows with `running=1` in the last 15 s before flush. 1% low = reciprocal of the mean of the slowest 1% frame intervals; 0.1% low likewise. GPU ms comes from `EXT_disjoint_timer_query_webgl2` samples in `timeline.jsonl` (75–76 samples per run). "Mean" is frames / captured interval sum.

### 5.2 Before → after (direct Wayland, ANGLE OpenGL, 2560×1440, Unlimited)

"Before" is the shipped upstream worker defaults with F8 Unlimited (queue depth 2, no Linux tuning). "After" is the tuned build with CachyOS defaults (queue depth 3, Unlimited default): the Refine Finder AppImage (`ba1aed82…`, 2 runs) and the final whole-app-polish AppImage (`42c5bf9d…`, 2 fresh-profile runs with no F8). Files: `gl-unlimited-run1/2.json`, `baseline-gl-unlimited.json`, `final-appimage-defaults-run1/2.json`, `whole-app-polish-bench1/2.json`.

| Metric | Before (3 runs) | Refine AppImage (2 runs) | Final polish AppImage (2 runs) |
| --- | --- | --- | --- |
| Mean FPS | 367.3 – 391.0 | 597.9 – 612.2 | **634.6 – 657.3** |
| 1% low FPS | 133.8 – 167.8 | 186.8 – 193.3 | **195.8 – 197.6** |
| 0.1% low FPS | 76.4 – 127.4 | 148.8 – 157.7 | **144.9 – 157.2** |
| p50 frame | 2.2 – 2.4 ms | 1.3 – 1.4 ms | **1.2 – 1.3 ms** |
| p95 frame | 5.0 – 5.3 ms | 2.9 – 4.1 ms | **3.7 – 4.0 ms** |
| p99 frame | 5.5 – 6.3 ms | 4.6 – 5.0 ms | **4.7 ms** |
| Worst frame | 11.2 – 22.2 ms | 10.2 – 11.9 ms | 9.1 – 12.7 ms |
| GPU timer (mean) | 1.38 – 1.45 ms | 1.41 – 1.44 ms | 1.36 – 1.43 ms |

Mean FPS rose ~57–67% over the upstream baseline; the final polish build matches or exceeds the previous AppImage (no throughput regression) and now does so from a clean profile without touching F8. The 0.1% low range is similar (one run 144.9 vs 148.8 FPS, the other 157.2) and every frame-time percentile stays in the same band.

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
| **Final AppImage (Refine), defaults** | **2.37 ms** | **2.20** | **4.20** | **4.80** | **1.39 ms** | max 3, completed 4809 |
| **Final polish AppImage, defaults (2 runs)** | **2.45 – 2.57 ms** | **2.10 – 2.40** | **4.30 – 4.70** | **5.50 – 6.10** | **1.54 – 1.81 ms** | max 3, completed 4140 – 4767 |

Queue depth 3 improved latency as well as throughput at 1440p: with depth 2 the worker blocked on fence checks and started the next frame later; with depth 3 fewer blocks occur and the input-bearing frame completes sooner (e.g. Gamescope OpenGL mean 3.51 → 2.16 ms, p99 5.60 → 4.90 ms).

**Whole-app polish regression check:** the final build's two fresh-profile runs (`benchmarks/whole-app-polish-latency.json`, `whole-app-polish-latency2.json`) averaged **2.57 / 2.45 ms** input→render-complete (p50 2.40 / 2.10 ms) with GPU mean 1.54 / 1.81 ms — within ~0.2 ms of the earlier 2.37 ms run and alongside slightly higher throughput (634.6–657.3 vs 597.9–612.2 FPS), so no Finder/recent-change regression is indicated; p99 varied 4.8 → 5.5–6.1 ms in the same headless noise band. Default benchmark run 1 hit **657.3 FPS mean / 197.6 FPS 1% low / 4.7 ms p99** with no F8 press (worker `pacing:"unlimited"`).

**Input-to-photon:** photons were not captured (no high-speed camera or photodiode, and the compositor is headless). As a comparable proxy, taking `input → frame-render-complete + GPU mean + half of one 280 Hz refresh (1.79 ms)` gives **≈5.6 ms** for the final AppImage (2.37 + 1.39 + 1.79), versus ≈7.2 ms for the queue-2 Gamescope OpenGL baseline (3.51 + 1.94 + 1.79). Actual photon latency will additionally include the compositor's submit/scanout pipeline (game's default display-paced mode adds up to a full refresh); treat these as pipeline proxies, not photodiode measurements.

### 5.6 Frame-time shape

- Queue 2 baseline: interval alternates ~4.4 ms (GPU fence block, 2–3 `gpuRetries`) and ~1.1 ms (fence free), producing ~367–391 FPS mean but large p99 (5.5–6.3 ms) and 1% low (134–168).
- Queue 3: most intervals are 0.6–1.4 ms with 1% low 187–197 FPS and p99 4.6–5.0 ms; residual 4–5 ms outliers are Chromium OffscreenCanvas commit/compositor scheduling, not CPU simulation (simulation 0.09–0.13 ms, render 1.1–1.35 ms, draw 0.5–0.7 ms per frame).
- Headroom: at ~600 FPS mean the game renders ~2.1× per 280 Hz refresh, so a 280 Hz display-paced run has ample headroom even during the scripted flick/strafe/fire load; no render-scale or visual-quality reduction was needed (native 1440p, SMAA, shadows and viewmodel on).

## 6. Sensitivity Finder (guided blind calibration)

**Entry points.** A prominent red **Sensitivity Finder** button sits in the lobby top bar (it changes to **Resume Finder** with a dot while a session is paused or in progress), plus **Tools → Sensitivity Finder** and a CTA card at the top of **Sens tools**. Source: `app/sensitivity-finder-core.js` (pure UMD logic, Node-testable), `app/sensitivity-finder.js` (UI + real-engine runner), `app/sensitivity-finder.css`; exports/copy go through `aim:finder:export` / `aim:finder:copy` IPC in `main.js` and `preload.js`.

**Setup and guided flow.** DPI 100–32000, current VALORANT hipfire sensitivity 0.05–2.0, goal (Novice / Experienced) and mode (Hipfire only = **25 trials**; Hipfire + ADS & scope = **43 trials**). Six generated drills (`scenarios/sensitivity-finder-*.json`, produced by `scripts/make-finder-scenarios.mjs`) are ordinary arena scenes — Strafe Tracking, Flick, Micro Precision, Target Switching, ADS Flick (Guardian 1.5×) and Scoped Precision (Operator 2.5×) — run through the real round engine, bots, weapons and hit registration. The worker bridge exposes `aim-round-complete` (`__aimLastRoundComplete`) and the UI listens before every round, scores it, then returns to the lobby and starts the next generated drill. During ADS/scope trials the sight/scope is switched on automatically.

| Phase | Trials | Blind candidates | Tasks | Purpose |
| --- | --- | --- | --- | --- |
| Warm-up | 1 | current sensitivity, code W | Flick | absorb first-use learning; unscored |
| Coarse scan | 8 | 4 full-range candidates (0.079 / 0.199 / 0.501 / 1.261 through `0.05..2.0`), codes A–D shuffled | goal confirm pair; **same tasks for all four** | wide, unconfounded peak bracketing |
| Adaptive refine | 6 | best coarse ±0.26 in log-sens plus its centre | complementary task pair | localise the peak; every hipfire task is covered |
| Fine-tune | 6 | 3 points around the fitted peak (δ ≈ 0.22 × fitted width) | goal tasks | sharpen the peak on the goal tasks |
| Blind confirmation | 4 | fitted peak vs current (or nearest tested alternative) | goal tasks | measured before/after; 2 trials each, blind |
| ADS check (ADS & scope only) | 9 | multipliers 0.8 / 1.0 / 1.2, blind codes shuffled | ADS Flick | 3 blind trials per multiplier, compared by **median**; alternative must beat 1.0's median by ≥4 pts; ties keep 1.00 |
| Scope check (ADS & scope only) | 9 | multipliers 0.8 / 1.0 / 1.2, blind codes shuffled | Scoped Precision | 3 blind trials per multiplier, compared by **median**; alternative must beat 1.0's median by ≥4 pts; ties keep 1.00 |

Candidates and codes are balanced, shuffled and seeded per session (the queue resumes deterministically after pause/reload). The HUD shows only the phase, trial counter and blind code; exact sensitivities stay hidden until results.

**Scoring.** `scoreTrial` converts real round args into a 0–100 score with goal-specific weights: for click tasks accuracy, kill rate vs par, average kill time from life kill ticks (128 ticks/s), approach precision (`on` / `over` / `under`), path straightness, amplitude and kill-time consistency; for tracking, target coverage, head share and path smoothness. Per-task metrics (accuracy, kills, kill time, overshoot/undershoot, coverage, smoothness) are kept for the breakdown.

**Fit, uncertainty and recommendation.** The model is an asymmetric Gaussian in log-sensitivity with task-specific offsets: `y = taskMean[t] + A·exp(−0.5·((x−μ)/σ_side)²)`, `A ≥ 0`, with separate left/right widths constrained to a 0.66–1.5 ratio. For fixed `(μ, σL, σR)` the task means and amplitude have a closed-form weighted least-squares solution, so a deterministic grid search over `(μ, σL, σR)` is wrapped in robust Cauchy IRLS (started from a symmetric fit so a pair of low outliers cannot warp the curve). A profile scan over μ gives `seLog`; the displayed uncertainty also carries residual-noise and boundary terms, `seUi = √((1.15·seLog)² + 0.035² + (0.07·boundaryProx)² + (0.01·residualσ)²)`, with the 90% range `rec · exp(±clamp(2.0·seUi, 0.04, 1.3))`. Confidence combines `seUi` (accuracy score), fit R², confirmation agreement, edge proximity and sample size (High ≥82, Medium ≥55, Low below), so a sharp local peak next to large residual noise is not over-confident. To avoid chasing noise, the recommendation **keeps the current sensitivity** when the fitted peak is within 3%, or when the fit is flat/uncertain (amplitude ≤ max(5, residual σ) or R² < 0.15, or `seLog > 0.07`) unless the blind confirmation clearly favours the fitted candidate by ≥6 points. ADS/scope alternatives win only when their median beats 1.00's median by ≥4 points, otherwise the VALORANT default 1.00 stays. Zoom trials run at the same conservative provisional hipfire recommendation that the final results would show (current kept on a flat/uncertain fit or <6 pt confirmation delta, or within 3%), so the zoom comparison is evaluated at the sensitivity the player will actually use.

**VALORANT math and guidance.** Hipfire yaw = `0.07° × sensitivity` per count; eDPI = `sens × DPI`; counts/360° = `360 / (0.07 × sens)`; cm/360° = counts/360° / DPI × 2.54. ADS/scoped effective sens = `hip × multiplier / zoomMultiplier`. Results report the recommended hipfire sens, eDPI, cm/360, counts/360, DPI, 90% range and per-task breakdown; zoom guidance lists the tested multipliers and effective sens for Vandal/Phantom 1.25×, Guardian 1.5×, Spectre/Odin 1.15×, Operator 2.5×/5× and Marshal/Outlaw 3.5×. Hipfire-only runs mark zoom multipliers as untested and unchanged and offer **Retest with ADS & scope**.

**Results, apply/keep, history and export.** The results screen shows the large recommendation with confidence badge and 90% range, expected improvement (measured on the blind confirmation when available, otherwise model estimate), an SVG sensitivity–performance curve (predicted curve, task-adjusted trial dots by phase, current/recommended markers), per-task table, ADS/scope guidance, and an expandable session/blind-key/fit section. Actions: **Apply** (writes hipfire sensitivity and, in ADS & scope mode, any changed tested multipliers; live through the game's real Settings inputs so the running worker updates without a restart, and saves an Undo snapshot), **Keep current**, **Undo apply**, **Retest**, **Export JSON**, **Copy summary**. Up to 20 results persist in `es-sens-finder-history-v1` (View/Retest/Clear); an active session persists in `es-sens-finder-active-v1`; undo snapshot in `es-sens-finder-undo-v1`; all are in Local Storage, so the existing Backups panel covers them.

**Safety and robust states.** Trials temporarily set the trainer sensitivity; the session's original sensitivity is restored on pause, abort, finish and after a reload that interrupted a trial. Losing window focus, hiding the window, or losing pointer lock mid-trial auto-pauses after a 260 ms guard (so a legitimate round result is not mistaken for lock loss), shows the reason, keeps the pending trial unconsumed and restores the original sensitivity and ADS/scope multipliers; Resume re-enters the same trial. Blank/zero-shot click trials and tracking rounds without frames are rejected in the core before the queue is shifted or `state.trials`/the fit is updated, and the UI offers Retry for the same trial. In ADS & scope mode the UI also writes each blind zoom trial's guessed multiplier into the real game settings before the round starts (so the worker and the virtual/synthetic player feel the actual multiplier), then restores the player's original ADS/scoped multipliers after each zoom trial and on finish, pause, abort, discard or interrupted-trial reload. **Nothing is written permanently to hipfire or ADS/scoped settings until Apply**; Keep never writes; Apply can be reverted with one click. States: intro/resume banner, validation errors, waiting for the Start cue, in-round HUD, transition between trials, interrupted-trial retry, paused (survives closing Finder and page/app reload), resume, abort/end-session confirmation, discard, history. Keyboard: dialog semantics and focus trap, Escape to close, focusable radio cards with arrow-key selection, aria-live status, labelled controls, reduced-motion handling; layouts were checked at 2560×1440, 1920×1080, 1366×768 and 1024×768 with no horizontal overflow. Screenshots: [`benchmarks/finder/`](benchmarks/finder/).

**Verification.**

- **Unit + synthetic recovery** — `scripts/test-sensitivity-finder.cjs` (13 tests, part of `npm test`; includes blank/zero-shot payload rejection, queue preservation, legacy-invalid row exclusion from the fit, and spare-shot exclusion from trial accuracy): VALORANT math and validation; `scoreTrial` on real engine arg shapes; asymmetric peak/outlier/task-bias/flat fitting; deterministic balanced blind plan and 25/43 trial budgets; synthetic-player recovery across 0.05–2.0 in log-sensitivity, 10–100+ cm/360-equivalent ranges and 400/800/1600/3200 DPI with Novice/Experienced goals (clean grid: all within 12%, median ≤6%; medium noise + 5% outliers + learning: 12/12 within 22%, ≥9/12 within 15%, median ≤8%; noisy stress: no High-confidence large errors; flat/tie cases keep current); residual-noise uncertainty widening/calibration regression; learning, outlier and median tie handling; ADS 0.8/1.0/1.2 and scope 0.8/1.0/1.2 recovery with 3 blind trials per multiplier plus default-on-tie; serialized resume, result JSON, share text and validation errors. The synthetic player model uses asymmetric Gaussian response per task with task biases, learning, Gaussian noise and random 10–20-point outliers.
- **Full test suite** — `cd app && npm test`: **79 tests, 79 pass** (41 upstream/other guards + 17 Linux invariant/evidence tests + 13 Finder core tests + 8 Aim Analysis tests; includes scenario check: 125 scenarios OK).
- **Headless AppImage E2E** — `scripts/linux-finder-e2e.mjs` on the current AppImage (`9a04014b…`, 1956.4 MiB, 2,051,426,350 bytes, sha256 `9a04014b366e6a59e6e2705d42f86a2d0d33bafc04186844d7178a96f8a587ab`): **50/50 checks** in `benchmarks/linux-finder-e2e.json` (hipfire **33/33**, ADS+scope **10/10**, functional suite **7/7**). It drives the real UI and real engine with test-only raw deltas and capture-frame aiming (no OS pointer/keyboard):
  - Hipfire session (25 real trials, 228.7 s, 0.5 sens / 800 DPI, Experienced): recommended **1.387** (Low confidence 5%, 24 counted trials, R² 0.339, measured improvement +23.6 pts / +38.5% on confirmation tasks), with Export JSON and Copy summary validated, Apply wrote 1.387, reload preserved history and View reopened the result, Keep current kept 0.500 and marked the entry kept. The audit checks passed: blank/zero-shot warm-up rejected without entering the fit + Retry re-enters t1, synthetic focus loss mid-trial auto-pauses (trial unscored, original 0.5 restored) and Resume re-enters the same trial, plus the synthetic ADS/scope fixture at sens 0.75 with applied ADS 0.80 (+100 counts in Guardian 1.5× ADS = −2.800°, expected −2.800°; Undo restores ADS/Scoped 1.00 live).
  - ADS+scope session (43 real trials, 425.9 s, 0.4 sens / 1600 DPI, Novice): all 9 ADS and 9 scope trials valid; recommended hipfire **0.400** (Low confidence 5%, 24 counted trials, R² 0.703), ADS kept **1.00** (margin 0.90 below the 4-point override), Scoped **0.80** (beat 1.00 by 41.4 pts); Apply updated hipfire + Scoped live (0.400 / 1.00 / 0.80), Undo restored 0.400 / 1.00 / 1.00; reload/history/View/Keep verified. Spare-shot exclusion is applied inside `scoreTrial` (spares in `metrics.spares`/`spareAfterKill`, effective shots in `metrics.effectiveShots`), and Finder trial metrics now carry `avgTimeToFirstHitMs`, `avgFirstHitToKillMs` and true-aim accuracy/miss counts (telemetry only; score formula unchanged).
  - Audit checks (hipfire run): role/aria/focus trap/keyboard radios/Escape, validation errors, asset-free responsive layouts at four resolutions, Tools menu + Sens tools entry, pause → close → page reload → paused screen → resume at trial 2 without repeating trial 1, end-session mid-round restores sensitivity and clears the session, mid-round reload → Resume banner → discard, **blank/zero-shot trial rejected without entering the fit + Retry re-enters the same trial**, and **synthetic focus loss mid-trial auto-pauses safely (trial not scored/consumed, original sens restored) and Resume re-enters the same trial**. A synthetic ADS/scope fixture additionally verified **live worker** effect: at sens 0.75 with applied ADS 0.80, +100 counts in Guardian 1.5× ADS turned −2.800° (expected −2.800°; at ADS 1.00 it is −3.500°), and Undo restored ADS/Scoped to 1.00 live.
  - Raw per-trial data (scores, metrics, blind keys) is in the two `benchmarks/linux-finder-e2e-*.json` files. Peak recovery from a genuine performance preference is covered by the real-desktop real-input sessions in §4.2 (+1.8% hipfire, −9.4% ADS/scope) and the synthetic-player/real-engine closed-loop recovery suite below (prior accepted build `42c5bf9d…`).
- **Real-engine closed-loop recovery (virtual player)** — `scripts/linux-finder-recovery-e2e.mjs` drives full Finder sessions in the AppImage through the real arena engine and raw-mouse path. The in-page virtual player reads only capture-frame telemetry (`__aimPerformanceMeter.latest.worker.frames` after `flush()`), plans hand counts using its hidden optimum and hidden ADS/scope multipliers, and moves aim only with `rawMouse.testDelta`; it fires via canvas mouse events and every round is a full real arena round scored by the Finder's `scoreTrial` (no score injection). Its hidden-and-motor model uses the mismatch ratio `actualEff / hiddenEff`: reaction, movement, settle/correction time, noise and overshoot all grow with `|log mismatch|`; ADS/scope aim magnifies mismatch (`ZOOM_FAIL = 12.0`; a 25% multiplier mismatch roughly triples settle/correction time and motor noise and multiplies overshoot ~5×); movement steps use cumulative integer counts; motor noise, learning drift, occasional outliers (halved in zoom trials), goal-specific tasks and ADS/scope tolerances are fixed per session/trial.
  - **Pass tolerances (also recorded in `benchmarks/finder/recovery-summary.json`):** clean sessions hipfire error **±15%**; noisy stress session (1.7× noise, 10% outliers) **±20%**; the hidden optimum must lie inside the reported 90% range (or the error must be ≤8%); **no High confidence** label on an error above the tolerance; hidden ADS/scope multipliers must be recovered **exactly** from 3 blind trials per multiplier compared by median (win threshold ≥4 pts); every trial must be valid through the virtual player (25 hipfire / 43 ADS+scope); blind confirmation means and before/after improvement must match the raw confirmation trials; Apply must write recommended hipfire + multipliers, live worker yaw must match expected within **0.06°**, Undo must restore pre-session hipfire/multipliers and clear the outcome, and Keep must leave/restore the current values and mark kept.
  - **Result: 76/76 checks, 8/8 full sessions** (6 hipfire: 0.2–1.8 across 400/800/1600/3200 DPI and both goals, 5 clean + 1 noisy stress; 2 ADS+scope with non-default hidden multipliers 1.2/0.8 and 0.8/1.2). Median absolute error across all 8 sessions **3.0%** (hipfire median **5.1%**, clean hipfire mean absolute **5.1%**, noisy **−9.6%**, max hipfire **11.1%**); every 90% range covered the hidden optimum; every ADS/scope multiplier matched exactly; all live yaw checks matched expected within 5.2e-14°; Undo/Keep honest in every session. Evidence: `benchmarks/finder/recovery-summary.json`, per-session `benchmarks/finder/recovery-*.json`.

| Session | Mode / goal / DPI / start | Hidden → recommended (error) | 90% range | Confidence | Hidden ADS / Scoped → recovered |
| --- | --- | --- | --- | --- | --- |
| opt-020 | hipfire / experienced / 400 / 0.50 | 0.200 → 0.202 (+1.0%) | 0.176–0.232 (covers) | Medium 79 | — |
| opt-040 | hipfire / novice / 800 / 0.25 | 0.400 → 0.429 (+7.3%) | 0.359–0.513 (covers) | Medium 62 | — |
| opt-050-noisy | hipfire / experienced / 800 / 0.20; 1.7× noise, 10% outliers | 0.500 → 0.452 (−9.6%) | 0.373–0.547 (covers) | Medium 60 | — |
| opt-070 | hipfire / experienced / 1600 / 1.20 | 0.700 → 0.679 (−3.0%) | 0.525–0.878 (covers) | Low 39 | — |
| opt-120 | hipfire / novice / 3200 / 0.60 | 1.200 → 1.236 (+3.0%) | 0.951–1.606 (covers) | Low 38 | — |
| opt-180 | hipfire / experienced / 800 / 0.50 | 1.800 → 2.000 (+11.1%) | 1.435–2.000 (covers) | Low 14 | — |
| ads-055 | adsScope / experienced / 1600 / 0.55 | 0.550 → 0.550 (0.0%, current kept) | 0.460–0.658 (covers) | Medium 64 | 1.20 / 0.80 → 1.20 / 0.80 |
| ads-035 | adsScope / novice / 800 / 0.35 | 0.350 → 0.350 (0.0%, current kept) | 0.308–0.398 (covers) | High 82 | 0.80 / 1.20 → 0.80 / 1.20 |

## 7. Reproduce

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

# Whole-app fresh-player audit: launches the AppImage itself from a different cwd with a fresh profile
# (headless Weston on XDG_RUNTIME_DIR=/tmp/opencode/xdg-runtime-audit must already run), ends with the
# app left on CDP 9260 / page 8000 for the performance runs above.
node scripts/linux-whole-app-audit.mjs --port 9260 --page-port 8000 \
  --profile /tmp/opencode/prof-whole-audit --cwd /tmp/opencode/whole-audit-cwd \
  --out benchmarks/whole-app-polish-audit.json --shots benchmarks/whole-app

# Sensitivity Finder E2E on the AppImage: full audited hipfire session (~4.5 min) + ADS/scope (~7.5 min)
node scripts/linux-finder-e2e.mjs --port 9228 --mode hipfire --goal experienced --sens 0.5 --dpi 800 --audit \
  --actions export,copy,apply,reload-history,keep,back-intro --out benchmarks/linux-finder-e2e-hipfire.json
node scripts/linux-finder-e2e.mjs --port 9228 --mode adsScope --goal novice --sens 0.4 --dpi 1600 \
  --actions export,copy,apply,undo,reload-history,keep,back-intro --out benchmarks/linux-finder-e2e-adsscope.json

# Aim Analysis headless E2E on the AppImage (real Flick round with kill, spare double-tap,
# four directional misses and a second kill; ~15 s). Results in benchmarks/linux-aim-analysis-e2e.json
node scripts/linux-aim-analysis-e2e.mjs --port 9228 --out benchmarks/linux-aim-analysis-e2e.json --shots benchmarks/aim-analysis

# Real-engine closed-loop virtual-player recovery (~4.5 min per hipfire session, ~7.5 min with ADS+scope)
node scripts/linux-finder-recovery-e2e.mjs --port 9228 --tag opt-040 --opt 0.4 --dpi 800 --goal novice \
  --mode hipfire --current 0.25 --seed 22 --out benchmarks/finder/recovery-opt-040.json --shots benchmarks/finder/recovery-shots
node scripts/linux-finder-recovery-e2e.mjs --port 9228 --tag ads-055 --opt 0.55 --dpi 1600 --goal experienced \
  --mode adsScope --pref-ads 1.2 --pref-scope 0.8 --current 0.55 --seed 66 \
  --out benchmarks/finder/recovery-ads-055.json --shots benchmarks/finder/recovery-shots
# Noisy stress session uses --noise-scale 1.7 --outlier 0.10 --tol-pct 20
```

Drop `OPENVAIM_RAW_TEST=1` (and point `AIM_PROFILE` anywhere) to launch the real build: it starts the bundled helper, reads physical mice and uses real pointer lock.

## 8. Known gaps

- **Physical display path:** real-desktop validation (§4.2) ran on the KDE Wayland desktop with real input and UI, but KWin direct scanout/mailbox pacing and a photodiode input-to-photon measurement on the physical 280 Hz panel were not measured; render benchmarks and the closed-loop recovery suite remain headless Weston/gamescope runs.
- **No `.deb`:** `npm run build` yields only `openVaim-CachyOS-x86_64.AppImage`.
- **Evidence build scope (current build `9a04014b…`):** unit/static **79/79** (`npm test`), headless functional **7/7**, Aim Analysis E2E **35/35** (`benchmarks/linux-aim-analysis-e2e.json`), refreshed headless Finder E2E **50/50** (`benchmarks/linux-finder-e2e.json`; hipfire 33/33 + ADS/scope 10/10), and the prior-build (`b630f808…`) real-desktop Finder/Sens tools/ADS & scope UI recheck with real input (full 25-trial hipfire session to results; no broken UI; `benchmarks/aim-analysis/real-desktop-ui-recheck.json`). The cleanup build removed all legacy third-party social, donation and supporter UI and old-owner references; the current build adds first-seen → first-hit → kill timing and true-aim separation without changing gameplay, input or scenarios. The 42/42 real-desktop validation (`benchmarks/desktop-real/desktop-real-validation.json`) belongs to the accepted baseline build `5ce7a96b…` (gameplay/input code unchanged; later builds add observation/analytics and remove legacy UI/references), the 31/31 whole-app audit and 76/76 8-session recovery suite/performance numbers belong to prior accepted build(s) (`42c5bf9d…` / `5ce7a96b…`), and are kept as carried-forward evidence.
- **Human feel:** Finder real-desktop sessions used a closed-loop real-input autopilot with a synthetic trained-hand optimum (0.34; ADS/scope hand expectations 1.2/0.8) — not a human player. Accuracy (+1.8% hipfire, −9.4% ADS/scope) demonstrates algorithm/reliability through the real raw path, while human comfort/feel remains untested. The real-desktop ADS/scope session tested blind multipliers 0.8/1.0/1.2 but median margins were below the 4-point override threshold, so Apply kept 1.00/1.00; exact non-default multiplier recovery/apply is covered by the synthetic/headless E2E audit and the prior-build recovery suite.
- **Finder real-desktop UX/edge notes (observed, not blocking):** (a) in-round HUD Pause/End session buttons are visible while pointer lock captures the mouse, so real clicks land on the locked canvas until Esc releases lock and triggers auto-pause (the paused screen actions were verified); clicking HUD while locked fires a shot instead. (b) After a page reload that interrupted a running trial, the leftover-sensitivity safeguard runs on a boot timer (~1.4 s): the lobby input briefly showed the blind trial value (e.g. 0.199) before returning to the original 0.500; Discard/Resume and the timer restore were verified. These are candidates for a Finder-first follow-up.
- **Native dialogs and offline areas:** Backups Export/Import/Open-folder were verified on the real KDE portal dialogs with real mouse clicks (folder entry by typing into the portal dialog was not reliable, so navigation used clicks). Community Workshop/Leaderboards remain static/captured offline when the network is unavailable; online sign-in and download flows were not exercised on the physical desktop; Windows-only Workshop replays and rebuilding published Studio drills without a local copy return a clear error, and Windows VALORANT settings import / auto-updater were removed rather than ported.

## 9. Aim Analysis — directional misses, spare shots and per-kill aim paths

Added 24 Dec 2026 on top of the accepted feel/input baseline (engine movement, weapons, abilities, scenarios and rendering are unchanged; the worker only observes the existing snapshot/shot/kill stream and adds one object to the round result).

**What is recorded (worker).** `app/site/local/aim-analysis-core.js` (pure UMD core, Node-testable) and `app/site/local/aim-shot-analysis.mjs` (worker tracker) are wired into the engine's lives tracker by `app/linux-main.cjs`. `lives` keeps its exact old shape; the fifth round-complete argument now also carries `shotAnalysis` (worker → page via the existing `aim-round-complete` event). Every round records:

- **Shots.** Every shot is `hit`, `miss`, or `spare` (`after-kill` / `no-target`). For each shot the tracker stores tick/time, target id/born tick/template and target lifetime shot index, `isFirstShot`, `isFirstHit`, target first-seen tick and `sinceSeenMs`, hit part, target distance/speed/moving, player moving, blinded, `spreadDeg`/`firingDeg`, `recoilSpreadDeg` (angle between view direction and actual bullet ray), `recoilHeavy` (`recoilSpreadDeg > 0.75°`), `trueAim` (non-spare, non-blinded, still target, not recoil-heavy), and two directional vectors in degrees: the **bullet path** (`h`, `v`, `total`, `direction`, `gapDeg`) and the **crosshair aim** (`aimH`, `aimV`, `aimTotal`, `aimDirection`).
- **Direction convention.** `+h` = right of the enemy, `+v` = above; 8-way directions (`right`, `above-right`, `above`, `above-left`, `left`, `below-left`, `below`, `below-right`) plus `center`/`hit`/`target`. Directions are measured against the enemy's angular silhouette (all humanoid hitbox capsules/spheres/boxes): each axis bound is the part centre angular offset ± part angular radius; a ray outside the right/left bound is `right`/`left` with `h` equal to the angle beyond that bound; outside top/bottom is `above`/`below`; outside both is the matching diagonal (e.g. `above-right`). A ray that misses between limbs inside the silhouette bounds falls back to the nearest hitbox surface (exact ray–capsule/sphere distance), so e.g. a chest-height miss to the left is **left**, not "below-left" of the head centre.
- **Spare shots.** After a kill, shots inside `clamp(4.5 / firingRatePerSecond, 0.45, 1.2) s` (Vandal 9.75/s → **462 ms**) are `spare / after-kill` when the crosshair is near the dead enemy's hitbox surface (`gap ≤ max(2°, 2.2 × head radius)`), closer to the dead surface than to a live target, or when no live target exists. Any shot with no live enemy within 35° of the crosshair is `spare / no-target`. Spares never count as misses, never increment a target's aimed-shot count, and are excluded from accuracy in three places: the worker summary (`hits / (hits + misses)`), the results `up()` hit rate (`rawAccuracy`, `spareShots`, `effectiveShots` and `shotAnalysis` are still exposed), and Sensitivity Finder `scoreTrial` (`spare`, `spareAfterKill`, `effectiveShots`, `rawAccuracyPct` added to trial metrics; legacy payloads without `shotAnalysis` keep raw accuracy).
- **First seen → first hit → kill timing.** `markSeen` now records the sight-loop tick separately from the hit/shot fallback (`firstSeenTick`, `firstSeenSource` = `sight`/`hit`/`shot`, `firstSightedTick`, `firstSeenSec`). Each enemy life records `firstHitTick`/`firstHitSec` (`isFirstHit` on the shot) and every enemy life (even one never shot or killed) is exported in `analysis.targets` with `firstSeenTick`, `firstSeenSec`, `firstShotTick`, `firstHitTick`, `killTick` and durations `seenToFirstShotMs`, `timeToFirstHitMs` (first seen → first hit), `sightToFirstHitMs`, `firstShotToFirstHitMs`, `firstHitToKillMs` (first hit → kill). The same timing chain is stored on every kill (`firstHitToKillMs`, `timeToFirstHitMs`, `firstShotToFirstHitMs`, `seenToFirstShotMs`, plus existing `timeToKillMs` = first shot → kill and `acquisitionMs` = first seen → kill).
- **True aim vs recoil/moving noise.** Spray recoil, bullet spread and moving targets are kept visible in the shot log and in the all-kill path aggregates, but never read as pure aim error: each kill stores `recoilHeavyShots`, `sprayAffected`, `blindedShots`, `maxRecoilSpreadDeg` and `trueAimEligible` (`!targetMoving && !sprayAffected && blindedShots === 0`); `summary.kills.trueAim` aggregates only those eligible kills (path, corrections, settle, first-hit timing, etc.), with `excludedMoving`, `excludedRecoilHeavy` and `excludedBlinded` counts.
- **Per-kill aim path.** Aim error relative to the target head centre (+right/+above degrees) is sampled every tick (128 Hz) from first sight/engagement through the kill. Each kill stores a downsampled trail of up to 40 rows `[msRelativeToKill, x, y, enemyAngularRadiusDeg]` (3 s window, leading pre-aim hold trimmed to the start of the approach) and metrics from the full-rate samples: duration, path length, net displacement, straightness/efficiency, start/final/min/mean error, entry direction, target enemy silhouette radius, stop (`on`/`over`/`under`), final projection along the approach direction, overshoot degrees and radius ratio, undershoot degrees/ratio, horizontal/vertical readjustments (real direction reversals after light smoothing, ignoring sub-1°/s jitter), peak angular speed and when it occurred, mean speed, settle time before the kill (inside the silhouette), first-on-target time and time inside the radius. Per kill it also stores shots/hits/misses/headshot/first-shot-kill, timing chain, target motion at the kill, spray/recoil flags and spares after the kill.
- **Session summary.** Totals (shots/hits/misses/spares/spare-after-kill/spare-no-target/effective shots/accuracy/raw accuracy/headshot rate/first-shot and follow-up accuracy/clean-shot accuracy/true-aim shots/hits/misses/accuracy/recoil-heavy/moving/still/blinded), directional breakdowns for **bullet path**, **crosshair aim** and **true aim** (counts, 9-cell grid, axes, dominant direction, per-direction count/share/mean angle/mean h/v, signed bias h/v, mean/median/max error), clean-first-shot directions (first shot per target, not blinded, still target, `recoilSpreadDeg ≤ 0.75°`), noise context (mean recoil+spread on hits vs misses, true-aim vs moving/recoil/blinded counts, mean bullet-vs-aim gap), per-target groups (including seen/shot/first-hit ticks and timing), and kill/path aggregates (averages, stop counts, total corrections/path, first-shot-kill/headshot/moving-target counts, first-seen/first-hit/first-hit-to-kill timing, and the `trueAim` still-clean subset).
- **Noise separation for coaching.** The UI lets the player switch the miss map between **Bullet path**, **Crosshair aim** and **True aim** (crosshair direction, excluding moving targets, blinded shots and recoil/spread above 0.75°), reports all three biases, shows first-shot vs follow-up, true-aim vs moving-target vs recoil-heavy vs blinded breakdowns, marks shots as blinded/player-moving/recoil-heavy, and draws kill paths over the enemy silhouette so body-shot kills still settle "on target" while overshoot past the head centre is still measured.

**Persistence and UI.** `app/aim-analysis.js` listens to `aim-round-complete`, builds a compact session (`core.createSessionFromRound`: result/outcome scalars, full analysis, recomputed summary, drill name/map/weapon/scoring/duration) and saves it newest-first in `localStorage` key **`es-aim-analysis-v1`** (120-session ring; oldest sessions trimmed only when the serialized store would exceed 4.6 M characters; duplicate round events are ignored; quota failures drop oldest sessions until saving succeeds). **Tools → Aim Analysis** (also in the lobby Tools menu) opens a full-size panel with session history, twelve summary tiles (spare-excluded hit rate, raw hit rate, spares, real misses, kills, avg shot→kill, avg seen→1st hit, avg 1st hit→kill, avg path efficiency, avg readjustments, true-aim accuracy, true-aim kills), the 9-cell direction grid + per-direction bars, bullet/crosshair/true-aim toggle, first-shot/true-aim/moving/recoil-heavy/blinded noise context, a card per kill with an SVG aim-path plot (target silhouette circle, time-coloured path, start/end markers), first-seen/first-hit timing metrics and all path metrics, and the shot log with filters All/Misses/Hits/Spares. **Sensitivity Finder trial metrics** (`app/sensitivity-finder-core.js` + per-task result table) now also carry `avgTimeToFirstHitMs`, `avgFirstHitToKillMs` and true-aim accuracy/miss counts from the worker observer (telemetry only; the Finder score formula and gameplay are unchanged; legacy payloads keep null). Export JSON and Copy JSON use new `aim:analysis:export` / `aim:analysis:copy` IPC (headless test mode writes to `<userData>/analysis-exports/`). A compact **Aim Analysis · round saved** card appears over the normal results screen with hit rate, misses, spares, kills, top miss direction and an Open button. CSS lives in `app/aim-analysis.css` (added to `THEME_CSS`). No gameplay HUD or input behavior was changed.

**Validation.**

- **Unit tests** — `scripts/test-aim-analysis.cjs` (8 tests): directional sign conventions and 45° diagonal sectors; spare classification (after-kill vs no-target vs real miss, window scaling); aim-path metrics (efficiency, settle, overshoot/undershoot, readjustments, noise floor, empty/single sample); trail downsampling; session summary (spare exclusion, bullet vs aim vs true-aim directions, clean-first-shot directions, moving/still/recoil-heavy separation, per-target timing, kill aggregates, true-aim kill subset); session compaction/storage dedupe/quota trimming/corrupt data; worker tracker with synthetic hitboxes verifying a real hit, spare double-tap after kill, four deliberate misses right/above/left/below, per-kill paths, target timing and summary; and a spray/moving-target tracker test proving 1.5° recoil misses and strafing targets are excluded from true-aim error while seen→first-hit→kill timing is recorded. `scripts/test-sensitivity-finder.cjs` covers spare exclusion in trial accuracy (2 hits / 4 aimed shots = 50% vs raw 2/5 = 40%, all-spare = 0%), legacy payload behavior, and the new first-hit/hit-to-kill/true-aim trial metrics without changing the score formula.
- **Headless AppImage E2E** — `scripts/linux-aim-analysis-e2e.mjs` on build `9a04014b…` (`benchmarks/linux-aim-analysis-e2e.json`, **35/35 checks**, screenshots in `benchmarks/aim-analysis/`): a real Sensitivity Finder — Flick round played with raw mouse input. Worker: 7 shots = 2 hits, 1 spare after-kill (227 ms after kill; excluded from hit rate), 4 real misses with `right h=+0.943°`, `left h=−1.332°`, `above v=+4.708°`, `below v=−1.306°` (all `v/h=0`, gap = angle beyond the enemy silhouette), `effectiveShots=6`, `accuracyPct=33.33` vs `rawAccuracyPct=28.57`; true-aim directions match the 4 clean still-target crosshair misses (moving/recoil/blinded exclusions active); 2 kills: first-shot body kill (first seen 0.008s → first hit 383 ms, path 24.37° in 383 ms, 99.8% straight, peak 1033.8°/s, settle 234.4 ms, 0 readjustments, 40 trail rows) and second kill after 4 misses (first seen 0.406s → first hit 3063 ms, path 82.71° in 2531 ms, 6 readjustments, settle 226.6 ms, 40 trail rows ending at 0 ms); a third enemy is recorded as seen without being hit, and per-target timing is persisted for every enemy life. Page: session saved in `es-aim-analysis-v1`, 9-cell grid matches worker counts, crosshair and true-aim toggles switch to `aimDirections` / `trueAimDirections`, first-hit/first-hit-to-kill/true-aim tiles render, filters show 4 misses/2 hits/1 spare/7 all, all kills render an aim-path SVG, Export JSON writes a valid session file through IPC, the results overlay card opens the panel, the session survives a page reload, and the panel fits 1366×768 with no horizontal overflow.
- **Real desktop** — Finder/Sens tools/ADS & scope UI recheck on build `b630f808…` and installed `5ce7a96b…` (see §4.2 note): no broken UI reproduced; full 25-trial real-input hipfire session reached results with all actions rendered, .
