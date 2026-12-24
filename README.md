# openVaim — CachyOS / Linux build

openVaim is a Linux build of the VALORANT aim trainer with real maps, real recoil, movement accuracy, bots and 90 drills, packaged as **one AppImage** for CachyOS.

This fork drops the Windows native engine (C++/D3D11, MSVC/vcpkg, NSIS installer, PowerShell updater, Windows VALORANT settings import) and every macOS file. Rounds run in the bundled web engine (Three.js/WebGL2 inside Electron's Chromium) with the Windows-only paths removed. A small **Rust evdev helper** supplies genuinely unaccelerated mouse counts, because Chromium on Linux refuses `requestPointerLock({unadjustedMovement: true})`.

## What you get

- **Single file:** `app/dist/openVaim-CachyOS-x86_64.AppImage` (1956.4 MiB, 2,051,442,502 bytes, sha256 `01c658afc0288d17f4f8d18319c996afb4d82a447b3b54ae76524adb9ab9da32`). No `.deb`, no installer, no external runtime.
- **Aim Analysis (new):** every round now records directional misses relative to the nearest enemy (left/right/above/below, diagonals, signed horizontal/vertical angles, bullet path **and** crosshair aim separately from recoil/spread), excludes post-kill extra shots as **spare** shots (`after-kill`/`no-target`) from hit rate and Sensitivity Finder scoring, and keeps a detailed per-kill aim path (overshoot/undershoot, readjustments, path efficiency, settle time, peak speed, timing). Sessions persist in `es-aim-analysis-v1` and open from **Tools → Aim Analysis** (session history, 9-cell miss-direction grid with bullet/crosshair toggle, noise context, per-kill SVG aim paths, shot log with filters, JSON export/copy) with a compact summary card on the results screen. Each target life records when it was first seen, its first-seen crosshair error, how long the first hit took and first-hit-to-kill time, and an engagement summary covers every visible enemy (hit/killed/never hit); each kill also records first-seen error (how far the crosshair was when the enemy appeared) and pre-aim hold (quiet time before the approach moved), averaged on all-kill/true-aim summaries and shown on kill cards; true-aim stats use crosshair direction only and exclude spares, moving targets, blinded shots and recoil/spread over 0.75°; moving-target misses are decomposed into ahead/behind/cross-track relative to target motion, and centre-relative crosshair error on every aimed shot (hits included) powers a true-aim precision summary (mean/median error, bias, first shot) and Finder trial metrics. Validation: unit tests + headless AppImage E2E **37/37** (`benchmarks/linux-aim-analysis-e2e.json`); details in [LINUX.md §9](LINUX.md).
- **Raw mouse aiming:** reads `REL_X`/`REL_Y` straight from `/dev/input/event*` (physical mice are readable through the standard `input`-group ACL). No compositor pointer acceleration, no `unadjustedMovement` dependency. Verified on the real KDE Wayland desktop with the final AppImage: real click → pointer lock, real Esc release with no stuck grab, hipfire +100 counts = −3.5000°, pitch +20 counts = −0.7000°, Vandal ADS 1.25× +100 counts = −2.8000°.
- **VALORANT sensitivity:** hipfire is exactly `0.07° × sensitivity` per count; ADS/scoped aim uses the game's zoom-level formula `multiplier / zoomMultiplier` (Vandal 1.25×, Operator 2.5×/5×, …). Verified in the live round: +300 counts at sens 0.5 turned the camera by exactly 10.5°; +200 counts while ADS with the Vandal turned it 5.6° (0.07 × 0.5 ÷ 1.25). `player-tools.js` computes counts-for-360° as `360 / (sens × 0.07)`.
- **Sensitivity Finder:** a dedicated guided calibration mode in the lobby top bar, Tools menu and Sens tools. It runs 25 real-engine trials (or 43 with ADS & scope) through six generated drills, hides shuffled A/B/C/D candidate sensitivities, fits an asymmetric Gaussian response with task offsets and outlier-robust search, reports VALORANT hipfire sens, eDPI, cm/360, confidence range, expected improvement, performance curve and per-task breakdown, checks ADS and scoped multipliers (0.8/1.0/1.2 each, 3 blind trials per multiplier compared by median), and adds Apply/Keep/Undo, Retest, JSON export, share summary, history and pause/resume/abort persistence. Nothing is written to settings until Apply; ADS/scoped Apply updates the running worker live through the game's real Settings inputs. Blind confirmation is checked per task (`confirmation.taskDeltas`/`consistent`; a split confirmation never counts as a strong win and lowers confidence). Results also include a **Coaching diagnostics** card computed from the scored trials — true-aim accuracy vs all aimed shots, recoil/spread/moving/blinded noise misses, flick overshoot/undershoot, path straightness/corrections/settle, timing, crosshair centre bias, first-seen error/pre-aim hold, target coverage (visible/killed/never hit) and strafe tracking, with honest practice advice that never reads mechanical noise as sensitivity error (also exported in result JSON and the share summary `Shot noise:` line). Trials where recoil/spread, moving targets or blinding removed shots from true aim carry a reduced clean-aim factor (0.50–1.00) in their fit weight (`noiseFactor` exported per trial), so mechanical noise cannot dominate the sensitivity curve. Real-engine closed-loop virtual-player recovery is recorded in [`benchmarks/finder/recovery-summary.json`](benchmarks/finder/recovery-summary.json) (8 full AppImage sessions, 76/76 checks: 6 hipfire across 0.2–1.8 / 400–3200 DPI / both goals with one noisy stress session, and 2 ADS+scope sessions recovering hidden 1.2/0.8 and 0.8/1.2 multipliers exactly; all hidden optima inside the 90% range; median absolute error 3.0%). A fresh-player whole-app audit (clean profile, different cwd, normal drill, pause/reload/resume Finder, Apply/relaunch/live-yaw/Undo, history/export, Backups restore/relaunch, 2560×1440 + 1366×768) is recorded in [`benchmarks/whole-app-polish-audit.json`](benchmarks/whole-app-polish-audit.json) (31/31 checks, zero console/network errors). **Real-desktop validation on the accepted baseline build (`5ce7a96b…`)** is recorded in [`benchmarks/desktop-real/desktop-real-validation.json`](benchmarks/desktop-real/desktop-real-validation.json) (42/42 checks: KDE Wayland cold launch with physical mice, real click/pointer lock/Esc, real keyboard navigation, full 25-trial hipfire and 43-trial ADS/scope Finder sessions with real evdev input — hidden-optimum error +1.8% / −9.4%, ESC auto-pause and same-trial resume restoring sensitivity and ADS multiplier, blank-trial rejection + Retry, Apply → Sens tools → Undo, reload/discard/abort/pause persistence, exact ADS/scope yaw math, normal-drill parity, real Settings flows and native Backups Export/Import/Open-folder dialogs). The prior `b630f808…` analytics build was rechecked on the real KDE Wayland desktop for the Finder/Sens tools/ADS & scope UI (full 25-trial real-input hipfire session to results; no broken UI) in [`benchmarks/aim-analysis/real-desktop-ui-recheck.json`](benchmarks/aim-analysis/real-desktop-ui-recheck.json). The cleanup build `ded31f37…` removed all legacy third-party social, donation and supporter UI and old-owner references; the `9a04014b…` build added first-seen → first-hit → kill timing and true-aim separation; the `a1b74299…` build added moving-target lead/lag coaching data and coaching-safe Finder recommendations; the `3d3bb127…` build added a per-trial Finder log/export and made Keep current the primary action when keeping is recommended; the `c5dbef4d…` build added noise diagnostics (residual scatter, outlier trials, per-trial fit residuals) and explicit low-confidence noise explanations; the `3b7166cc…` build added centre-relative aim precision on every aimed shot (hits included), surfaced in Aim Analysis and Finder metrics; the `12f25eea…` build added evidence-weighted trial fitting (kills/shots/frames reliability) and residual session-drift diagnostics (warm-up/fatigue visibility) with honest low-confidence explanations; the `5eb9bb3b…` build added drift-aware confidence (flagged session drift lowers confidence by a bounded 0.70–0.86 factor, exported and explained in UI/share text) plus first-seen error and pre-aim hold coaching data; the `d7bc3e70…` build added Finder coaching diagnostics (true-aim noise separation, aim habits and honest advice) with richer per-trial/task metrics; the `8af9085f…` build added noise-gated clean-aim trial weighting (0.50–1.00 factor for trials with recoil/moving/blinded noise) with per-trial weight/noiseFactor transparency; the current build `01c658af…` adds task-consistent blind confirmation (split confirmations never count as strong wins) and all-enemy engagement coverage (seen/hit/killed/never-hit + first-sight error for every visible target), re-validated with the full headless suite.
- **CachyOS performance defaults:** Unlimited pacing and 3 GPU frames in flight via the existing WebGL fence queue. At 2560×1440 on the Intel Arc B580 this raised the shipped AppImage to **~598–612 FPS mean, 187–193 FPS 1% low, 4.6–5.0 ms p99** in a scripted flick/strafe/fire workload, with **2.37 ms mean input→render-complete** (down from 367–391 FPS / 134–168 FPS 1% low in the untuned baseline).
- **Zero-touch testing:** no OS pointer or keyboard is used by the test/benchmark scripts (`OPENVAIM_RAW_TEST=1` replaces the evdev helper with an injectable test source and a test-only lock; production builds keep real pointer lock and real evdev input).

Full numbers, backend comparison and methodology: [LINUX.md](LINUX.md). Raw evidence: [benchmarks/](benchmarks/).

## Run

```bash
chmod +x app/dist/openVaim-CachyOS-x86_64.AppImage
./app/dist/openVaim-CachyOS-x86_64.AppImage
```

The window opens fullscreen on Wayland (KWin or gamescope), sized to the primary display; F11 toggles fullscreen, and Settings → Video → Display mode offers Fullscreen / Borderless / Windowed. In-game **F8** toggles display-paced ↔ unlimited pacing, **F9** cycles map culling; the default is unlimited (see LINUX.md for why).

### Raw mouse permissions

`/dev/input/event*` is normally readable by the logged-in desktop user on CachyOS (systemd-logind ACL / `input` group). Check with:

```bash
tools/rawinput/target/release/openvaim-rawinput --list
```

If no physical mouse is available the helper reports it and the game falls back to browser pointer-lock movement. `OPENVAIM_RAW_INCLUDE_VIRTUAL=1` adds uinput/virtual devices (used for automation), and `OPENVAIM_RAW_DEVICES=event3,event13` restricts the list.

## Build

Requirements: CachyOS/Arch x86_64, Node.js 20+, npm, Rust/cargo, the bundled Electron (installed by `npm install`), and network access for the first Electron download.

```bash
cd app
npm install
npm run build          # runs scripts/linux-build.mjs -> app/dist/openVaim-CachyOS-x86_64.AppImage
npm test               # 80 offline checks (upstream + Linux invariants + Finder core/synthetic recovery + Aim Analysis + evidence + cleanup guard)
```

`scripts/linux-build.mjs` generates `training-set.json`, builds `tools/rawinput`, runs `electron-builder --linux AppImage`, removes the unpacked staging folder and prints the SHA-256.

## Layout

- `app/linux-main.cjs` — Linux entry: connects the shipped web game bundle to the threaded worker engine, sets CachyOS defaults (Unlimited pacing, GPU queue depth 3), and loads `main.js`.
- `app/raw-input.js` + `tools/rawinput/` — Rust evdev reader and Electron IPC bridge.
- `app/main.js`, `app/preload.js` — local static server, fullscreen/tiling window handling, preload bridge.
- `app/display-setting.js`, `app/linux.css` — Display mode setting and Linux-only styles.
- `app/sensitivity-finder-core.js`, `app/sensitivity-finder.js`, `app/sensitivity-finder.css`, `scripts/make-finder-scenarios.mjs`, `scripts/linux-finder-e2e.mjs`, `scripts/linux-finder-recovery-e2e.mjs`, `scripts/test-sensitivity-finder.cjs` — Sensitivity Finder logic/UI, generated drills, headless E2E and real-engine closed-loop recovery harnesses, and tests (evidence in `benchmarks/finder/`).
- `app/site/local/aim-analysis-core.js`, `app/site/local/aim-shot-analysis.mjs`, `app/aim-analysis.js`, `app/aim-analysis.css`, `scripts/linux-aim-analysis-e2e.mjs`, `scripts/test-aim-analysis.cjs` — directional miss analysis, spare-shot exclusion, per-kill aim paths, persistence/UI, E2E and unit tests (evidence in `benchmarks/aim-analysis/`), wired into the engine by `app/linux-main.cjs` (see LINUX.md §9).
- `scripts/linux-build.mjs`, `scripts/linux-headless-test.mjs`, `scripts/linux-benchmark.mjs`, `scripts/linux-latency-probe.mjs` — build, functional, throughput and input-latency harnesses.
- `benchmarks/` — recorded results for every table in LINUX.md.

## Known limits

- Run replay (watch top-10 runs) and rebuilding a published Studio drill without a local copy needed the Windows native engine and return a clear error instead.
- The Chromium build refuses desynchronized/`lowLatency` canvases on Linux (`desynchronized:false` verified), so low-latency present mode stays off.
- The current `01c658af…` AppImage was validated headless (functional 7/7, Aim Analysis E2E 37/37, refreshed Finder E2E 52/52, `npm test` 80/80). The prior `b630f808…` analytics build was rechecked on the real KDE Wayland desktop for the Sensitivity Finder/Sens tools/ADS & scope UI (full 25-trial real-input hipfire session reached results; no broken UI reproduced). The prior real-desktop 42/42 validation, 76/76 closed-loop recovery suite, whole-app 31/31 audit and performance/latency numbers remain recorded on earlier accepted builds; render benchmarks and the recovery suite remain headless, KWin direct scanout on the physical 280 Hz panel is not measured, and real Finder sessions used a closed-loop autopilot rather than a human player (human feel/comfort is untested). See LINUX.md §8–§9.

## Credits and license

MIT. VALORANT and its assets belong to Riot Games; this is an unaffiliated fan project.
