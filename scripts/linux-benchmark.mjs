#!/usr/bin/env node
// Headless Linux benchmark for openVaim.
//
// Connects to a running app started with --remote-debugging-port and OPENVAIM_RAW_TEST=1
// (no OS pointer or keyboard is touched), opens "Aim Rush - Layout 1", runs a scripted
// 15 s play workload of raw flicks, strafing and firing, then reads the worker's detailed
// performance capture (frame intervals, CPU phases, GPU timer samples, input transit).
//
// Usage:
//   node scripts/linux-benchmark.mjs --port 9226 --label "vulkan unlimited" [--seconds 15] [--mode unlimited|paced|custom:280] [--out FILE]
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/);
  return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9226);
const MEASURE_MS = Math.round(Number(args.seconds || 15) * 1000);
const WARMUP_MS = Number(args.warmup || 3) * 1000;
const MODE = String(args.mode || "unlimited");
const LABEL = String(args.label || `run-${Date.now()}`);
const OUT = args.out ? String(args.out) : path.resolve("benchmarks", `${LABEL.replace(/[^a-z0-9._-]+/gi, "_")}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:(8000|8137)/.test(t.url));
if (!page) throw new Error("openVaim page not found on port " + PORT);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaljs = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
const waitFor = async (label, fn, timeoutMs = 45000, every = 250) => {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(every);
  }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
};
const keyTap = async (code, key, vk) => {
  await send("Input.dispatchKeyEvent", { type: "keyDown", code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  await sleep(40);
  await send("Input.dispatchKeyEvent", { type: "keyUp", code, key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
};

// Optional persisted display settings (lowLatency, frame cap, ...) for this run.
if (args.settings) {
  const json = String(args.settings);
  JSON.parse(json); // validate
  await evaljs(`localStorage.setItem("al-display-settings-v1", ${JSON.stringify(json)}); 1`);
}
if (args.clearSettings) await evaljs(`localStorage.removeItem("al-display-settings-v1"); 1`);
if (args.backpressure !== undefined) await evaljs(`localStorage.setItem("al-exp-gpu-backpressure", ${JSON.stringify(String(args.backpressure))}); 1`);

// 1. Reload to a clean lobby, select Aim Rush Layout 1 and start it.
await send("Page.enable");
await send("Page.reload", { ignoreCache: false });
await waitFor("lobby", () => evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>/^Layout 1/i.test(b.textContent.trim())); const s=[...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent)); return !!(b&&s&&!document.querySelector('section.al-wkload'))})()`), 45000);
await sleep(1500);
const pre = await evaljs(`(()=>{const raw=window.__aimDesktop?.rawMouse; const g=document.createElement('canvas').getContext('webgl2'); const e=g&&g.getExtension('WEBGL_debug_renderer_info'); return {testMode:!!raw?.testMode, rawAvailable:!!raw?.available, renderer:g?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null, vendor:g?g.getParameter(e.UNMASKED_VENDOR_WEBGL):null, version:g?g.getParameter(g.VERSION):null, userAgent:navigator.userAgent, dpr:devicePixelRatio, w:innerWidth, h:innerHeight, savedSettings:localStorage.getItem("al-display-settings-v1"),backpressure:localStorage.getItem("al-exp-gpu-backpressure")}})()`);
if (!pre.testMode) throw new Error("benchmark needs OPENVAIM_RAW_TEST=1 (headless mode): " + JSON.stringify(pre));
if (!args.allowSmall && (pre.w < 2000 || pre.h < 1000)) throw new Error(`window is ${pre.w}x${pre.h}, expected at least 2000x1000 (use --allowSmall to override)`);
await evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>/^Layout 1/i.test(b.textContent.trim())); b.click(); return 1})()`);
await sleep(400);
await evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent)); b.click(); return 1})()`);
await waitFor("drill ready", () => evaljs(`(()=>{const l=document.querySelector('section.al-wkload'); const c=document.querySelector('.al-scene-start-cue'); return !l && !!c && c.offsetParent!==null})()`), 60000, 300);
await sleep(500);
await evaljs(`(()=>{const e=document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas'); e.click(); return 1})()`);
await waitFor("round running", () => evaljs(`(()=>{const t=document.body.innerText; return /SCORE/.test(t)&&/TIME/.test(t)&&!document.querySelector('.al-scene-start-cue')&&!document.querySelector('.al-wkload')})()`), 20000, 200);

// 2. Set pacing with F8 (bridge toggles display paced <-> unlimited and tells the worker).
const badge = () => evaljs(`(()=>{const t=document.body.textContent||""; return /unlimited/i.test(t)?'unlimited':'paced'})()`);
let pacing = await badge();
if (MODE === "unlimited" && pacing !== "unlimited") { await keyTap("F8", "F8", 119); await waitFor("unlimited", async () => (await badge()) === "unlimited", 3000, 100); pacing = "unlimited"; }
if (MODE === "paced" && pacing !== "paced") { await keyTap("F8", "F8", 119); await waitFor("paced", async () => (await badge()) === "paced", 3000, 100); pacing = "paced"; }
if (MODE.startsWith("custom")) pacing = MODE;
await sleep(WARMUP_MS);
const lowLatencyInfo = await evaljs(`window.__aimWorkerLowLatency ?? null`);
const session = await evaljs(`window.__aimPerformanceMeter?.session?.directory`);
if (!session) throw new Error("no performance session");
await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`);
await sleep(250);

// 3. Scripted play workload. Runs entirely in the page; no real OS input.
const measureMs = MEASURE_MS;
await evaljs(`(() => {
  if (window.__benchStop) window.__benchStop();
  const D = ${measureMs}; const start = performance.now();
  const held = new Set(); const timers = [];
  const setKey = (code, on) => {
    if (on === held.has(code)) return;
    const key = code === "Space" ? " " : code.slice(-1).toLowerCase();
    if (on) { held.add(code); document.dispatchEvent(new KeyboardEvent("keydown", { code, key, bubbles: true, cancelable: true })); }
    else { held.delete(code); document.dispatchEvent(new KeyboardEvent("keyup", { code, key, bubbles: true, cancelable: true })); }
  };
  const fire = (on) => {
    const c = document.querySelector(".al-stage-canvas"); if (!c) return;
    c.dispatchEvent(new MouseEvent(on ? "mousedown" : "mouseup", { button: 0, buttons: on ? 1 : 0, bubbles: true, cancelable: true, clientX: innerWidth / 2, clientY: innerHeight / 2 }));
  };
  let lastMove = 0, fireUntil = 0, nextBurst = 400, shotCount = 0, moveCount = 0;
  const seq = ["KeyW", "KeyD", "KeyS", "KeyA"];
  const step = () => {
    const t = performance.now() - start; if (t >= D) return;
    const raw = window.__aimDesktop.rawMouse;
    if (t - lastMove >= 16) {
      lastMove = t; const s = t / 1000;
      const dx = Math.round(20 * Math.sin(s * 6.283185 * 1.7) + 16 * Math.sin(s * 6.283185 * 0.37 + 0.6));
      const dy = Math.round(9 * Math.sin(s * 6.283185 * 1.13 + 0.3));
      if (dx || dy) { raw.testDelta(dx, dy, performance.timeOrigin + performance.now()); moveCount++; }
    }
    const cur = seq[Math.floor(t / 700) % seq.length];
    for (const k of seq) setKey(k, k === cur);
    if (t >= nextBurst) { fire(true); fireUntil = t + 230; nextBurst = t + 1150; shotCount++; }
    if (fireUntil && t >= fireUntil) { fire(false); fireUntil = 0; }
  };
  const timer = setInterval(step, 4); timers.push(timer);
  window.__benchStop = () => { for (const id of timers) clearInterval(id); for (const k of [...held]) setKey(k, false); if (fireUntil) fire(false); fireUntil = 0; return { moveCount, shotCount, held: [...held] }; };
  return 1;
})()`);
await sleep(MEASURE_MS + 120);
const workload = await evaljs(`window.__benchStop ? window.__benchStop() : null`);
await sleep(350);
await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`);
await sleep(250);
const hudEnd = await evaljs(`document.body.innerText.slice(0, 220).replace(/\\n+/g, ' | ')`);

// 4. Parse the capture.
const schema = JSON.parse(fs.readFileSync(path.join(session, "worker-schema.json"), "utf8"));
const cols = schema.columns; const n = cols.length;
const rawFile = fs.readFileSync(path.join(session, "worker-frames.f64"));
const rows = [];
for (let off = 0; off + n * 8 <= rawFile.length; off += n * 8) {
  const row = {}; for (let c = 0; c < n; c++) row[cols[c]] = rawFile.readDoubleLE(off + c * 8);
  rows.push(row);
}
const allRun = rows.filter((r) => r.running === 1);
if (allRun.length < 10) throw new Error("not enough running frames: " + allRun.length);
const endAt = allRun[allRun.length - 1].atMs;
// The worker keeps running until flush; select the last MEASURE_MS window plus the trailing idle tail (about 0.5 s).
const measureEnd = endAt - 450;
const measureStart = measureEnd - MEASURE_MS;
const win = rows.filter((r) => r.running === 1 && r.atMs > measureStart && r.atMs <= measureEnd);
const intervals = win.map((r) => r.intervalMs).filter((v) => v > 0).sort((a, b) => a - b);
const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => a.length ? sum(a) / a.length : null;
const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.max(0, Math.ceil(a.length * p) - 1))] : null;
const lowFps = (fraction) => { const k = Math.ceil(intervals.length * fraction); if (!k) return null; const slow = intervals.slice(-k); const ms = mean(slow); return ms ? 1000 / ms : null; };
const col = (name) => win.map((r) => r[name]);
const stats = (name) => { const a = col(name).filter((v) => Number.isFinite(v)); const s = a.filter((v) => v !== 0).sort((x, y) => x - y); return { mean: mean(a), p50: pct(s, 0.5), p95: pct(s, 0.95), p99: pct(s, 0.99), max: s.at(-1) ?? null, nonzero: s.length }; };
const timeline = fs.readFileSync(path.join(session, "timeline.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((p) => p && p.source === "worker");
const gpuSamples = [];
let context = null;
for (const p of timeline) {
  if (p.atMs >= measureStart - 2000 && p.atMs <= measureEnd + 500 && p.context) context = p.context;
  if (Array.isArray(p.gpuSamples)) for (const g of p.gpuSamples) if (g.atMs > measureStart && g.atMs <= measureEnd + 200) gpuSamples.push(g.gpuMs);
}
const gpu = { status: timeline.at(-1)?.gpu?.status ?? null, count: gpuSamples.length, meanMs: mean(gpuSamples), p95Ms: pct([...gpuSamples].sort((a, b) => a - b), 0.95), maxMs: gpuSamples.length ? Math.max(...gpuSamples) : null };
const totalMs = mean(intervals) * intervals.length;
const mouseRows = win.filter((r) => r.mouseEvents > 0);
const report = {
  label: LABEL,
  measuredAt: new Date().toISOString(),
  mode: MODE, pacing, lowLatencyInfo, workload, measureMs: MEASURE_MS, session,
  app: pre,
  map: context?.map ?? null, canvas: context?.canvas ?? null, settings: context?.settings ?? null, pacingContext: context?.pacing ?? null,
  antiAliasing: context?.antiAliasing ?? null,
  frames: { count: win.length, durationMs: totalMs, segments: new Set(col("segment")).size, fpsMean: totalMs ? 1000 * win.length / totalMs : null, onePercentLowFps: lowFps(0.01), pointOnePercentLowFps: lowFps(0.001), p50Ms: pct(intervals, 0.5), p95Ms: pct(intervals, 0.95), p99Ms: pct(intervals, 0.99), worstMs: intervals.at(-1), overBudget: Object.fromEntries([60, 120, 144, 165, 240, 280].map((f) => [f, intervals.filter((ms) => ms > 1000 / f).length])) },
  cpuMs: Object.fromEntries(["simulationCpuMs", "renderCpuMs", "drawCpuMs", "viewportCpuMs", "stepCpuMs", "snapshotCpuMs", "actorsCpuMs", "mapCullingCpuMs", "schedulerWaitMs", "schedulerIdleMs", "rafDeliveryLagMs", "mousePageDelayMaxMs", "mouseTransitMaxMs"].map((k) => [k, stats(k)])),
  mouse: { framesWithEvents: mouseRows.length, eventsOnThoseFrames: sum(mouseRows.map((r) => r.mouseEvents)), maxTransitMs: mouseRows.length ? Math.max(...mouseRows.map((r) => r.mouseTransitMaxMs)) : null, maxPageDelayMs: mouseRows.length ? Math.max(...mouseRows.map((r) => r.mousePageDelayMaxMs)) : null },
  gpu,
  hudEnd,
  system: { kernel: (await import("node:os")).release(), cpu: (await import("node:os")).cpus()[0]?.model, logicalCpus: (await import("node:os")).cpus().length, loadavg: (await import("node:os")).loadavg() },
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
const fmt = (v, d = 2) => v == null ? "n/a" : Number(v).toFixed(d);
console.log(`${LABEL}: ${fmt(report.frames.fpsMean, 1)} FPS mean, 1% low ${fmt(report.frames.onePercentLowFps, 1)}, 0.1% low ${fmt(report.frames.pointOnePercentLowFps, 1)}, p50 ${fmt(report.frames.p50Ms)} ms, p95 ${fmt(report.frames.p95Ms)} ms, p99 ${fmt(report.frames.p99Ms)} ms, worst ${fmt(report.frames.worstMs)} ms`);
console.log(`  renderer: ${pre.renderer}`);
console.log(`  cpu sim ${fmt(report.cpuMs.simulationCpuMs.mean)} ms, render ${fmt(report.cpuMs.renderCpuMs.mean)} ms, draw ${fmt(report.cpuMs.drawCpuMs.mean)} ms, gpu ${fmt(gpu.meanMs)} ms (${gpu.count} samples, ${gpu.status})`);
console.log(`  mouse: ${report.mouse.framesWithEvents} frames with events, transit max ${fmt(report.mouse.maxTransitMs)} ms, page delay max ${fmt(report.mouse.maxPageDelayMs)} ms, workload ${JSON.stringify(workload)}`);
console.log(`wrote ${OUT}`);
ws.close();
process.exit(0);
