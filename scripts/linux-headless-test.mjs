#!/usr/bin/env node
// Headless functional test for the packaged Linux AppImage (no OS pointer/keyboard is used).
//
// Launch the AppImage first (preferably under a headless Wayland compositor with OPENVAIM_RAW_TEST=1
// and --remote-debugging-port=9228), then run:
//   node scripts/linux-headless-test.mjs --port 9228
//
// It drives the real AppImage page over CDP and checks:
//   1. real round start on Aim Rush - Layout 1 (test-only lock; raw deltas via the rawMouse bridge)
//   2. raw mouse aiming: +300 counts at sens 0.5 turns the camera by exactly 10.5 deg (0.07 deg/count)
//   3. ADS aiming (right mouse held, Vandal) uses the same VALORANT count scale
//   4. movement: holding W moves the player forward
//   5. shooting: aiming at the tracked bot and firing produces registered hits
//   6. a full 60 s pre-aim drill on Ascent times out into the results screen (score, hit rate, bots killed)
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9228);
const OUT = args.out ? String(args.out) : path.resolve("benchmarks", "linux-headless-test.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (name, ok, detail) => { results.push({ name, ok: !!ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`); };

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:(8000|8137)/.test(t.url));
if (!page) throw new Error("openVaim page not found on port " + PORT);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaljs = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result?.result?.value; };
const waitFor = async (label, fn, timeoutMs = 30000, every = 150) => { const t0 = Date.now(); let last; while (Date.now() - t0 < timeoutMs) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(every); } throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`); };
const hud = () => evaljs(`document.body.innerText.slice(0, 320).replace(/\\n+/g, " | ")`);
const key = (type, code, keyName, vk) => send("Input.dispatchKeyEvent", { type, code, key: keyName, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
const tapKey = async (code, k, vk, hold = 40) => { await key("keyDown", code, k, vk); await sleep(hold); await key("keyUp", code, k, vk); };
const mouse = (type, button, buttons) => send("Input.dispatchMouseEvent", { type, x: 1280, y: 720, button, buttons, clickCount: 1, pointerType: "mouse" });
const rawDelta = (dx, dy) => evaljs(`(()=>{const t=performance.timeOrigin+performance.now(); window.__aimDesktop.rawMouse.testDelta(${Number(dx)},${Number(dy)},t); return t})()`);
let session = null;
const refreshSession = async () => { session = await evaljs(`window.__aimPerformanceMeter?.session?.directory ?? null`); return session; };
const flush = async () => { await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`); await sleep(160); };
async function lastRunningRow() {
  const dir = session || await refreshSession(); if (!dir) return null;
  const cols = JSON.parse(fs.readFileSync(path.join(dir, "worker-schema.json"), "utf8")).columns;
  const raw = fs.readFileSync(path.join(dir, "worker-frames.f64")); const n = cols.length;
  for (let off = Math.floor(raw.length / (n * 8) - 1) * n * 8; off >= 0; off -= n * 8) {
    const row = {}; for (let c = 0; c < n; c++) row[cols[c]] = raw.readDoubleLE(off + c * 8);
    if (row.running === 1) return row;
  }
  return null;
}
const frameNow = async () => { await flush(); return lastRunningRow(); };
const angleDelta = (a, b) => ((b - a + 540) % 360) - 180;
const toLobby = async () => { await send("Page.reload", { ignoreCache: false }); await waitFor("lobby", () => evaljs(`!!([...document.querySelectorAll("button")].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent))&&!document.querySelector("section.al-wkload"))`), 30000); await sleep(900); await refreshSession(); };
const startDrill = async (cardMatcherSource) => {
  // cardMatcherSource is JS placed inside [...buttons].find(b => ...) — returns true for the card button.
  const clicked = await evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>(${cardMatcherSource})(b.textContent.trim().replace(/\\s+/g,' '))); if(!b)return null; b.click(); return b.textContent.trim().replace(/\\s+/g,' ').slice(0,40)})()`);
  if (!clicked) throw new Error("drill card not found: " + cardMatcherSource);
  await sleep(350);
  await evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent)); b.click(); return 1})()`);
  await waitFor("drill ready", () => evaljs(`(()=>{const l=document.querySelector('section.al-wkload'); const c=document.querySelector('.al-scene-start-cue'); return !l && !!c && c.offsetParent!==null})()`), 60000, 250);
  await sleep(350);
  await evaljs(`(()=>{(document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas')).click(); return 1})()`);
  await waitFor("round running", () => evaljs(`(()=>{const t=document.body.innerText; return /SCORE/.test(t)&&/TIME/.test(t)&&!document.querySelector('.al-scene-start-cue')&&!document.querySelector('.al-wkload')&&!([...document.querySelectorAll('button')].some(b=>/^resume$/i.test(b.textContent.trim())&&b.offsetParent!==null))})()`), 15000, 100);
  return clicked;
};

try {
  await send("Page.enable");
  await toLobby();
  const env = await evaljs(`(()=>{const raw=window.__aimDesktop?.rawMouse; const g=document.createElement('canvas').getContext('webgl2'); const e=g&&g.getExtension('WEBGL_debug_renderer_info'); return {testMode:raw?.testMode===true, rawAvailable:raw?.available===true, devices:raw?.devices??[], gl:g?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null, w:innerWidth, h:innerHeight}})()`);
  record("app-image launches headless at 2560x1440", env.w === 2560 && env.h === 1440 && env.rawAvailable && env.testMode, env);

  // 1. Start Aim Rush - Layout 1 and confirm a live round.
  const card = await startDrill(`t=>/^Layout 1/i.test(t)`);
  const running = await waitFor("running frames", async () => { const r = await frameNow(); return r && r.atMs > 0 ? r : null; }, 5000, 150);
  record("round starts (Aim Rush - Layout 1)", /SCORE/.test(await hud()) && /TIME/.test(await hud()) && running.simulationSteps >= 0, { card, hud: await hud() });

  // 2. Raw mouse: +300 counts at the default 0.5 sensitivity = 10.5 degrees (VALORANT: 0.07 deg/count * sens).
  const f0 = await frameNow(); const yaw0 = f0.cameraYawDeg;
  await rawDelta(300, 0); await sleep(180);
  const f1 = await frameNow(); const dyaw = angleDelta(yaw0, f1.cameraYawDeg);
  const expectedHip = -300 * 0.07 * 0.5;
  record("raw aim: +300 counts -> -10.5 deg (0.07 deg/count at sens 0.5)", Math.abs(dyaw - expectedHip) < 0.08, { yaw0, yaw1: f1.cameraYawDeg, deltaDeg: dyaw, expectedDeg: expectedHip });

  // 3. ADS (right mouse held, Vandal 1.25x): VALORANT scales zoomed aim as sensitivity * ADS multiplier /
  // zoom level. With the default 1.0 ADS multiplier that is 0.07 * 0.5 / 1.25 = 0.028 deg/count
  // (200 counts -> 5.6 deg), the same formula VALORANT uses for rifle ADS.
  await mouse("mousePressed", "right", 2); await sleep(550);
  const f2 = await frameNow(); const yaw2 = f2.cameraYawDeg;
  await rawDelta(200, 0); await sleep(180);
  const f3 = await frameNow(); const dyawAds = angleDelta(yaw2, f3.cameraYawDeg);
  await mouse("mouseReleased", "right", 0); await sleep(200);
  const expectedAds = -200 * 0.07 * 0.5 / 1.25;
  record("ADS aim: +200 counts at Vandal 1.25x -> -5.6 deg (0.07 x 0.5 / 1.25)", Math.abs(dyawAds - expectedAds) < 0.08, { yawBefore: yaw2, yawAfter: f3.cameraYawDeg, deltaDeg: dyawAds, expectedDeg: expectedAds });

  // 4. Movement: hold W for 450 ms.
  const m0 = await frameNow();
  await key("keyDown", "KeyW", "w", 87); await sleep(450); await key("keyUp", "KeyW", "w", 87); await sleep(180);
  const m1 = await frameNow();
  const moved = Math.hypot(m1.cameraX - m0.cameraX, m1.cameraZ - m0.cameraZ);
  record("movement: holding W moves the player", moved > 0.6, { from: [m0.cameraX, m0.cameraZ], to: [m1.cameraX, m1.cameraZ], meters: moved });

  // 5. Shooting: steer the camera to the bot's NDC position and fire until a hit registers.
  // Horizontal FOV 103 deg at 16:9, vertical follows from the aspect ratio.
  const HFOV = 103 * Math.PI / 180, aspect = 2560 / 1440, VFOV = 2 * Math.atan(Math.tan(HFOV / 2) / aspect);
  let aim = null, hitDetail = null;
  for (let attempt = 0; attempt < 5 && !hitDetail; attempt++) {
    for (let i = 0; i < 5; i++) {
      const f = await frameNow();
      aim = { botId: f.botId, bx: f.botScreenX, by: f.botScreenY, yaw: f.cameraYawDeg, pitch: f.cameraPitchDeg };
      if (!(f.botId >= 0)) { await sleep(120); continue; }
      if (Math.abs(f.botScreenX) < 0.015 && Math.abs(f.botScreenY) < 0.03) break;
      const ax = Math.atan(f.botScreenX * Math.tan(HFOV / 2)) * 180 / Math.PI;
      const ay = Math.atan(f.botScreenY * Math.tan(VFOV / 2)) * 180 / Math.PI;
      const dx = Math.round(ax / (0.07 * 0.5)); const dy = Math.round(-ay / (0.07 * 0.5));
      if (!dx && !dy) break;
      await rawDelta(dx, dy); await sleep(110);
    }
    const before = await hud();
    await mouse("mousePressed", "left", 1); await sleep(160); await mouse("mouseReleased", "left", 0); await sleep(220);
    const after = await hud();
    const m = /HIT RATE \| (\d+)%/.exec(after);
    if (m && Number(m[1]) > 0) hitDetail = { attempt, before, after, hitRatePct: Number(m[1]), aim };
  }
  record("shooting: aiming at the bot and firing registers hits", !!hitDetail, hitDetail || { aim, hud: await hud() });

  // 6. A full 60 s pre-aim drill on Ascent ends on the results screen.
  await toLobby();
  const preCard = await startDrill(`t=>/^A Main attackAscentPre-aim/i.test(t) || /^A Main attack\\s*Ascent/i.test(t)`);
  await waitFor("results screen", () => evaljs(`(()=>{const t=document.body.innerText; return /Bots killed/i.test(t)&&/Hit rate/i.test(t)&&/Time 60\\.0s/i.test(t)&&!![...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/^play again$/i.test(b.textContent.trim()))})()`), 85000, 400);
  const resultText = await evaljs(`document.body.innerText.slice(0, 2000)`);
  const has = (re) => re.test(resultText);
  record("results: 60 s Ascent pre-aim drill ends with results", has(/Bots killed/i) && has(/Hit rate/i) && has(/Time 60\.0s/i) && has(/PLAY AGAIN/i), { preCard, excerpt: resultText.replace(/\n+/g, " | ").slice(0, 420) });
} catch (err) {
  record("unexpected error", false, String(err?.stack || err));
}

const passed = results.filter((r) => r.ok).length;
const report = { when: new Date().toISOString(), port: PORT, passed, total: results.length, results };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${passed}/${results.length} checks passed; wrote ${OUT}`);
ws.close();
process.exit(passed === results.length ? 0 : 1);
