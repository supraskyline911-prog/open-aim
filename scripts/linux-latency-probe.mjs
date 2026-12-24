#!/usr/bin/env node
// Headless input-to-frame latency probe for openVaim (test mode, no OS input).
// Injects spaced raw mouse deltas through the page's raw input bridge and measures how long
// until the worker frame that contains the yaw change finishes rendering (worker frame
// timestamp minus the injection's epoch timestamp). This is the software input-to-render
// path; display scanout and compositor latency depend on the real display/compositor and
// are estimated separately in LINUX.md.
//
// Usage: node scripts/linux-latency-probe.mjs --port 9228 --label "gs-vulkan-bp3" [--count 40] [--gap 100] [--out FILE]
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9228);
const COUNT = Number(args.count || 40);
const GAP = Number(args.gap || 100);
const LABEL = String(args.label || `latency-${Date.now()}`);
const OUT = args.out ? String(args.out) : path.resolve("benchmarks", `latency-${LABEL.replace(/[^a-z0-9._-]+/gi, "_")}.json`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:(8000|8137)/.test(t.url));
if (!page) throw new Error("openVaim page not found");
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaljs = async (expression) => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result?.result?.value; };
const waitFor = async (label, fn, timeoutMs = 60000, every = 250) => { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { if (await fn().catch(() => false)) return true; await sleep(every); } throw new Error("timeout waiting for " + label); };

await send("Page.enable");
await send("Page.reload", { ignoreCache: false });
await waitFor("lobby", () => evaljs(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>/^Layout 1/i.test(b.textContent.trim())); const s=[...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent)); return !!(b&&s&&!document.querySelector('section.al-wkload'))})()`));
await sleep(1200);
if (!(await evaljs(`window.__aimDesktop?.rawMouse?.testMode===true`))) throw new Error("latency probe needs OPENVAIM_RAW_TEST=1");
await evaljs(`(()=>{[...document.querySelectorAll('button')].find(b=>/^Layout 1/i.test(b.textContent.trim())).click(); return 1})()`);
await sleep(350);
await evaljs(`(()=>{[...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/start training/i.test(b.textContent)).click(); return 1})()`);
await waitFor("drill ready", () => evaljs(`(()=>{const l=document.querySelector('section.al-wkload'); const c=document.querySelector('.al-scene-start-cue'); return !l && !!c && c.offsetParent!==null})()`), 90000, 300);
await sleep(400);
await evaljs(`(()=>{(document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas')).click(); return 1})()`);
await waitFor("round running", () => evaljs(`(()=>{const t=document.body.innerText; return /SCORE/.test(t)&&/TIME/.test(t)&&!document.querySelector('.al-scene-start-cue')&&!document.querySelector('.al-wkload')})()`), 20000, 200);
// Unlimited pacing (F8 toggles display-paced <-> unlimited in the worker bridge).
if ((await evaljs(`(()=>{const t=document.body.textContent||""; return /unlimited/i.test(t)?'unlimited':'paced'})()`)) !== "unlimited") {
  await send("Input.dispatchKeyEvent", { type: "keyDown", code: "F8", key: "F8", windowsVirtualKeyCode: 119, nativeVirtualKeyCode: 119 });
  await sleep(40);
  await send("Input.dispatchKeyEvent", { type: "keyUp", code: "F8", key: "F8", windowsVirtualKeyCode: 119, nativeVirtualKeyCode: 119 });
  await waitFor("unlimited", async () => (await evaljs(`/unlimited/i.test(document.body.textContent||"")`)) === true, 3000, 100);
}
await sleep(1500);
const session = await evaljs(`window.__aimPerformanceMeter?.session?.directory`);
if (!session) throw new Error("no performance session");
await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`);
await sleep(200);
// Inject spaced single-step deltas. +24 counts at 0.5 sens is -0.84 deg of yaw, easy to see.
const injections = [];
for (let i = 0; i < COUNT; i++) {
  const rec = await evaljs(`(()=>{const t=performance.timeOrigin+performance.now(); window.__aimDesktop.rawMouse.testDelta(24,0,t); return t})()`);
  injections.push(rec);
  await sleep(GAP);
}
await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`);
await sleep(250);
const timeline = fs.readFileSync(path.join(session, "timeline.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const workerPackets = timeline.filter((p) => p.source === "worker");
const timeOrigin = workerPackets[workerPackets.length - 1].timeOrigin;
const gpuQueue = workerPackets[workerPackets.length - 1].context?.gpuQueue ?? null;
const settings = workerPackets[workerPackets.length - 1].context?.settings ?? null;
const cols = JSON.parse(fs.readFileSync(path.join(session, "worker-schema.json"), "utf8")).columns;
const n = cols.length; const rawFile = fs.readFileSync(path.join(session, "worker-frames.f64"));
const rows = [];
for (let off = 0; off + n * 8 <= rawFile.length; off += n * 8) { const row = {}; for (let c = 0; c < n; c++) row[cols[c]] = rawFile.readDoubleLE(off + c * 8); rows.push(row); }
const run = rows.filter((r) => r.running === 1);
const first = injections[0] - 200, last = injections.at(-1) + 300;
const windowRows = run.filter((r) => { const e = timeOrigin + r.atMs; return e >= first && e <= last; });
const yawOf = (r) => r.cameraYawDeg;
const lat = [];
let cursor = 0;
for (const t of injections) {
  while (cursor + 1 < windowRows.length && timeOrigin + windowRows[cursor + 1].atMs < t) cursor++;
  let prev = windowRows[Math.max(0, cursor - 1)]; const yaw0 = yawOf(prev);
  let found = null;
  for (let j = cursor; j < Math.min(windowRows.length, cursor + 60); j++) {
    const r = windowRows[j];
    if (timeOrigin + r.atMs < t) continue;
    if (Math.abs(yawOf(r) - yaw0) > 0.5) { found = r; break; }
  }
  if (found) lat.push({ ms: (timeOrigin + found.atMs) - t, frame: found.frameId, intervalMs: found.intervalMs, transitMs: found.mouseTransitMaxMs ?? null, pageDelayMs: found.mousePageDelayMaxMs ?? null });
}
const vals = lat.map((x) => x.ms).sort((a, b) => a - b);
const q = (p) => vals.length ? vals[Math.min(vals.length - 1, Math.max(0, Math.ceil(vals.length * p) - 1))] : null;
const mean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
const gpuSamples = [];
for (const p of workerPackets) if (Array.isArray(p.gpuSamples)) for (const g of p.gpuSamples) if (g.atMs >= (injections[0] - timeOrigin) - 1000 && g.atMs <= (injections.at(-1) - timeOrigin) + 500) gpuSamples.push(g.gpuMs);
const gpuMean = gpuSamples.length ? gpuSamples.reduce((a, b) => a + b, 0) / gpuSamples.length : null;
const report = { label: LABEL, measuredAt: new Date().toISOString(), count: injections.length, matched: vals.length, gapMs: GAP, settings, gpuQueue, inputToFrameCompleteMs: { mean, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: vals.at(-1) ?? null, min: vals[0] ?? null }, gpuMeanMs: gpuMean, samples: lat, session };
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
const f = (v) => v == null ? "n/a" : v.toFixed(2);
console.log(`${LABEL}: input->frame-renderComplete mean ${f(mean)} ms, p50 ${f(q(0.5))}, p95 ${f(q(0.95))}, p99 ${f(q(0.99))}, max ${f(vals.at(-1))} (${vals.length}/${injections.length} matched); GPU mean ${f(gpuMean)} ms; queue ${JSON.stringify(gpuQueue)}`);
console.log(`wrote ${OUT}`);
ws.close();
process.exit(0);
