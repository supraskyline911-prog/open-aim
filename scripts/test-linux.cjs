// Linux/CachyOS build invariants. Fast, offline, no compositor required.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const appDir = path.join(root, "app");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("package ships a single Linux AppImage and no Windows/macOS/deb targets", () => {
  const pkg = JSON.parse(read("app/package.json"));
  assert.equal(pkg.main, "linux-main.cjs");
  assert.deepEqual(pkg.build.linux.target, ["AppImage"]);
  assert.equal(pkg.build.appImage.artifactName, "openVaim-CachyOS-x86_64.AppImage");
  assert.equal(pkg.build.win, undefined);
  assert.equal(pkg.build.mac, undefined);
  assert.equal(pkg.build.deb, undefined);
  assert.match(pkg.scripts.build, /linux-build\.mjs/);
  const extra = JSON.stringify(pkg.build.extraResources);
  assert.match(extra, /openvaim-rawinput/);
  assert.match(extra, /"to":"site"/);
});

test("Windows-only engine, installer, updater and macOS files are gone", () => {
  for (const gone of [
    "native", ".signpath", "Start openVaim.bat",
    "app/mac-main.cjs", "app/mac-engine.js", "app/mac-setup.js", "app/mac-update.js", "app/native-round.js",
    "app/native-round-ui.js", "app/native-video-setting.js", "app/release-updates.js", "app/release-updates-ui.js",
    "app/valorant-import.js", "app/valorant-import-ui.js", "app/valorant-import-ipc.js", "app/game-files.js",
    "app/patch-apply.cjs", "app/patch-update.js", "app/worker-test-main.cjs", "app/build/icon.ico", "app/build/icon.icns",
    "app/build/installer.nsh", "scripts/copy-vc-runtime.mjs", "scripts/build-update-pack.mjs",
    ".github/workflows/windows-installer.yml", ".github/workflows/macos-app.yml",
  ]) assert.equal(fs.existsSync(path.join(root, gone)), false, gone + " should be removed");
});

test("Linux entry, preload and raw mouse bridge are wired", () => {
  const raw = read("app/raw-input.js");
  assert.match(raw, /rawinput[\"'], \"openvaim-rawinput\"/);
  assert.match(raw, /aim:rawmouse/);
  const preload = read("app/preload.js");
  assert.match(preload, /rawMouse:/);
  assert.match(preload, /aim:rawmouse:info/);
  assert.match(preload, /testDelta/);
  assert.doesNotMatch(preload, /aim:native:/);
  const main = read("app/main.js");
  assert.match(main, /rawInput = require\("\.\/raw-input"\)/);
  assert.match(main, /frame: !startFull/);
  assert.match(main, /fullscreen: false/);
  assert.match(main, /setContentSize\(primaryBounds\.width, primaryBounds\.height\)/);
  assert.doesNotMatch(main, /native-round|nativeRoundApi|release-updates|valorant-import|game-files/);
  const bridge = read("app/site/local/threaded-game-bridge.mjs");
  assert.match(bridge, /rawMouse\.onDelta/);
  assert.match(bridge, /const testLock=/);
  assert.match(bridge, /if\(rawPointer\)return canvas\.requestPointerLock\(\)/);
  const pointer = read("app/site/aim-ui/pointer-input.mjs");
  assert.match(pointer, /export function attachRawInput/);
});

test("CachyOS performance defaults and runtime patch anchors match the shipped game bundle", () => {
  const entry = read("app/linux-main.cjs");
  assert.match(entry, /frameMode:"unlimited"/);
  assert.match(entry, /a0=3/);
  for (const file of ["app/site/next/js/BiMsX6Xn.js", "app/site/_assets/r20261021-1/next/js/BiMsX6Xn.js"]) {
    const s = read(file);
    for (const anchor of [
      "function lU(n){return Hv(n).then(e=>{const t=e.clone(!0);return Ev(t),t})}",
      'frameMode:"refresh",maxFps:0,lowLatency:!0,lowLatencyRev:mA',
      "t_=70,mA=2,EA=1",
      'const yE=3,a0=2,BL="al-exp-gpu-backpressure"',
      "function q_(n){const[e,t,i]=dg(n.enemyHighlightColor)",
    ]) assert.equal(s.split(anchor).length - 1, 1, `${file}: ${anchor.slice(0, 40)}`);
    // VALORANT sensitivity constants and ADS/scoped zoom formula live in this bundle.
    assert.match(s, /function dO\(n,e,t\)\{if\(t===null\|\|e<=0\|\|n\.levels\.length===0\)return 1;const i=n\.levels\[Math\.min\(e,n\.levels\.length\)-1\];return\(ig\(n,e\)\?t\.scoped:t\.ads\)\/i\.zoomMultiplier\}/);
    assert.match(s, /const e_=\.07,zh=103/);
  }
  for (const file of ["app/site/next/js/Dc2Dm9E6.js", "app/site/_assets/r20261021-1/next/js/Dc2Dm9E6.js"]) {
    const s = read(file);
    const legacy = "if(!localStorage.getItem('aim-refresh-default-v1')){cy({frameMode:'refresh'});localStorage.setItem('aim-refresh-default-v1','1');}";
    assert.equal(s.split(legacy).length - 1, 1, `${file}: fresh-profile display migration anchor`);
  }
  assert.match(read("app/linux-main.cjs"), /display default legacy migration anchor/);
  for (const file of ["app/site/next/js/OkAdunfX.js", "app/site/_assets/r20261021-1/next/js/OkAdunfX.js"]) {
    const s = read(file);
    assert.match(s, /attachRawInput as __aimAttachRawInput/);
    assert.match(s, /__aimDesktop\?\.rawMouse\?\.available\?__aimAttachRawInput\(\$,T\):__aimAttachPointerInput\(\$,T\)/);
    for (const anchor of ["function Jy(e,t,n,s={}){", "function Bs(G){const ge=n.value?.buy(G)??!1", "function v(b){if(oo(b)){s.buy(b)?"]) assert.equal(s.split(anchor).length - 1, 1, `${file}: ${anchor.slice(0, 30)}`);
  }
  const bridge = read("app/site/local/threaded-game-bridge.mjs");
  assert.match(bridge, /function lookDelta\(dx,dy,eventEpochMs,now,pageDelay\)/);
  assert.match(bridge, /const isLocked=\(\)=>rawLocked\|\|document\.pointerLockElement===canvas/);
});

test("VALORANT sensitivity and cm/360 math", () => {
  const yawPerCount = 0.07;
  const sens = 0.5;
  assert.ok(Math.abs(300 * yawPerCount * sens - 10.5) < 1e-9);
  assert.ok(Math.abs(200 * yawPerCount * sens / 1.25 - 5.6) < 1e-9); // Vandal ADS 1.25x, multiplier 1.0
  const counts360 = 360 / (sens * 0.07);
  assert.ok(Math.abs(counts360 - 10285.714285714286) < 1e-6);
  const cm360 = counts360 / 800 * 2.54; // 800 DPI example
  assert.ok(Math.abs(cm360 - 32.65714285714286) < 1e-6);
  const tools = read("app/player-tools.js");
  assert.match(tools, /yaw: 0\.07/);
  assert.match(tools, /360 \/ \(valorantSens \* 0\.07\)/);
});

test("Rust raw input helper builds and lists selected mice (if built)", (t) => {
  const bin = path.join(root, "tools/rawinput/target/release/openvaim-rawinput");
  if (!fs.existsSync(bin)) return t.skip("rawinput helper not built yet (run scripts/linux-build.mjs)");
  const help = spawnSync(bin, ["--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  const list = spawnSync(bin, ["--list"], { encoding: "utf8" });
  assert.equal(list.status, 0);
  const src = read("tools/rawinput/src/main.rs");
  assert.match(src, /const EV_REL: u16 = 0x02/);
  assert.match(src, /const REL_X: u16 = 0x00/);
  assert.match(src, /SYN_REPORT/);
  assert.match(src, /virtual_name/);
});

test("Linux source files pass Node syntax checks", () => {
  for (const file of ["app/linux-main.cjs", "app/main.js", "app/preload.js", "app/raw-input.js", "app/display-setting.js", "app/backups.js", "app/video-settings.js", "app/language.js", "app/player-tools.js", "app/lobby-bar.js", "app/sensitivity-finder-core.js", "app/sensitivity-finder.js", "app/site/local/threaded-game-bridge.mjs", "app/site/aim-ui/pointer-input.mjs", "scripts/linux-benchmark.mjs", "scripts/linux-latency-probe.mjs", "scripts/linux-headless-test.mjs", "scripts/linux-finder-e2e.mjs", "scripts/linux-finder-recovery-e2e.mjs", "scripts/linux-whole-app-audit.mjs", "scripts/test-sensitivity-finder.cjs", "scripts/linux-build.mjs"]) {
    const r = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
    assert.equal(r.status, 0, file + ": " + r.stderr);
  }
});

test("Sensitivity Finder core, UI, lobby entry, scenarios and IPC wiring are present", () => {
  const main = read("app/main.js");
  for (const needle of [
    'sensitivity-finder-core.js', 'sensitivity-finder.js', '"sensitivity-finder.css"',
    '["SENSITIVITY FINDER CORE"', '["SENSITIVITY FINDER"', 'aim:finder:copy', 'aim:finder:export',
  ]) assert.ok(main.includes(needle), "app/main.js missing " + needle);
  const preload = read("app/preload.js");
  assert.match(preload, /finder:\s*\{/);
  assert.match(preload, /aim:finder:copy/); assert.match(preload, /aim:finder:export/);
  const bar = read("app/lobby-bar.js");
  assert.match(bar, /es-finder-launch/); assert.match(bar, /data-finder-launch|dataset\.finderLaunch/);
  assert.match(bar, /openFinder/); assert.match(bar, /aim-finder-state/);
  const tools = read("app/player-tools.js");
  assert.match(tools, /data-act="finder"/); assert.match(tools, /openFinder/);
  const css = read("app/sensitivity-finder.css");
  for (const cls of [".es-finder-root", ".sf-rec-number", ".sf-curve", ".sf-hud", ".es-finder-launch", ".sf-confirm"]) assert.ok(css.includes(cls), "css missing " + cls);
  const ui = read("app/sensitivity-finder.js");
  for (const needle of ["aim-round-complete", "al-scene-start", "al-sens", "restoreTrainerSens", "applyGameSettings", "es-sens-finder-active-v1", "es-sens-finder-history-v1", "adsSensitivity", "scopedSensitivity", "data-action=\"apply\"", "data-action=\"keep\""]) {
    if (needle === "al-sens") { assert.ok(ui.includes(".hall-sens input")); continue; }
    assert.ok(ui.includes(needle), "sensitivity-finder.js missing " + needle);
  }
  // Six generated Finder drills exist, match the core scenario share codes, and use the real round rules.
  const core = require(path.join(appDir, "sensitivity-finder-core.js"));
  const training = JSON.parse(read("app/training-set.json"));
  let finderCount = 0;
  for (const [key, info] of Object.entries(core.SCENARIOS)) {
    const files = fs.readdirSync(path.join(root, "scenarios")).filter((f) => /^sensitivity-finder-.*\.json$/.test(f));
    assert.ok(files.length === 6, "expected 6 finder scenario files, found " + files.length);
    const doc = Object.entries(core.SCENARIOS).map(([k, v]) => v);
    assert.ok(doc.some((v) => v.code === info.code && v.name === info.name), "SCENARIOS entry " + key);
    const entry = JSON.parse(read(`scenarios/sensitivity-finder-${key === "strafeTracking" ? "strafe-tracking" : key}.json`));
    assert.equal(entry.item.shareCode, info.code);
    assert.equal(entry.item.name, info.name);
    const scene = JSON.parse(entry.scene.doc);
    assert.equal(scene.rules.playerMovable, false);
    if (key === "strafeTracking") {
      assert.equal(scene.rules.scoring, "tracking");
      assert.equal(scene.rules.trackNoFire, true);
      assert.equal(scene.rules.duration, 7);
      const strafe = scene.actors[0].behaviors.find((b) => b.kind === "strafe");
      assert.ok(strafe && strafe.speed[0] <= 3.6, "tracking bot speed should stay moderate");
    } else {
      assert.equal(scene.rules.fireMode, "single");
      assert.equal(scene.rules.perfectAccuracy, true);
      assert.equal(scene.actors[0].body.shape, "humanoid");
    }
    if (key === "ads") { assert.equal(scene.rules.weapon, "guardian"); assert.equal(scene.rules.duration, 6); }
    if (key === "scope") { assert.equal(scene.rules.weapon, "operator"); assert.equal(scene.rules.duration, 8); }
    const item = training.items.find((x) => x.shareCode === info.code);
    assert.ok(item && item.name === info.name, "training-set missing " + info.name);
    finderCount++;
  }
  assert.equal(finderCount, 6);
  assert.equal(training.items.length, 125);
  assert.ok(fs.existsSync(path.join(root, "scripts/make-finder-scenarios.mjs")));
});

test("Linux polish regressions: fresh Unlimited default, backup relaunch, clean offline telemetry and native-only settings hidden", () => {
  const main = read("app/main.js");
  for (const needle of ["/prod-api/api/v1/public/val/aimlab/desktop-seen", "/prod-api/api/v1/public/val/aimlab/lock-events", "/prod-api/api/v1/error-reports", "aimlab\\/plays\\/(?:pw|workshop)", "noopPost"]) assert.ok(main.includes(needle), "main.js missing " + needle);
  const linuxMain = read("app/linux-main.cjs");
  assert.match(linuxMain, /Dc2Dm9E6\\\.js/);
  assert.match(linuxMain, /aim-refresh-default-v1/);
  const backups = read("app/backups.js");
  assert.match(backups, /function relaunchApp\(/);
  assert.match(backups, /relaunchApp\(\)/);
  assert.match(backups, /process\.env\.APPIMAGE/);
  assert.match(backups, /spawn\("\/bin\/sh"/);
  assert.match(backups, /sleep "\$1"; shift; for fd in \/proc\/\$\$\/fd/);
  assert.match(backups, /exec "\$1" "\$\{@:2\}"/);
  assert.match(backups, /detached: true/);
  assert.match(backups, /module\.exports = \{ onStartup, register, studioDrills, relaunchApp \}/);
  assert.match(main, /backups\.relaunchApp\(\)/);
  assert.doesNotMatch(main, /app\.relaunch\(\{ execPath: process\.env\.APPIMAGE/);
  const css = read("app/linux.css");
  assert.match(css, /\[data-setting="rawInputBuffer"\]/);
  assert.match(css, /\[data-setting="nvidiaReflex"\]/);
  const finderCss = read("app/sensitivity-finder.css");
  assert.match(finderCss, /min-width:\s*2000px/);
  assert.match(finderCss, /es-bar-btn\.es-finder-launch span/);
  const language = read("app/language.js");
  assert.match(language, /st-title p/);
  assert.match(language, /lead\.textContent = T\.lead/);
  const video = read("app/video-settings.js");
  assert.doesNotMatch(video, /Not recommended: less smooth than Match display/);
  assert.match(video, /Unlimited renders unpaced/);
  assert.doesNotMatch(video, /e\.key!=='Tab'/);
  assert.doesNotMatch(video, /no Tab focus walking/);
  const finderUi = read("app/sensitivity-finder.js");
  for (const needle of ["function scheduleAutoPause", 'window.addEventListener("blur"', 'window.addEventListener("focus", cancelAutoPause)', 'document.addEventListener("visibilitychange"', 'scheduleAutoPause("pointer-lock")', "saved.invalid", "No valid result was recorded", "Paused automatically because"]) assert.ok(finderUi.includes(needle), "sensitivity-finder.js missing " + needle);
  const finderCore = read("app/sensitivity-finder-core.js");
  assert.match(finderCore, /if \(!scored\.valid && !options\.allowInvalid\)/);
  assert.match(finderCore, /return \{[\s\S]{0,180}valid: false, invalid: true/);
  assert.match(finderCore, /t\.valid !== false/);
});

test("whole-app fresh-player AppImage audit passed", (t) => {
  const file = path.join(root, "benchmarks/whole-app-polish-audit.json");
  if (!fs.existsSync(file)) return t.skip("no whole-app fresh-player audit recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.ok, true);
  assert.ok(r.passed === r.total && r.total >= 25, `${r.passed}/${r.total}`);
  assert.ok(r.checks.every((c) => c.ok));
  assert.equal(r.events.length, 0, "console/page/network errors in fresh-player journey");
  assert.equal(r.result?.trialCount, 25);
  assert.equal(r.actions?.result?.trials, 25);
  const yaw = r.actions?.yawApplied;
  assert.ok(yaw && Math.abs((yaw.dyaw ?? yaw.measured) - yaw.expected) < 0.06);
  assert.equal(r.actions?.backups?.restored?.history, 0);
  assert.ok(r.startup?.processToLobbyReady < 15000, "cold start time");
  assert.equal(r.startup?.workerPacing?.pacing, "unlimited");
});

test("Sensitivity Finder real-engine closed-loop recovery evidence passed", (t) => {
  const file = path.join(root, "benchmarks/finder/recovery-summary.json");
  if (!fs.existsSync(file)) return t.skip("no real-engine recovery suite recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.ok, true);
  assert.ok(r.passed === r.total && r.total >= 50, `${r.passed}/${r.total}`);
  const hip = r.cases.filter((c) => c.mode === "hipfire");
  const ads = r.cases.filter((c) => c.mode === "adsScope");
  assert.ok(hip.length >= 5, "at least 5 hipfire recovery cases");
  assert.ok(ads.length >= 2, "at least 2 ADS+scope recovery cases");
  assert.ok(r.cases.every((c) => c.ok), "every recovery session must pass its checks");
  for (const c of ads) assert.ok(c.measurements.adsScopedMatch, c.tag + " hidden ADS/scoped multipliers");
  assert.ok(r.checks.every((c) => c.ok));
});

test("Sensitivity Finder headless AppImage E2E evidence passed", (t) => {
  const file = path.join(root, "benchmarks/linux-finder-e2e.json");
  if (!fs.existsSync(file)) return t.skip("no Finder headless run recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.ok, true);
  assert.ok(r.passed === r.total && r.total >= 30, `${r.passed}/${r.total}`);
  assert.ok(r.runs?.hipfire?.ok && r.runs?.adsScope?.ok, "both hipfire and ADS+scope runs must pass");
  assert.ok(r.checks.every((c) => c.ok));
});

test("real KDE Wayland desktop AppImage validation passed", (t) => {
  const file = path.join(root, "benchmarks/desktop-real/desktop-real-validation.json");
  if (!fs.existsSync(file)) return t.skip("no real-desktop validation recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.ok, true);
  const dist = path.join(root, "app/dist/openVaim-CachyOS-x86_64.AppImage");
  assert.equal(r.appImage.bytes, fs.statSync(dist).size);
  assert.match(r.appImage.sha256, /^[0-9a-f]{64}$/);
  assert.ok(r.checks && Object.keys(r.checks).length >= 35 && Object.values(r.checks).every(Boolean));
  assert.equal(r.coldLaunch.rawMouse.testMode, false);
  assert.equal(r.coldLaunch.rawMouse.available, true);
  assert.ok(r.finderHipfireRealInput.trials === 25 && r.finderHipfireRealInput.allValid);
  assert.ok(r.finderAdsScopeRealInput.trials === 43 && r.finderAdsScopeRealInput.allValid);
  assert.ok(Math.abs(r.finderHipfireRealInput.pctErrorVsHiddenOptimum) <= 10);
  assert.ok(Math.abs(r.finderAdsScopeRealInput.pctErrorVsHiddenOptimum) <= 15);
  assert.ok(Math.abs(r.pointerLockAndInput.yawMeasurements.hipfire_100_counts.errorDeg) < 0.001);
  assert.ok(r.checks.finderAdsYawMathExact && r.checks.finderScopeYawMathExact);
  for (const [name, ok] of Object.entries(r.keyboardNavigation.checks)) assert.ok(ok, "keyboard nav " + name);
  for (const [name, ok] of Object.entries(r.finderFlows.checks)) assert.ok(ok, "finder flow " + name);
  for (const [name, ok] of Object.entries(r.finderAdsScopeRealInput.checks)) assert.ok(ok, "adsScope " + name);
  for (const [name, ok] of Object.entries(r.settingsRealFlows.checks)) assert.ok(ok, "settings " + name);
  for (const [name, ok] of Object.entries(r.backupsNativeDialogs.checks)) assert.ok(ok, "backups " + name);
  for (const ss of r.evidence.screenshots) assert.ok(fs.existsSync(path.join(root, ss)), "missing screenshot " + ss);
});

test("headless AppImage functional test passed 7/7", (t) => {
  const file = path.join(root, "benchmarks/linux-headless-test.json");
  if (!fs.existsSync(file)) return t.skip("no functional run recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.total, 7);
  assert.equal(r.passed, 7);
  assert.ok(r.results.every((x) => x.ok));
});
