#!/usr/bin/env node
// Headless end-to-end validation for Aim Analysis on the real packaged Linux AppImage.
// Requires the app launched headless with OPENVAIM_RAW_TEST=1, AIM_PERF_METER=1 and
// --remote-debugging-port=<port>:
//   node scripts/linux-aim-analysis-e2e.mjs --port 9228 --out benchmarks/linux-aim-analysis-e2e.json
//
// It plays a real Sensitivity Finder — Flick trial with raw-mouse aim, fires a kill, a spare
// double-tap after the kill, and deliberate right / left / above / below misses, then verifies:
//   - worker shotAnalysis (directional angles, spare exclusion, hitboxes, aim paths, summary)
//   - page persistence in localStorage (es-aim-analysis-v1), surviving a reload
//   - Tools > Aim Analysis panel (9-cell grid, bullet/crosshair toggle, shots filter, kill SVGs)
//   - JSON export via the Electron IPC bridge (written to the profile's analysis-exports folder)
//   - the results-screen summary card.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9228);
const OUT = args.out ? String(args.out) : path.resolve("benchmarks", "linux-aim-analysis-e2e.json");
const SHOTS = args.shots ? String(args.shots) : "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const distPath = path.resolve("app/dist/openVaim-CachyOS-x86_64.AppImage");
const appImage = fs.existsSync(distPath) ? (() => { const st = fs.statSync(distPath); return { file: "app/dist/openVaim-CachyOS-x86_64.AppImage", bytes: st.size, mib: Number((st.size / 1048576).toFixed(1)), sha256: crypto.createHash("sha256").update(fs.readFileSync(distPath)).digest("hex") }; })() : null;
const report = { when: new Date().toISOString(), port: PORT, appImage, checks: [], shots: [], summary: null, ui: {}, export: null };
const check = (name, ok, detail) => {
  const item = { name, ok: !!ok, detail };
  report.checks.push(item);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ": " + (typeof detail === "string" ? detail : JSON.stringify(detail))}`);
  return !!ok;
};

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:\d+/.test(t.url));
if (!page) throw new Error("openVaim page not found on port " + PORT);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let nextId = 1; const pending = new Map();
ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
  return r.result?.result?.value;
};
const waitFor = async (label, fn, timeoutMs = 30000, every = 120) => {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeoutMs) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(every); }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
};
const shot = async (name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
};
const mouse = (type, button, buttons) => send("Input.dispatchMouseEvent", { type, x: 1280, y: 720, button, buttons, clickCount: 1, pointerType: "mouse" });
const rawDelta = (dx, dy) => ev(`(()=>{const t=performance.timeOrigin+performance.now(); window.__aimDesktop.rawMouse.testDelta(${Number(dx)},${Number(dy)},t); return t})()`);
const fire = async () => { await mouse("mousePressed", "left", 1); await sleep(32); await mouse("mouseReleased", "left", 0); await sleep(140); };

// ---------- worker capture frames (for aiming at the bot like a player) ----------
// The performance meter's latest worker frame carries the bot/camera world positions.  Aiming
// in world space converges in a couple of raw-mouse steps and is independent of render lag.
async function workerFrame() {
  const raw = await ev(`(async()=>{const m=window.__aimPerformanceMeter; if(!m)return null; await m.flush(); const w=m.latest?.worker; if(!w||!w.columns||!w.frames)return null; const cols=w.columns, fr=w.frames, N=cols.length; if(fr.length<N)return null; const off=fr.length-N; const f={}; for(let c=0;c<N;c++)f[cols[c]]=fr[off+c]; return JSON.stringify(f);})()`);
  return raw ? JSON.parse(raw) : null;
}
const normDeg = (d) => ((d + 540) % 360) - 180;
const COUNTS_PER_DEG = 1 / (0.07 * 0.5); // raw counts per degree at sensitivity 0.5
// Aim at the bot's centre with an extra vertical offset in metres above its base (height 0.68
// is the upper body / head area; negative heights aim below the feet; > 1.2 is over the head).
async function aimAtHeight(height, maxIter = 8) {
  let f = null;
  for (let i = 0; i < maxIter; i++) {
    f = await workerFrame();
    if (!f || !(f.botId >= 0)) { await sleep(45); continue; }
    const dxw = f.botX - f.cameraX, dzw = f.botZ - f.cameraZ, hd = Math.max(0.5, Math.hypot(dxw, dzw));
    const yawHead = Math.atan2(-dxw, -dzw) * 180 / Math.PI;
    const pitchHead = Math.atan2((f.botY + height) - f.cameraY, hd) * 180 / Math.PI;
    const ax = normDeg(Number(f.cameraYawDeg || 0) - yawHead);
    const ay = pitchHead - Number(f.cameraPitchDeg || 0);
    if (Math.abs(ax) < 0.012 && Math.abs(ay) < 0.025) return f;
    await rawDelta(Math.round(ax * COUNTS_PER_DEG), Math.round(-ay * COUNTS_PER_DEG));
    await sleep(26);
  }
  return f;
}

try {
  await send("Page.enable");
  // Start from a clean lobby and empty Aim Analysis storage in this disposable profile.
  await ev(`(()=>{try{localStorage.removeItem('es-aim-analysis-v1');localStorage.removeItem('es-sens-finder-active-v1');}catch{} location.reload(); return 1})()`);
  await sleep(2200);
  await waitFor("lobby", () => ev(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !document.querySelector('section.al-wkload')`), 30000, 200);
  await sleep(500);

  // 1. Tools menu exposes Aim Analysis; empty state opens and closes.
  await ev(`document.querySelector('.es-tools-btn').click(); 1`); await sleep(180);
  const toolLabels = await ev(`[...document.querySelectorAll('.es-tools-menu button')].map(b=>b.textContent.trim())`);
  check("Tools menu lists Aim Analysis", toolLabels.includes("Aim Analysis"), toolLabels.slice(0, 8));
  await ev(`(()=>{const b=[...document.querySelectorAll('.es-tools-menu button')].find(x=>x.textContent.trim()==='Aim Analysis'); b?.click(); return !!b})()`);
  await sleep(220);
  const emptyPanel = JSON.parse(await ev(`(()=>{const r=document.querySelector('#es-aim-analysis-root'); const d=r?.querySelector('.es-aa-dialog'); const b=d?.getBoundingClientRect(); return JSON.stringify({visible:!!r&&!r.hidden, empty:!!r?.querySelector('[data-aa-empty]'), box:b?[b.left,b.top,b.right,b.bottom]:null, vw:innerWidth, vh:innerHeight})})()`));
  check("Aim Analysis opens from Tools with an in-viewport dialog and empty state", emptyPanel.visible && emptyPanel.empty && emptyPanel.box && emptyPanel.box[0] >= 0 && emptyPanel.box[1] >= 0 && emptyPanel.box[2] <= emptyPanel.vw + 1 && emptyPanel.box[3] <= emptyPanel.vh + 1, emptyPanel);
  await ev(`window.__aimAnalysis.close(); 1`); await sleep(150);

  // 2. Play a real Finder Flick trial (6 s, Vandal, perfect accuracy) with raw mouse input.
  await ev(`window.__aimFinder.open(); 1`); await sleep(220);
  const started = JSON.parse(await ev(`JSON.stringify(window.__aimFinder.start({dpi:800,currentSens:0.5,goal:'experienced',mode:'hipfire'}))`));
  check("Finder Flick session starts", started.ok === true, started);
  await waitFor("in round", () => ev(`window.__aimFinder.getPhase()==='in-round'`), 20000);
  await waitFor("first bot frame", async () => { const f = await workerFrame(); return f && f.botId >= 0 ? f : null; }, 8000, 50).catch(() => null);
  const baseAt = await ev(`globalThis.__aimLastRoundComplete?.at || 0`);

  // First kill + immediate spare double-tap at the same aim.
  const f1 = await aimAtHeight(0.68);
  report.shots.push({ phase: "aim-first-bot", botId: f1?.botId, botX: f1?.botX, botY: f1?.botY, botZ: f1?.botZ });
  await fire();
  await sleep(55);
  await fire();
  await sleep(150);

  // Next bot: four deliberate misses via exact raw offsets / heights, then the kill.
  let f2 = await waitFor("next bot", async () => { const f = await workerFrame(); return f && f.botId >= 0 && f.botId !== f1?.botId ? f : null; }, 3500, 35).catch(async () => await workerFrame());
  f2 = await aimAtHeight(0.68);
  report.shots.push({ phase: "aim-second-bot", botId: f2?.botId, botX: f2?.botX, botY: f2?.botY, botZ: f2?.botZ });
  const inRound = async () => (await ev(`window.__aimFinder.getPhase()`)) === "in-round";
  // right / left: ~3.85 degrees sideways from the upper body, undone afterwards.
  for (const [name, dx] of [["right", 110], ["left", -110]]) {
    await aimAtHeight(0.68); await rawDelta(dx, 0); await sleep(55);
    await fire(); await sleep(40);
    await rawDelta(-dx, 0); await sleep(40);
    report.shots.push({ phase: "miss-" + name });
    if (!(await inRound())) break;
  }
  // above the head / below the feet (world-space heights in metres above the bot base).
  // Bot Y is the bounding-sphere centre (~0.9 m above the feet), so -1.5 m is below the feet.
  for (const [name, height] of [["above", 0.68 + 1.35], ["below", -1.5]]) {
    if (!(await inRound())) break;
    const fm = await aimAtHeight(height); await sleep(35);
    await fire(); await sleep(45);
    report.shots.push({ phase: "miss-" + name, botId: fm?.botId, y: fm?.cameraPitchDeg });
  }
  // Finish the second bot.
  if (await inRound()) { await aimAtHeight(0.68); await fire(); }

  await waitFor("round complete", async () => (await ev(`globalThis.__aimLastRoundComplete?.at || 0`)) > baseAt, 14000);
  const rc = JSON.parse(await ev(`JSON.stringify(globalThis.__aimLastRoundComplete)`));
  // Stop Finder immediately so it cannot start the next trial or create extra sessions.
  await ev(`window.__aimFinder.abort(); 1`).catch(() => null);
  await sleep(250);
  await ev(`try{window.__aimFinder.close();}catch{} 1`);

  const argsArr = rc.args || []; const livesArg = argsArr[4] || {};
  const analysis = livesArg.shotAnalysis;
  const sum = analysis?.summary;
  report.summary = { analysis: analysis && { meta: analysis.meta, weapon: analysis.weapon, firingRatePerSecond: analysis.firingRatePerSecond, spareWindowMs: analysis.spareWindowMs, error: analysis.error, summary: sum, kills: analysis.kills?.map((k) => ({ id: k.id, actorId: k.actorId, killTick: k.killTick, shots: k.shots, hits: k.hits, firstShotKill: k.firstShotKill, seenTick: k.seenTick, firstSeenTick: k.firstSeenTick, firstSeenSource: k.firstSeenSource, firstSeenSec: k.firstSeenSec, firstShotTick: k.firstShotTick, firstShotSec: k.firstShotSec, firstHitTick: k.firstHitTick, firstHitSec: k.firstHitSec, seenToFirstShotMs: k.seenToFirstShotMs, timeToFirstHitMs: k.timeToFirstHitMs, firstShotToFirstHitMs: k.firstShotToFirstHitMs, firstHitToKillMs: k.firstHitToKillMs, firstSeenErrorDeg: k.firstSeenErrorDeg, preAimHoldMs: k.preAimHoldMs, timeToKillMs: k.timeToKillMs, recoilHeavyShots: k.recoilHeavyShots, trueAimEligible: k.trueAimEligible, trail: k.trail?.length, trailStartMs: k.trailStartMs, approach: k.approach })), targets: analysis.targets, shots: analysis.shots } };
  check("round-complete carries shotAnalysis next to lives", !!analysis && Array.isArray(livesArg.lives), { hasAnalysis: !!analysis, hasLives: Array.isArray(livesArg.lives) });
  check("worker analysis recorded the real Flick drill without errors", analysis?.meta?.name === "Sensitivity Finder — Flick" && analysis?.weapon === "vandal" && analysis?.firingRatePerSecond === 9.75 && Math.abs((analysis?.spareWindowMs || 0) - 462) <= 2 && !analysis?.error, { name: analysis?.meta?.name, weapon: analysis?.weapon, rate: analysis?.firingRatePerSecond, spareWindowMs: analysis?.spareWindowMs, error: analysis?.error });

  const ss = sum?.shots || {};
  const hits = (analysis?.shots || []).filter((s) => s.kind === "hit");
  const misses = (analysis?.shots || []).filter((s) => s.kind === "miss");
  const spares = (analysis?.shots || []).filter((s) => s.kind === "spare");
  const spareAfter = spares.filter((s) => s.spareReason === "after-kill");
  check("shots split into hits, real misses and spare after-kill shots", hits.length >= 2 && misses.length >= 4 && spareAfter.length >= 1 && ss.hits === hits.length && ss.misses === misses.length && ss.spares === spares.length && ss.spareAfterKill === spareAfter.length, { hits: hits.length, misses: misses.length, spares: spares.length, spareAfterKill: spareAfter.length, summary: ss });
  check("spare shot is excluded from hit rate", ss.effectiveShots === ss.total - ss.spares && Math.abs(ss.accuracyPct - Math.round((ss.hits / ss.effectiveShots) * 10000) / 100) < 0.01 && Math.abs(ss.rawAccuracyPct - Math.round((ss.hits / ss.total) * 10000) / 100) < 0.01 && ss.accuracyPct > ss.rawAccuracyPct, { effective: ss.effectiveShots, accuracyPct: ss.accuracyPct, rawAccuracyPct: ss.rawAccuracyPct });
  const spare = spareAfter[0];
  check("spare after-kill records target, reason and delay", !!spare && spare.spare === true && spare.targetId != null && spare.afterKillMs >= 100 && spare.afterKillMs <= analysis.spareWindowMs, spare && { targetId: spare.targetId, afterKillMs: spare.afterKillMs, window: analysis.spareWindowMs });

  const dirs = sum?.directions?.counts || {};
  const axes = sum?.directions?.axes || {};
  const validMissFields = misses.every((s) => s.targetId != null && typeof s.direction === "string" && s.direction !== "hit" && Number.isFinite(s.h) && Number.isFinite(s.v) && Number.isFinite(s.total) && Number.isFinite(s.gapDeg) && Number.isFinite(s.aimH) && Number.isFinite(s.aimV) && Number.isFinite(s.aimTotal) && Number.isFinite(s.recoilSpreadDeg) && Number.isFinite(s.aimCenterH) && Number.isFinite(s.aimCenterV) && Number.isFinite(s.aimCenterTotal) && Number.isFinite(s.shotCenterTotal));
  check("every real miss has target, direction, signed h/v, angles, gap and aim vector", validMissFields && misses.length >= 4, misses.map((s) => ({ dir: s.direction, h: s.h, v: s.v, total: s.total, gap: s.gapDeg, aim: [s.aimH, s.aimV], part: s.part })));
  const signOk = misses.every((s) => {
    if (s.direction === "right") return s.h > 0 && Math.abs(s.h) >= Math.abs(s.v);
    if (s.direction === "left") return s.h < 0 && Math.abs(s.h) >= Math.abs(s.v);
    if (s.direction === "above") return s.v > 0 && Math.abs(s.v) >= Math.abs(s.h);
    if (s.direction === "below") return s.v < 0 && Math.abs(s.v) >= Math.abs(s.h);
    if (s.direction === "above-right") return s.h > 0 && s.v > 0;
    if (s.direction === "above-left") return s.h < 0 && s.v > 0;
    if (s.direction === "below-right") return s.h > 0 && s.v < 0;
    if (s.direction === "below-left") return s.h < 0 && s.v < 0;
    return false;
  });
  check("miss direction agrees with the signs of its horizontal/vertical angles", signOk, misses.map((s) => [s.direction, s.h, s.v]));
  check("directional summary has right, left, above and below misses", axes.right >= 1 && axes.left >= 1 && axes.above >= 1 && axes.below >= 1 && sum.directions.count === misses.length && Object.values(dirs).reduce((a, b) => a + b, 0) === misses.length, { counts: dirs, axes });
  check("crosshair aim directions and bullet directions are both reported", sum.aimDirections?.count === misses.length && misses.every((s) => typeof s.aimDirection === "string"), { aimAxes: sum.aimDirections?.axes, bias: sum.bias });
  const cleanMisses = misses.filter((s) => s.trueAim === true);
  check("true-aim directions exclude moving targets, spray/recoil and blinded shots", cleanMisses.length === misses.length && sum.trueAimDirections?.count === cleanMisses.length && misses.every((s) => s.recoilHeavy === false && s.targetMoving === false && Number.isFinite(s.targetSeenTick) && Number.isFinite(s.sinceSeenMs)), { trueAimCount: sum.trueAimDirections?.count, cleanMisses: cleanMisses.length, trueAimShots: ss.trueAimShots, trueAimMisses: ss.trueAimMisses, bias: sum.bias?.trueAim });
  const precision = sum.trueAimPrecision || {};
  check("true-aim centre precision is recorded for hits and misses", precision.shots === ss.trueAimShots && precision.hits === ss.trueAimHits && precision.misses === ss.trueAimMisses && Number.isFinite(precision.meanTotalDeg) && Number.isFinite(precision.meanH) && Number.isFinite(precision.meanV) && Number.isFinite(precision.firstShotMeanTotalDeg) && hits.every((s) => Number.isFinite(s.aimCenterH) && Number.isFinite(s.aimCenterV) && Number.isFinite(s.aimCenterTotal) && Number.isFinite(s.shotCenterH) && Number.isFinite(s.shotCenterV) && Number.isFinite(s.shotCenterTotal)), { precision, hits: hits.map((s) => ({ center: [s.aimCenterH, s.aimCenterV, s.aimCenterTotal], shot: [s.shotCenterH, s.shotCenterV, s.shotCenterTotal] })) });

  const kills = analysis?.kills || [];
  const k0 = kills[0], k1 = kills[1];
  const pathsOk = kills.length >= 2 && kills.every((k) => k.actorId != null && k.approach?.valid === true && Array.isArray(k.trail) && k.trail.length >= 2 && k.trail.length <= 40 && k.trail[k.trail.length - 1][0] === 0 && k.trail[0][0] <= 0 && k.approach.pathDeg > 0 && k.approach.straightnessPct >= 0 && k.approach.straightnessPct <= 100 && Number.isFinite(k.approach.corrections) && Number.isFinite(k.approach.overshootDeg) && k.approach.peakSpeedDegPerSec > 0 && Number.isFinite(k.approach.finalErrorDeg) && Number.isFinite(k.approach.settleMs));
  check("every kill has a persisted aim path and readjustment/timing metrics", pathsOk, kills.map((k) => ({ id: k.id, actorId: k.actorId, shots: k.shots, trail: k.trail?.length, approach: k.approach && { pathDeg: k.approach.pathDeg, straightnessPct: k.approach.straightnessPct, corrections: k.approach.corrections, overshootDeg: k.approach.overshootDeg, settleMs: k.approach.settleMs, peakSpeed: k.approach.peakSpeedDegPerSec, stop: k.approach.stop } })));
  check("first kill is a first-shot kill; second kill includes the four missed shots", k0?.firstShotKill === true && k0?.shots === 1 && k1?.shots === 5 && k1?.misses === 4 && k1?.firstShotKill === false, { first: k0 && { shots: k0.shots, hits: k0.hits, misses: k0.misses, firstShotKill: k0.firstShotKill }, second: k1 && { shots: k1.shots, hits: k1.hits, misses: k1.misses, firstShotKill: k1.firstShotKill } });
  check("kill summary aggregates paths, corrections and stop types", sum.kills?.count === kills.length && sum.kills?.withPath === kills.length && sum.kills?.totalCorrections >= 0 && sum.kills?.avgPathDeg > 0 && sum.kills?.avgPeakSpeedDegPerSec > 0, sum.kills);
  const timingOk = kills.length >= 2 && kills.every((k) => Number.isFinite(k.firstSeenTick) && Number.isFinite(k.firstHitTick) && Number.isFinite(k.firstHitSec) && Number.isFinite(k.firstSeenSec) && Number.isFinite(k.timeToFirstHitMs) && k.timeToFirstHitMs >= 0 && Number.isFinite(k.firstHitToKillMs) && k.firstHitToKillMs >= 0 && Number.isFinite(k.firstShotToFirstHitMs) && Number.isFinite(k.firstSeenErrorDeg) && k.firstSeenErrorDeg >= 0 && Number.isFinite(k.preAimHoldMs) && k.preAimHoldMs >= 0 && k.firstHitTick >= k.firstSeenTick && k.firstHitTick >= k.firstShotTick && k.killTick >= k.firstHitTick) && sum.kills?.avgTimeToFirstHitMs != null && sum.kills?.avgFirstHitToKillMs != null && sum.kills?.avgFirstSeenErrorDeg != null && (sum.kills.preAimHoldKills > 0 ? Number.isFinite(sum.kills?.avgPreAimHoldMs) && sum.kills.avgPreAimHoldMs > 0 : sum.kills?.avgPreAimHoldMs === null) && sum.kills?.trueAim?.count === kills.length;
  const targetTimingOk = Array.isArray(analysis.targets) && analysis.targets.length >= 2 && analysis.targets.every((t) => Number.isFinite(t.firstSeenTick)) && analysis.targets.filter((t) => Number.isFinite(t.firstHitTick)).length >= 2 && analysis.targets.filter((t) => Number.isFinite(t.firstHitTick)).every((t) => Number.isFinite(t.timeToFirstHitMs) && t.timeToFirstHitMs >= 0 && Number.isFinite(t.firstHitSec) && Number.isFinite(t.firstSeenSec));
  check("every kill records first seen, first hit, hold and first-hit-to-kill timing", timingOk && targetTimingOk, { kills: kills.map((k) => ({ id: k.id, seen: k.firstSeenSec, firstSeenErrorDeg: k.firstSeenErrorDeg, preAimHoldMs: k.preAimHoldMs, firstHit: k.firstHitSec, seenToHitMs: k.timeToFirstHitMs, hitToKillMs: k.firstHitToKillMs, eligible: k.trueAimEligible })), targets: analysis.targets?.map((t) => ({ actorId: t.actorId, seen: t.firstSeenTick, firstHit: t.firstHitTick, kill: t.killTick, seenToHitMs: t.timeToFirstHitMs })), summary: { avgTimeToFirstHitMs: sum.kills?.avgTimeToFirstHitMs, avgFirstHitToKillMs: sum.kills?.avgFirstHitToKillMs, avgFirstSeenErrorDeg: sum.kills?.avgFirstSeenErrorDeg, preAimHoldKills: sum.kills?.preAimHoldKills, avgPreAimHoldMs: sum.kills?.avgPreAimHoldMs, trueAimKills: sum.kills?.trueAim?.count } });
  const eng = sum?.engagements || {};
  const targetSeen = (analysis.targets || []).filter((t) => Number.isFinite(t.firstSeenTick));
  const engOk = targetSeen.length >= 3 && eng.seen === targetSeen.length && eng.hit === targetSeen.filter((t) => Number.isFinite(t.firstHitTick)).length && eng.killed === targetSeen.filter((t) => Number.isFinite(t.killTick)).length && eng.unhit === eng.seen - eng.hit && eng.unkilled === eng.seen - eng.killed && eng.unhit >= 1 && Number.isFinite(eng.avgFirstSeenErrorDeg) && eng.firstSeenErrorSamples === eng.seen && targetSeen.every((t) => t.firstSeenErrorDeg === null || Number.isFinite(t.firstSeenErrorDeg));
  check("engagement summary counts every seen enemy life (hit/killed/never hit) and first-seen error", engOk, { engagements: eng, targets: targetSeen.map((t) => ({ actorId: t.actorId, firstSeenErrorDeg: t.firstSeenErrorDeg, hit: Number.isFinite(t.firstHitTick), killed: Number.isFinite(t.killTick) })) });

  // 3. Persistence + reload.
  const stored = JSON.parse(await ev(`localStorage.getItem('es-aim-analysis-v1') || '{}'`));
  const session = stored.sessions?.find((s) => s.at === rc.at) || stored.sessions?.[0];
  report.sessionId = session?.id;
  check("round session is persisted in localStorage (es-aim-analysis-v1)", !!session && session.name === "Sensitivity Finder — Flick" && session.summary?.shots?.hits === ss.hits && session.summary?.shots?.spares === ss.spares && session.analysis?.shots?.length === analysis.shots.length && session.analysis?.kills?.length === kills.length && session.summary?.accuracyPct === ss.accuracyPct, session && { id: session.id, at: session.at, name: session.name, shots: session.analysis?.shots?.length, kills: session.analysis?.kills?.length, acc: session.summary?.shots?.accuracyPct });

  // 4. UI: Tools > Aim Analysis with the saved session.
  await waitFor("lobby after abort", () => ev(`!!document.querySelector('.es-tools-btn') && !document.body.classList.contains('al-training-active')`), 15000, 200).catch(() => null);
  await ev(`document.querySelector('.es-tools-btn').click(); 1`); await sleep(180);
  await ev(`(()=>{const b=[...document.querySelectorAll('.es-tools-menu button')].find(x=>x.textContent.trim()==='Aim Analysis'); b?.click(); return !!b})()`);
  await waitFor("analysis panel", () => ev(`(()=>{const r=document.querySelector('#es-aim-analysis-root'); return !!r && !r.hidden})()`), 5000);
  await sleep(250);
  if (session?.id) { await ev(`(()=>{const b=document.querySelector('[data-aa-select="${session.id}"]'); if(b) b.click(); return !!b})()`); await sleep(200); }
  const ui = JSON.parse(await ev(`(()=>{
    const root=document.querySelector('#es-aim-analysis-root'), d=root.querySelector('.es-aa-dialog'), b=d.getBoundingClientRect();
    const cells=[...root.querySelectorAll('[data-aa-grid] [data-aa-dir]')].map(e=>({dir:e.dataset.aaDir,count:Number(e.dataset.aaCount)}));
    const kills=[...root.querySelectorAll('[data-aa-kill]')];
    const svg=root.querySelector('[data-aa-kill] [data-aa-svg="aim-path"]');
    return JSON.stringify({visible:!root.hidden, box:[b.left,b.top,b.right,b.bottom], vw:innerWidth, vh:innerHeight, scrollW:d.scrollWidth, clientW:d.clientWidth,
      sessions:root.querySelectorAll('[data-aa-select]').length, title:root.querySelector('[data-aa-session-title]')?.textContent,
      cells, killCount:kills.length, svgCount:root.querySelectorAll('[data-aa-kill] [data-aa-svg="aim-path"]').length, svgPolyline:svg?.querySelector('polyline')?.getAttribute('points')?.split(' ').length || 0,
      killLabels:[...new Set([...root.querySelectorAll('[data-aa-kill] .es-aa-kill-metrics span')].map(e=>e.textContent))], killText:kills[0]?.innerText?.slice(0,600),
      rows:root.querySelectorAll('[data-aa-shot]').length, engagementsText:root.querySelector('[data-aa-engagements]')?.textContent || "", statAcc:root.querySelector('[data-aa-stat="accuracy"] b')?.textContent, statSpare:root.querySelector('[data-aa-stat="spares"] b')?.textContent,
      statFirstHit:root.querySelector('[data-aa-stat="firstHit"] b')?.textContent, statFirstHitToKill:root.querySelector('[data-aa-stat="firstHitToKill"] b')?.textContent, statTrueAim:root.querySelector('[data-aa-stat="trueAim"] b')?.textContent,
      text:root.querySelector('.es-aa-main')?.innerText?.slice(0,400)});
  })()`));
  report.ui = ui;
  check("Aim Analysis panel shows the saved session in-viewport without horizontal overflow", ui.visible && ui.box[0] >= 0 && ui.box[1] >= 0 && ui.box[2] <= ui.vw + 1 && ui.box[3] <= ui.vh + 1 && ui.scrollW <= ui.clientW + 1 && /Sensitivity Finder/.test(ui.title || ""), { box: ui.box, viewport: [ui.vw, ui.vh], scrollW: ui.scrollW, clientW: ui.clientW, title: ui.title });
  const cellMatch = ui.cells.length === 9 && ui.cells.every((c) => dirs[c.dir] === c.count);
  check("9-cell miss grid matches the worker summary counts", cellMatch, ui.cells);
  check("panel shows spare-excluded hit rate and spare count", ui.statAcc && ui.statSpare === String(ss.spares) && Math.abs(parseFloat(ui.statAcc) - ss.accuracyPct) < 0.11, { statAcc: ui.statAcc, statSpare: ui.statSpare });
  check("panel shows first-hit timing, engagement coverage and true-aim tiles", ui.statFirstHit && ui.statFirstHit !== "–" && ui.statFirstHitToKill && ui.statFirstHitToKill !== "–" && ui.statTrueAim && Math.abs(parseFloat(ui.statTrueAim) - ss.trueAimAccuracyPct) < 0.11 && new RegExp(`Targets seen: ${eng.seen}`).test(ui.engagementsText) && new RegExp(`never hit ${eng.unhit}`).test(ui.engagementsText) && /first sight/.test(ui.engagementsText), { statFirstHit: ui.statFirstHit, statFirstHitToKill: ui.statFirstHitToKill, statTrueAim: ui.statTrueAim, engagementsText: ui.engagementsText });
  const killLabelsOk = Array.isArray(ui.killLabels) && ui.killLabels.includes("First-seen error") && ui.killLabels.includes("Pre-aim hold") && /first-seen error/i.test(ui.killText || "") && /pre-aim hold/i.test(ui.killText || "");
  check("panel renders every kill with an aim-path SVG and first-seen/hold metrics", ui.killCount === kills.length && ui.svgCount === kills.length && ui.svgPolyline >= 2 && killLabelsOk, { killCount: ui.killCount, svgCount: ui.svgCount, svgPolyline: ui.svgPolyline, killLabels: ui.killLabels });
  await shot("aim-analysis-panel");

  // Crosshair aim toggle updates the grid.
  await ev(`document.querySelector('[data-aa-dirmode="aim"]').click(); 1`); await sleep(150);
  const aimCells = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('[data-aa-grid] [data-aa-dir]')].map(e=>({dir:e.dataset.aaDir,count:Number(e.dataset.aaCount)})))`));
  check("crosshair-aim toggle switches the direction grid to aimDirections", aimCells.length === 9 && aimCells.every((c) => (sum.aimDirections.counts[c.dir] || 0) === c.count), aimCells);
  await ev(`document.querySelector('[data-aa-dirmode="trueAim"]').click(); 1`); await sleep(150);
  const trueAimCells = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('[data-aa-grid] [data-aa-dir]')].map(e=>({dir:e.dataset.aaDir,count:Number(e.dataset.aaCount)})))`));
  check("true-aim toggle switches the direction grid to trueAimDirections", trueAimCells.length === 9 && trueAimCells.every((c) => (sum.trueAimDirections.counts[c.dir] || 0) === c.count), trueAimCells);
  await ev(`document.querySelector('[data-aa-dirmode="bullet"]').click(); 1`); await sleep(120);

  // Shot filters.
  const filterCounts = {};
  for (const [filter, expected] of [["misses", misses.length], ["hits", hits.length], ["spares", spares.length], ["all", analysis.shots.length]]) {
    await ev(`document.querySelector('[data-aa-shotfilter="${filter}"]').click(); 1`); await sleep(120);
    filterCounts[filter] = JSON.parse(await ev(`JSON.stringify({rows:document.querySelectorAll('[data-aa-shot]').length, kinds:[...new Set([...document.querySelectorAll('[data-aa-shot]')].map(e=>e.dataset.kind))]})`));
    const expectedKind = { misses: "miss", hits: "hit", spares: "spare" }[filter];
    check(`shot log filter "${filter}" shows ${expected} rows`, filterCounts[filter].rows === expected && (!expectedKind || (filterCounts[filter].kinds.length === 1 && filterCounts[filter].kinds[0] === expectedKind)), filterCounts[filter]);
  }
  report.ui.filters = filterCounts;

  // Export JSON via IPC.
  await ev(`document.querySelector('[data-aa-export], [data-aa-act="export"]')?.click(); 1`);
  await waitFor("export result", () => ev(`window.__aimAnalysis.lastExport()?.ok === true`), 5000, 100).catch(() => null);
  const exported = JSON.parse(await ev(`JSON.stringify({last:window.__aimAnalysis.lastExport(), status:document.querySelector('[data-aa-status]')?.textContent})`));
  report.export = exported.last || null;
  let exportedSession = null;
  if (exported.last?.path && fs.existsSync(exported.last.path)) {
    try { const doc = JSON.parse(fs.readFileSync(exported.last.path, "utf8")); exportedSession = doc.session || doc.sessions?.find((s) => s.id === (session?.id || doc.sessions?.[0]?.id)); } catch {}
  }
  check("Export JSON writes a readable session file through the desktop bridge", !!exported.last?.ok && !!exportedSession && exportedSession.id === session?.id && exportedSession.summary?.shots?.misses === ss.misses && exportedSession.analysis?.kills?.length === kills.length, { path: exported.last?.path, status: exported.status, id: exportedSession?.id });

  // Close panel; add a temporary results overlay to exercise the result-card wiring, then reload.
  await ev(`window.__aimAnalysis.close(); 1`); await sleep(120);
  await ev(`(()=>{const d=document.createElement('div'); d.className='al-result-overlay es-aa-test-overlay'; d.style.cssText='position:fixed;inset:0;z-index:1;pointer-events:none'; document.body.appendChild(d); return 1})()`);
  await waitFor("result card", () => ev(`(()=>{const c=document.querySelector('.es-aa-result-card'); return !!c && !c.hidden && c.dataset.sessionId === ${JSON.stringify(session?.id || "")}})()`), 3000, 120).catch(() => null);
  const card = JSON.parse(await ev(`(()=>{const c=document.querySelector('.es-aa-result-card'); return JSON.stringify({shown:!!c && !c.hidden, text:c?.innerText?.slice(0,240), hasOpen:!!c?.querySelector('[data-aa-open]')})})()`));
  report.ui.resultCard = card;
  check("results-screen Aim Analysis card appears with the saved round and Open button", card.shown && card.hasOpen && /Aim Analysis/i.test(card.text || ""), card);
  await shot("aim-analysis-result-card");
  await ev(`document.querySelector('.es-aa-test-overlay')?.remove(); document.querySelector('.es-aa-result-card [data-aa-open]')?.click(); 1`); await sleep(180);
  const cardOpened = await ev(`window.__aimAnalysis.isOpen()`);
  await ev(`window.__aimAnalysis.close(); 1`); await sleep(100);
  check("results card Open button opens Aim Analysis", cardOpened === true, cardOpened);

  // Reload: session survives localStorage; panel works after reload.
  await ev(`location.reload(); 1`); await sleep(2400);
  await waitFor("lobby after reload", () => ev(`!!document.querySelector('.es-tools-btn') && !!window.__aimAnalysis && !document.querySelector('section.al-wkload')`), 30000, 200);
  await sleep(500);
  const persisted = JSON.parse(await ev(`(()=>{const a=window.__aimAnalysis; const s=a.getSession(${JSON.stringify(session?.id || "")}); return JSON.stringify({count:a.getSessions().length, found:!!s, id:s?.id, misses:s?.summary?.shots?.misses, kills:s?.summary?.kills?.count, saved:a.getSaveState()})})()`));
  report.ui.persisted = persisted;
  check("saved Aim Analysis sessions survive a page reload", persisted.found && persisted.count >= 1 && persisted.misses === ss.misses && persisted.kills === kills.length, persisted);
  await ev(`window.__aimAnalysis.open(${JSON.stringify(session?.id || "")}); 1`); await sleep(220);
  const afterReload = JSON.parse(await ev(`(()=>{const r=document.querySelector('#es-aim-analysis-root'); return JSON.stringify({open:!!r&&!r.hidden, kills:document.querySelectorAll('[data-aa-kill]').length, rows:document.querySelectorAll('[data-aa-shot]').length})})()`));
  await ev(`window.__aimAnalysis.close(); 1`);
  check("Aim Analysis panel renders persisted kills/shots after reload", afterReload.open && afterReload.kills === kills.length && afterReload.rows === analysis.shots.length, afterReload);

  // Responsive check at 1366x768 (dialog still inside viewport, no horizontal overflow).
  await send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false }); await sleep(250);
  await ev(`window.__aimAnalysis.open(${JSON.stringify(session?.id || "")}); 1`); await sleep(220);
  const small = JSON.parse(await ev(`(()=>{const d=document.querySelector('.es-aa-dialog'), b=d.getBoundingClientRect(); return JSON.stringify({w:innerWidth,h:innerHeight,box:[b.left,b.top,b.right,b.bottom],sw:d.scrollWidth,cw:d.clientWidth})})()`));
  await shot("aim-analysis-panel-1366x768");
  await ev(`window.__aimAnalysis.close(); 1`);
  await send("Emulation.clearDeviceMetricsOverride"); await sleep(200);
  check("Aim Analysis panel fits 1366x768 without horizontal overflow", small.box[0] >= 0 && small.box[1] >= 0 && small.box[2] <= small.w + 1 && small.box[3] <= small.h + 1 && small.sw <= small.cw + 1, small);

  report.ok = report.checks.every((c) => c.ok);
  report.passed = report.checks.filter((c) => c.ok).length;
  report.total = report.checks.length;
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.log(`SUMMARY ${report.passed}/${report.total} passed -> ${OUT}`);
  process.exit(report.ok ? 0 : 1);
} catch (error) {
  report.ok = false;
  report.error = String(error?.stack || error);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(report, null, 2));
  console.error("AIM ANALYSIS E2E ERROR:", error?.stack || error);
  process.exit(2);
}
