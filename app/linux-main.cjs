// Linux entry point for openVaim. The game's web files are shipped as the upstream bundles under
// app/site; a few small runtime patches connect them to the threaded worker engine and its shared
// mouse ring. This is the Linux equivalent of the installed upstream launcher, with the Windows
// native-render / Godot / test-profile paths removed.
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const assert = require("node:assert/strict");
const { app } = require("electron");
const PACKAGED = app.isPackaged;
const read = fs.readFileSync.bind(fs);

// SharedArrayBuffer is used by the shared mouse ring between the page and the game worker.
app.commandLine.appendSwitch("enable-features", "SharedArrayBuffer");

fs.readFileSync = function (file, ...args) {
  let value = read(file, ...args);
  if (typeof file === "string" && /site[\\/](?:_assets[\\/]r20261021-1[\\/])?next[\\/]js[\\/]BiMsX6Xn\.js$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    const anchor = "function lU(n){return Hv(n).then(e=>{const t=e.clone(!0);return Ev(t),t})}";
    assert.equal(s.split(anchor).length, 2, "worker map-sections anchor");
    s = s.replace(anchor, "function lU(n){return Hv(n).then(async e=>{const t=e.clone(!0);return Ev(t),globalThis.__aimWorkerThread?await globalThis.__aimPrepareMapSections(t):t})}");
    // CachyOS defaults: Unlimited pacing (the worker scheduler outruns a 280 Hz display and gave
    // better frame-time tails than the worker's own 280 FPS cap), 3 GPU frames in flight via the
    // existing WebGL fence queue (default was 2; 3 cut fence stalls at 2560x1440 and raised both FPS
    // and 1% lows, see LINUX.md), and low-latency/desynchronized off (Chromium refuses it here).
    assert.equal(s.split('frameMode:"refresh",maxFps:0,lowLatency:!0,lowLatencyRev:mA').length - 1, 1, "worker pacing default");
    s = s.replace('frameMode:"refresh",maxFps:0,lowLatency:!0,lowLatencyRev:mA', 'frameMode:"unlimited",maxFps:0,lowLatency:!0,lowLatencyRev:mA');
    for (const [from, to, count] of [
      ["t_=70,mA=2,EA=1", "t_=70,mA=3,EA=1", 1],
      ["lowLatency:!0,lowLatencyRev:mA", "lowLatency:!1,lowLatencyRev:mA", 1],
    ]) {
      assert.equal(s.split(from).length - 1, count, "worker low-latency patch: " + from);
      s = s.split(from).join(to);
    }
    // The worker never runs the page's display-settings store, so export the enemy outline setter.
    assert.equal(s.split("function q_(n){const[e,t,i]=dg(n.enemyHighlightColor)").length, 2, "worker outline export");
    s += "\nexport {q_ as __aimApplyEnemyOutline};\n";
    assert.equal(s.split('const yE=3,a0=2,BL="al-exp-gpu-backpressure"').length - 1, 1, "gpu queue default");
    s = s.replace('const yE=3,a0=2,BL="al-exp-gpu-backpressure"', 'const yE=3,a0=3,BL="al-exp-gpu-backpressure"');
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  // The display-settings store runs a one-time legacy migration on its first load: it seeds
  // Unlimited, then immediately overwrites frameMode with "refresh" whenever aim-refresh-default-v1
  // is missing. On a fresh CachyOS profile that silently defeated the bundle default above and left
  // every new player on display pacing. Mark the migration key without writing "refresh" so the
  // bundled Unlimited default survives first launch (users can still pick Match display in Settings).
  if (typeof file === "string" && /site[\\/](?:_assets[\\/]r20261021-1[\\/])?next[\\/]js[\\/]Dc2Dm9E6\.js$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    const from = "if(!localStorage.getItem('aim-unlimited-v1')){cy({frameMode:'unlimited',maxFps:0,renderEveryNthFrame:1});localStorage.setItem('aim-unlimited-v1','1');}if(!localStorage.getItem('aim-refresh-default-v1')){cy({frameMode:'refresh'});localStorage.setItem('aim-refresh-default-v1','1');}";
    const to = "if(!localStorage.getItem('aim-unlimited-v1')){cy({frameMode:'unlimited',maxFps:0,renderEveryNthFrame:1});localStorage.setItem('aim-unlimited-v1','1');}if(!localStorage.getItem('aim-refresh-default-v1')){localStorage.setItem('aim-refresh-default-v1','1');}";
    assert.equal(s.split(from).length - 1, 1, "display default legacy migration anchor");
    s = s.replace(from, to);
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  // Installed build: keep the dev-only "WORKER TEST" badge out of the game. F8 (display pacing vs
  // unlimited) and F9 (map culling) stay available as power-user switches.
  if (PACKAGED && typeof file === "string" && /site[\\/]local[\\/]threaded-game-bridge\.mjs$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    const from = "pointerEvents:'none'});host.appendChild(badge);";
    const to = "pointerEvents:'none',display:'none'});host.appendChild(badge);";
    assert.equal(s.split(from).length - 1, 1, "release badge patch");
    s = s.replace(from, to);
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  // Installed build: the recording slow-mo keys (V/F6/F7/F10/F11) are never installed, so V reaches
  // the game's ability menu and the round clock stays at 1x.
  if (PACKAGED && typeof file === "string" && /site[\\/]local[\\/]recording-clock\.mjs$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    assert.equal(s.split("installRecordingKeys();").length - 1, 1, "release slow-mo patch");
    s = s.replace("installRecordingKeys();", "/* no slow-mo keys in release builds */");
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  if (typeof file === "string" && /site[\\/]aim-audio[\\/]arcane-sheriff\.mjs$/.test(file)) {
    const s = Buffer.isBuffer(value) ? value.toString() : value;
    const wrapped = "if(!globalThis.__aimWorkerThread){\n" + s + "\n}\n";
    value = Buffer.isBuffer(value) ? Buffer.from(wrapped) : wrapped;
  }
  if (typeof file === "string" && /site[\\/]aim-ui[\\/]scenario-loading\.mjs$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    const anchor = "export function runScenarioLoading(prepare, workshop = null) {";
    assert.equal(s.split(anchor).length, 2, "worker loading anchor");
    s = s.replace(anchor, anchor + "\n  if(globalThis.__aimWorkerThread)return globalThis.__aimWorkerRunLoading(prepare,workshop);");
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  if (typeof file === "string" && /site[\\/](?:_assets[\\/]r20261021-1[\\/])?next[\\/]js[\\/]OkAdunfX\.js$/.test(file)) {
    let s = Buffer.isBuffer(value) ? value.toString() : value;
    const anchor = "function Jy(e,t,n,s={}){";
    assert.equal(s.split(anchor).length, 2, "worker game factory anchor");
    s = "import {createThreadedGame as __aimThreadedGame} from '/local/threaded-game-bridge.mjs';\n" + s.replace(anchor, anchor + "if(!globalThis.__aimWorkerThread)return __aimThreadedGame(e,t,n,s,import.meta.url);");
    const buy = "function Bs(G){const ge=n.value?.buy(G)??!1,qe=Lt(),gt=zt.value;return ge&&qe&&gt&&dn.value?.remember(qe.shareCode,G,gt.original),ge}";
    assert.equal(s.split(buy).length, 2, "worker buy anchor");
    s = s.replace(buy, "async function Bs(G){const ge=await n.value?.buy(G)??!1,qe=Lt(),gt=zt.value;return ge&&qe&&gt&&dn.value?.remember(qe.shareCode,G,gt.original),ge}");
    const menu = "function v(b){if(oo(b)){s.buy(b)?(u.value=b,c.value=null):c.value=\"Detained: you cannot change gear now\";return}if(b===r.value){p(!0);return}if(!s.buy(b)){c.value=\"Detained: you cannot change gear now\";return}r.value=b,p(!0)}";
    assert.equal(s.split(menu).length, 2, "worker buy menu anchor");
    s = s.replace(menu, menu.replace("function v(b)", "async function v(b)").replaceAll("s.buy(b)", "(await s.buy(b))"));
    s += "\nexport {Jy as __workerCreateGame,qp as __workerGameAudio};\n";
    const scheduler = "s.scheduler??(me?_h():void 0)";
    assert.equal(s.split(scheduler).length, 2, "worker scheduler anchor");
    s = s.replace(scheduler, "s.scheduler??(globalThis.__aimWorkerThread?globalThis.__aimWorkerScheduler:(me?_h():void 0))");
    s = s.replace("globalThis.__aimDrillPreparation={engine:Xu,", "globalThis.__aimWorkerScene={snapshot:()=>hs(de),stage:r};globalThis.__aimDrillPreparation={engine:Xu,");
    value = Buffer.isBuffer(value) ? Buffer.from(s) : s;
  }
  return value;
};

const file = path.join(__dirname, "main.js");
const main = read(file, "utf8");
const compiled = new Module(file, module);
compiled.filename = file;
compiled.paths = Module._nodeModulePaths(__dirname);
compiled._compile(main, file);
