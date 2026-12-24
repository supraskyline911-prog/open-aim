# Aim Analysis evidence (24 Dec 2026)

Feature description, method and validation details: [LINUX.md §9](../../LINUX.md).

- `build.json` — deliverable AppImage metadata (bytes/SHA-256) and linked evidence for the Aim Analysis build.
- `../linux-aim-analysis-e2e.json` — headless AppImage E2E: real Flick round with kill, spare double-tap, four directional misses and second kill; worker `shotAnalysis`, first-seen/first-hit/kill timing, first-seen error and pre-aim hold, true-aim separation, moving-target lead/lag decomposition, engagement coverage over all seen enemies, persistence, Tools panel, export and reload (37/37 checks).
- `aim-analysis-panel.png`, `aim-analysis-panel-1366x768.png`, `aim-analysis-result-card.png` — captured by that E2E on the current build.
- `real-desktop-ui-recheck.json` — real KDE Wayland desktop retest of the Sensitivity Finder/sensitivity-calibration UI on the prior analytics build and the installed build (full 25-trial real-input hipfire session to results; Sens tools; ADS & scope selection; no broken UI reproduced).
- `../linux-headless-test.json` — refreshed headless functional checks (7/7) on the current AppImage.
- `../linux-finder-e2e.json` — refreshed headless Sensitivity Finder E2E evidence on the current AppImage.
