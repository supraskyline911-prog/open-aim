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
  for (const file of ["app/linux-main.cjs", "app/main.js", "app/preload.js", "app/raw-input.js", "app/display-setting.js", "app/site/local/threaded-game-bridge.mjs", "app/site/aim-ui/pointer-input.mjs", "scripts/linux-benchmark.mjs", "scripts/linux-latency-probe.mjs", "scripts/linux-headless-test.mjs", "scripts/linux-build.mjs"]) {
    const r = spawnSync(process.execPath, ["--check", path.join(root, file)], { encoding: "utf8" });
    assert.equal(r.status, 0, file + ": " + r.stderr);
  }
});

test("headless AppImage functional test passed 7/7", (t) => {
  const file = path.join(root, "benchmarks/linux-headless-test.json");
  if (!fs.existsSync(file)) return t.skip("no functional run recorded yet");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(r.total, 7);
  assert.equal(r.passed, 7);
  assert.ok(r.results.every((x) => x.ok));
});
