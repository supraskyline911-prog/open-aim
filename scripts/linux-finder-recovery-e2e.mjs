#!/usr/bin/env node
// Real-engine recovery E2E for the Sensitivity Finder on the Linux/CachyOS AppImage.
//
// A closed-loop virtual player with a hidden preferred sensitivity (and hidden ADS/scope
// multipliers) plays full Finder sessions in the real application. Every round is a real arena
// round (bots, weapons, hit registration, raw-mouse input path) started by the Finder UI and
// scored by the Finder's scoreTrial pipeline. The virtual player reads only the capture-frame
// telemetry (`__aimPerformanceMeter.latest.worker` after flush) and moves the crosshair only with
// `rawMouse.testDelta`; its hand plans counts with the hidden optimum, with mismatch-dependent
// reaction/move/settle time, motor noise, overshoot, learning and occasional outlier trials.
//
// Usage:
//   node scripts/linux-finder-recovery-e2e.mjs --port 9228 --tag opt-040 --opt 0.4 --dpi 800 \
//     --goal experienced --current 0.5 --seed 22 --out benchmarks/finder/recovery-opt-040.json
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9228);
const MODE = args.mode === "adsScope" ? "adsScope" : "hipfire";
const GOAL = args.goal === "novice" ? "novice" : "experienced";
const OPT = Number(args.opt || 0.4);
const DPI = Number(args.dpi || 800);
const CURRENT = Number(args.current || 0.5);
const SEED = Number(args.seed || 1);
const PREF_ADS = Number(args["pref-ads"] || 1);
const PREF_SCOPE = Number(args["pref-scope"] || 1);
const NOISE_SCALE = Number(args["noise-scale"] || 1);
const OUTLIER_CHANCE = Number(args.outlier ?? 0.07);
const LEARN_GAIN = Number(args.learn ?? 0.10);
const TOL_PCT = Number(args["tol-pct"] ?? 15);
const TAG = String(args.tag || `opt-${OPT}`);
const OUT = String(args.out || path.resolve("benchmarks", "finder", `recovery-${TAG}.json`));
const SHOTS = args.shots ? String(args.shots) : "";
const QUIET = args.quiet === true || args.quiet === "true";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (s) => JSON.stringify(s);
const log = (...a) => { if (!QUIET) console.log(`[${TAG}]`, ...a); };
const { createRequire } = await import("node:module");
const require = createRequire(import.meta.url);
const core = require(path.join(path.dirname(new URL(import.meta.url).pathname), "..", "app", "sensitivity-finder-core.js"));

const TASK_DEFAULTS = {
  flick: { zoom: false, duration: 6, tolX: 0.22, tolY: 0.38, headH: 0.68, extraReact: 0, extraMove: 0, extraSettle: 0, clickCd: 260 },
  micro: { zoom: false, duration: 6, tolX: 0.15, tolY: 0.28, headH: 0.68, extraReact: 40, extraMove: 15, extraSettle: 20, clickCd: 260 },
  switching: { zoom: false, duration: 6, tolX: 0.22, tolY: 0.38, headH: 0.68, extraReact: 10, extraMove: 0, extraSettle: 0, clickCd: 260 },
  tracking: { zoom: false, duration: 7, headH: 0.25, trackGain: 1.0, baseTrackNoiseDeg: 0.085, leadMs: 0 },
  ads: { zoom: true, zoomKind: "ads", zoomMul: 1.5, duration: 6, tolX: 0.22, tolY: 0.38, headH: 0, extraReact: 30, extraMove: 10, extraSettle: 10, clickCd: 380 },
  scope: { zoom: true, zoomKind: "scope", zoomMul: 2.5, duration: 8, tolX: 0.14, tolY: 0.24, headH: 0, extraReact: 210, extraMove: 25, extraSettle: 30, clickCd: 620 },
};
function vpCfgFor(trial, seq) {
  const td = TASK_DEFAULTS[trial.taskId];
  const hiddenMult = td.zoomKind === "ads" ? PREF_ADS : td.zoomKind === "scope" ? PREF_SCOPE : 1;
  return {
    taskId: trial.taskId, seq, seed: SEED, opt: OPT, prefAds: PREF_ADS, prefScope: PREF_SCOPE,
    candidateSens: trial.sens, candidateMult: trial.zoom ? Number(trial.multiplier ?? 1) : 1,
    zoom: td.zoom, zoomKind: td.zoomKind || null, zoomMul: td.zoomMul || 1, durationSec: td.duration, hiddenMult,
    tolX: td.tolX, tolY: td.tolY, headH: td.headH,
    baseReaction: 255 + (td.extraReact || 0), baseMove: 130 + (td.extraMove || 0), baseSettle: 80 + (td.extraSettle || 0),
    baseNoiseDeg: 0.11 * NOISE_SCALE, baseOvershoot: 0.055 * NOISE_SCALE, maxAttempts: 5,
    outlierChance: OUTLIER_CHANCE * (td.zoom ? 0.5 : 1), learnGain: LEARN_GAIN, clickCd: td.clickCd,
    trackGain: td.trackGain ?? 1.0, baseTrackNoiseDeg: (td.baseTrackNoiseDeg ?? 0.085) * NOISE_SCALE, leadMs: td.leadMs ?? 0,
    zoomStartDelay: td.zoom ? 560 : 0,
  };
}

const report = {
  when: new Date().toISOString(), tag: TAG, mode: MODE, goal: GOAL,
  hidden: { opt: OPT, dpi: DPI, current: CURRENT, prefAds: PREF_ADS, prefScope: PREF_SCOPE, seed: SEED, noiseScale: NOISE_SCALE, outlierChance: OUTLIER_CHANCE, learnGain: LEARN_GAIN },
  tolerancePct: TOL_PCT, checks: [], trials: [], actions: {}, result: null, measurements: null,
};
const check = (name, ok, detail) => {
  report.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${TAG}] ${name}${detail === undefined ? "" : ": " + (typeof detail === "string" ? detail : JSON.stringify(detail))}`);
  return !!ok;
};

// ---------- CDP ----------
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
const page = targets.find((t) => t.type === "page" && /localhost:\d+/.test(t.url));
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
const waitFor = async (label, fn, timeoutMs = 30000, every = 150) => {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeoutMs) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(every); }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
};
const shot = async (name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const r = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS, `${TAG}-${name}.png`), Buffer.from(r.result.data, "base64"));
};
const clickSel = (selector) => evaljs(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; el.click(); return true})()`);
const setNativeValue = (selector, value) => evaljs(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el, ${enc(String(value))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true})()`);
const state = () => evaljs(`(()=>{const f=window.__aimFinder; return {screen:f.getScreen(), phase:f.getPhase(), trial:f.currentTrial(), debug:f.debug(), trialCount:f.engineState()?.trials?.length||0, active:f.hasActiveSession()}})()`);

// capture frames for the live-application yaw check (real engine cameraYawDeg)
let sessionDir = null, schemaCols = null, schemaDir = null;
const refreshSession = async () => { sessionDir = await evaljs(`window.__aimPerformanceMeter?.session?.directory ?? null`); return sessionDir; };
const flush = async (wait = 100) => { await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`); await sleep(wait); };
function lastRunningRow() {
  if (!sessionDir) return null;
  if (schemaDir !== sessionDir || !schemaCols) { schemaCols = JSON.parse(fs.readFileSync(path.join(sessionDir, "worker-schema.json"), "utf8")).columns; schemaDir = sessionDir; }
  const raw = fs.readFileSync(path.join(sessionDir, "worker-frames.f64")); const n = schemaCols.length; if (!n || raw.length < n * 8) return null;
  for (let off = Math.floor(raw.length / (n * 8) - 1) * n * 8; off >= 0; off -= n * 8) { const row = {}; for (let c = 0; c < n; c++) row[schemaCols[c]] = raw.readDoubleLE(off + c * 8); if (row.running === 1) return row; }
  return null;
}
const frameNow = async () => { try { await flush(); } catch {} return lastRunningRow(); };

// ---------- browser-side virtual player ----------
async function vpPage(cfg) {
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
  function rngFrom(seed) { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function gauss(r) { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  const normDeg = (d) => ((d + 540) % 360) - 180;
  const now0 = () => performance.now();
  const m = window.__aimPerformanceMeter;
  if (!m) return { error: "no performance meter" };
  await m.flush();
  const cols = Array.from(m.latest.worker?.columns || []);
  if (!cols.length) return { error: "no capture columns" };
  const idx = Object.fromEntries(cols.map((c, i) => [c, i])); const N = cols.length;
  const readFrame = () => {
    const fr = m.latest.worker?.frames; if (!fr || fr.length < N) return null;
    const off = fr.length - N; const f = {};
    for (let c = 0; c < N; c++) f[cols[c]] = fr[off + c];
    return f;
  };
  const HFOV = (103 / (cfg.zoom ? cfg.zoomMul : 1)) * Math.PI / 180;
  const tanH = Math.tan(HFOV / 2), aspect = 2560 / 1440, tanV = tanH / aspect;
  const headAim = (f, headH) => {
    const dx = f.botX - f.cameraX, dz = f.botZ - f.cameraZ, hd = Math.max(0.5, Math.hypot(dx, dz));
    const yawHead = Math.atan2(-dx, -dz) * 180 / Math.PI;
    const pitchHead = Math.atan2((f.botY + headH) - f.cameraY, hd) * 180 / Math.PI;
    return { ax: normDeg(Number(f.cameraYawDeg || 0) - yawHead), ay: pitchHead - Number(f.cameraPitchDeg || 0) };
  };
  const hiddenEff = cfg.opt * cfg.hiddenMult / (cfg.zoom ? cfg.zoomMul : 1);
  const actualEff = cfg.candidateSens * (cfg.zoom ? cfg.candidateMult : 1) / (cfg.zoom ? cfg.zoomMul : 1);
  const ratio = actualEff / hiddenEff; const absLog = Math.abs(Math.log(ratio));
  let gameAds = 1, gameScoped = 1;
  try { const d = JSON.parse(localStorage.getItem("al-display-settings-v1") || "{}"); gameAds = Number(d.adsSensitivity) || 1; gameScoped = Number(d.scopedSensitivity) || 1; } catch {}
  const hiddenYaw = 0.07 * hiddenEff;
  const rng = rngFrom((cfg.seed * 977 + cfg.seq * 131 + 17) >>> 0);
  const outlier = rng() < cfg.outlierChance;
  const learn = 1 - cfg.learnGain * (1 - Math.exp(-cfg.seq / 7));
  const timeMul = learn * (outlier ? 1.9 : 1);
  const noiseMul = (2 - learn) * (outlier ? 2.1 : 1);
  // Zoomed aim magnifies hand error, so wrong ADS/scope multipliers hurt strongly: a 25% zoom-sens
  // mismatch roughly triples correction/settle time and motor noise, and multiplies overshoot ~5x.
  const ZOOM_FAIL = 12.0;
  const failLog = absLog * (cfg.zoom ? ZOOM_FAIL : 1);
  const reactionMs = cfg.baseReaction * timeMul * (1 + 0.55 * failLog) * (0.9 + 0.2 * rng());
  const moveMs = cfg.baseMove * timeMul * (1 + 0.4 * failLog) * (0.85 + 0.3 * rng());
  const settleMs = cfg.baseSettle * (1 + 0.85 * failLog) * (outlier ? 1.7 : 1) * (0.85 + 0.3 * rng());
  const noiseDeg = cfg.baseNoiseDeg * noiseMul * (1 + 0.85 * failLog);
  const overshootSigma = cfg.baseOvershoot * (0.65 + 1.15 * failLog) * noiseMul;
  const getAim = (f) => {
    if (cfg.zoom) {
      const bx = f.botScreenX;
      const dist = Math.max(1.5, Math.hypot(f.botX - f.cameraX, f.botZ - f.cameraZ));
      const by = f.botScreenY + (cfg.headH / dist) / tanV;
      return { ax: Math.atan(bx * tanH) * 180 / Math.PI, ay: Math.atan(by * tanV) * 180 / Math.PI };
    }
    return headAim(f, cfg.headH);
  };
  const raw = window.__aimDesktop?.rawMouse;
  const canvas = document.querySelector(".al-stage-canvas");
  let moves = 0, clicks = 0, framesSeen = 0, targetsSeen = 0, targetsEngaged = 0;
  const sendDelta = (dx, dy) => { if (!dx && !dy) return; raw.testDelta(dx, dy, performance.timeOrigin + performance.now()); moves++; };
  const fireDown = () => { const init = { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: innerWidth / 2, clientY: innerHeight / 2 }; canvas.dispatchEvent(new MouseEvent("mousedown", init)); };
  const fireUp = () => { const init = { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: innerWidth / 2, clientY: innerHeight / 2 }; canvas.dispatchEvent(new MouseEvent("mouseup", init)); };
  const click = () => { fireDown(); fireUp(); clicks++; };
  const baseAt = globalThis.__aimLastRoundComplete?.at || 0;
  const startAt = now0();
  const maxUntil = startAt + (cfg.durationSec + 2.5) * 1000;
  const roundDone = () => ((globalThis.__aimLastRoundComplete?.at || 0) > baseAt) || !document.body.classList.contains("al-training-active") || !!document.querySelector(".al-result-overlay") || now0() > maxUntil;
  const pacing = () => sleep(1.5);
  if (cfg.taskId === "tracking") {
    // Wait for Finder's auto zoom if any (tracking is never zoomed, keep simple)
    while (now0() < startAt + (cfg.zoomStartDelay || 0) && !roundDone()) await pacing();
    fireDown();
    let prev = null, lastAt = -1, skips = 0, frames = 0;
    let pauseUntil = 0, nextPauseAt = now0() + 170;
    while (!roundDone()) {
      const loopNow = now0();
      if (loopNow >= nextPauseAt && loopNow >= pauseUntil) {
        const pauseMs = (12 + 360 * absLog) * (outlier ? 1.35 : 1) * (0.85 + 0.3 * rng());
        pauseUntil = loopNow + pauseMs;
        nextPauseAt = pauseUntil + 180 * (0.85 + 0.3 * rng());
        skips++;
      }
      if (loopNow < pauseUntil) { await sleep(3); continue; }
      await m.flush();
      const f = readFrame(); if (!f || f.running !== 1) { await pacing(); continue; }
      if (f.atMs === lastAt) { await pacing(); continue; }
      lastAt = f.atMs; framesSeen++; frames++;
      if (!(f.botId >= 0) || !Number.isFinite(f.botScreenX)) { prev = null; await pacing(); continue; }
      // velocity lead in NDC (small)
      let bx = f.botScreenX, by = f.botScreenY;
      if (prev && prev.botId === f.botId && cfg.leadMs) {
        const dt = Math.max(4, f.atMs - prev.at); bx += (f.botScreenX - prev.bx) / dt * cfg.leadMs; by += (f.botScreenY - prev.by) / dt * cfg.leadMs;
      }
      // aim at head/body via world projection from capture pose
      let ax, ay;
      if (cfg.leadMs) {
        // visual NDC lead mapped to angles from botScreen delta plus current world-projected aim
        const base = headAim(f, cfg.headH);
        const base0 = headAim({ ...f, botX: f.botX }, 0); // unused
        ax = base.ax + (bx - f.botScreenX) * 57.2958 * tanH; ay = base.ay + (by - f.botScreenY) * 57.2958 * tanV;
      } else { const a = headAim(f, cfg.headH); ax = a.ax; ay = a.ay; }
      prev = { at: f.atMs, bx: f.botScreenX, by: f.botScreenY, botId: f.botId };
      const g = cfg.trackGain * (1 + gauss(rng) * (0.022 + 0.42 * absLog));
      const nDeg = cfg.baseTrackNoiseDeg * noiseMul * (1 + 4.2 * absLog);
      const dx = clamp(Math.round(ax / hiddenYaw * g + gauss(rng) * nDeg / hiddenYaw), -500, 500);
      const dy = clamp(Math.round(-ay / hiddenYaw * g + gauss(rng) * nDeg * 0.7 / hiddenYaw), -350, 350);
      sendDelta(dx, dy);
      await pacing();
    }
    fireUp();
    return { outlier, ratio, absLog, moves, clicks, framesSeen, targetsSeen, targetsEngaged, skips, learn, reactionMs, moveMs, settleMs, gameAds, gameScoped };
  }
  // click tasks
  let target = null, move = null, scan = null, lastScanAt = 0, lastShotAt = 0, lastBotId = null, noBotSince = 0;
  const clickCd = cfg.clickCd * (outlier ? 1.15 : 1);
  const makeMove = (dxTotal, dyTotal, dur) => {
    const steps = Math.max(1, Math.round(dur / 7));
    return { totalX: Math.round(dxTotal), totalY: Math.round(dyTotal), sentX: 0, sentY: 0, stepsLeft: steps, totalSteps: steps, nextAt: now0(), interval: dur / steps };
  };
  // Cumulative rounding: every step sends the difference between the rounded cumulative total and
  // what was already sent, so splitting a flick across steps never accumulates count rounding error
  // (especially important at high sensitivity / small count totals).
  const stepMove = (mv) => {
    const done = mv.totalSteps - mv.stepsLeft + 1;
    const cx = Math.round(mv.totalX * done / mv.totalSteps);
    const cy = Math.round(mv.totalY * done / mv.totalSteps);
    const dx = cx - mv.sentX, dy = cy - mv.sentY;
    mv.sentX = cx; mv.sentY = cy; mv.stepsLeft--;
    return [dx, dy];
  };
  const planMove = (aim, isCorrection) => {
    const gain = (isCorrection ? 0.9 : 1.0) * (1 + gauss(rng) * overshootSigma) * learn;
    const nScale = noiseDeg / hiddenYaw;
    const dxTotal = aim.ax / hiddenYaw * gain + gauss(rng) * nScale;
    const dyTotal = -aim.ay / hiddenYaw * gain + gauss(rng) * nScale * 0.8;
    const dur = moveMs * (isCorrection ? 0.82 : 1) * (0.9 + 0.2 * rng());
    return makeMove(dxTotal, dyTotal, dur);
  };
  const planScan = (f, dt) => {
    const turnRight = normDeg(Number(f.cameraYawDeg || 0) - 0);
    const dPitch = -2.0 - Number(f.cameraPitchDeg || 0);
    const gain = 0.75 * (1 + gauss(rng) * (0.04 + 0.2 * absLog));
    const nScale = noiseDeg / hiddenYaw;
    const dxTotal = turnRight / hiddenYaw * gain + gauss(rng) * nScale;
    const dyTotal = -dPitch / hiddenYaw * gain + gauss(rng) * nScale * 0.8;
    const dur = Math.max(40, Math.min(160, dt * 0.75));
    return makeMove(dxTotal, dyTotal, dur);
  };
  while (!roundDone()) {
    await m.flush();
    const f = readFrame(); if (!f || f.running !== 1) { await pacing(); continue; }
    framesSeen++;
    const now = now0();
    if (cfg.zoomStartDelay && now < startAt + cfg.zoomStartDelay) { await pacing(); continue; }
    if (!(f.botId >= 0) || !Number.isFinite(f.botX)) {
      target = null; lastBotId = null;
      if (!noBotSince) noBotSince = now;
      if (now - lastScanAt > 55) {
        if (!scan || scan.stepsLeft <= 0) scan = planScan(f, now - lastScanAt || 90);
        if (now >= scan.nextAt) {
          const [sdx, sdy] = stepMove(scan); scan.nextAt = now + scan.interval;
          sendDelta(sdx, sdy);
          if (scan.stepsLeft <= 0) { scan = null; lastScanAt = now; }
        }
      }
      await pacing(); continue;
    }
    noBotSince = 0; scan = null;
    if (f.botId !== lastBotId) {
      lastBotId = f.botId; targetsSeen++;
      target = { id: f.botId, attempts: 0, phase: "react", reactUntil: now + reactionMs * (0.9 + 0.2 * rng()) };
      move = null;
      await pacing(); continue;
    }
    if (!target) { target = { id: f.botId, attempts: 0, phase: "react", reactUntil: now + reactionMs }; }
    if (move && move.stepsLeft > 0) {
      if (now >= move.nextAt) {
        const [mdx, mdy] = stepMove(move); move.nextAt = now + move.interval;
        sendDelta(mdx, mdy);
        if (move.stepsLeft <= 0) { target.phase = "settle"; target.settleUntil = now + settleMs; move = null; }
      }
      await pacing(); continue;
    }
    if (target.phase === "react") {
      if (now < target.reactUntil) { await pacing(); continue; }
      const aim = getAim(f);
      move = planMove(aim, false); target.attempts++; targetsEngaged++;
      // send immediately on next loop
      continue;
    }
    if (target.phase === "settle") {
      if (now < target.settleUntil) { await pacing(); continue; }
      const aim = getAim(f);
      const within = Math.abs(aim.ax) <= cfg.tolX && Math.abs(aim.ay) <= cfg.tolY;
      if (within) {
        if (now - lastShotAt >= clickCd) {
          click(); lastShotAt = now; target.phase = "after"; target.afterUntil = now + 95 + 30 * absLog;
        } else await sleep(clickCd - (now - lastShotAt));
      } else if (target.attempts >= cfg.maxAttempts) {
        if (now - lastShotAt >= clickCd) { click(); lastShotAt = now; target.phase = "after"; target.afterUntil = now + 120; target.attempts = Math.max(1, cfg.maxAttempts - 1); }
        else await sleep(clickCd - (now - lastShotAt));
      } else {
        move = planMove(aim, true); target.attempts++;
      }
      continue;
    }
    if (target.phase === "after") {
      if (now < target.afterUntil) { await pacing(); continue; }
      const aim = getAim(f);
      const within = Math.abs(aim.ax) <= cfg.tolX && Math.abs(aim.ay) <= cfg.tolY;
      if (within) {
        if (now - lastShotAt >= clickCd) { click(); lastShotAt = now; target.afterUntil = now + 95; }
        else await sleep(clickCd - (now - lastShotAt));
      } else {
        move = planMove(aim, true); target.attempts++; target.phase = "settle"; target.settleUntil = now;
      }
      continue;
    }
    await pacing();
  }
  return { outlier, ratio, absLog, moves, clicks, framesSeen, targetsSeen, targetsEngaged, learn, reactionMs, moveMs, settleMs, gameAds, gameScoped };
}


// ---------- UI helpers ----------
async function ensureClosed() {
  const s = await evaljs(`window.__aimFinder?.getScreen?.() ?? "closed"`);
  if (s === "closed") return;
  if (s === "intro" || s === "results" || s === "paused") { await clickSel('[data-action="close"]'); await sleep(350); return; }
  await evaljs(`(()=>{const b=[...document.querySelectorAll('[data-action="open-confirm-abort"]')].find(x=>x.offsetParent!==null); b?.click(); return !!b})()`); await sleep(250);
  await clickSel('[data-action="confirm-abort"]');
  await waitFor("intro after end", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 20000);
  await clickSel('[data-action="close"]'); await sleep(300);
}
async function ensureLobby() {
  await waitFor("lobby page", () => evaljs(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !document.body.classList.contains('al-training-active') && !document.querySelector('.al-result-overlay')`), 20000, 200);
  const settingsTab = await evaljs(`(()=>{const active=[...document.querySelectorAll('.hall-tab.is-active,.hall-tab[aria-selected=true]')].map(b=>(b.textContent||'').trim()); return active.some(t=>/^settings$/i.test(t))})()`);
  if (settingsTab) { await evaljs(`(()=>{const b=[...document.querySelectorAll('.hall-tab')].find(x=>/^valorant training$/i.test((x.textContent||'').trim())); b?.click(); return !!b})()`); await sleep(500); await waitFor("lobby from settings", () => evaljs(`!!document.querySelector('.al-wk-split-go')`), 8000, 150); }
}
async function ensureLobbySens(value) {
  await evaljs(`(()=>{const el=document.querySelector('.hall-sens input'); if(!el) return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el,${enc(String(value))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); el.blur(); return true})()`);
  await sleep(80);
}
async function discardActiveViaUi() {
  if (!(await evaljs(`window.__aimFinder.hasActiveSession()`))) return;
  let s = await evaljs(`window.__aimFinder.getScreen()`);
  if (s === "paused") { await clickSel('[data-action="close"]'); await sleep(300); if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) await clickSel(".es-finder-launch"); await sleep(300); s = await evaljs(`window.__aimFinder.getScreen()`); }
  if (s === "running") {
    await evaljs(`(()=>{const b=[...document.querySelectorAll('[data-action="open-confirm-abort"]')].find(x=>x.offsetParent!==null); b?.click(); return !!b})()`); await sleep(200);
    await clickSel('[data-action="confirm-abort"]'); await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 20000); await sleep(250);
  }
  if (await clickSel('[data-action="discard"]')) { await sleep(150); await clickSel('[data-action="confirm-discard"]'); await sleep(350); }
}
async function openFinderFresh() {
  await ensureClosed(); await ensureLobby();
  if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) { await clickSel(".es-finder-launch"); await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(250); }
  await discardActiveViaUi();
  await waitFor("intro no active", () => evaljs(`window.__aimFinder.getScreen()==="intro" && !window.__aimFinder.hasActiveSession()`), 8000);
}
async function submitForm(mode, goal, sens, dpi) {
  await setNativeValue("#sf-dpi", String(dpi));
  await setNativeValue("#sf-sens", String(sens));
  if ((await evaljs(`document.querySelector('input[name="sf-goal"]:checked')?.value`)) !== goal) { await evaljs(`document.querySelector('input[name="sf-goal"][value="${goal}"]').click()`); await sleep(150); }
  if ((await evaljs(`document.querySelector('input[name="sf-mode"]:checked')?.value`)) !== mode) { await evaljs(`document.querySelector('input[name="sf-mode"][value="${mode}"]').click()`); await sleep(150); }
  await evaljs(`document.querySelector('#sf-setup-form').requestSubmit()`);
  await waitFor("running", () => evaljs(`window.__aimFinder.getScreen()==="running"`), 6000);
}

// ---------- run one full real-engine Finder session with the virtual player ----------
await send("Page.enable");
await sleep(300);
const startState = await evaljs(`(()=>({lobby:!!document.querySelector('.al-wk-split-go') && !!document.querySelector('.es-finder-launch') && !document.querySelector('.al-result-overlay') && !document.body.classList.contains('al-training-active'), screen:window.__aimFinder?.getScreen?.() ?? 'closed', active:!!window.__aimFinder?.hasActiveSession?.()}))()`).catch(() => null);
if (!startState || !startState.lobby || startState.screen !== "closed" || startState.active) {
  await send("Page.reload"); await sleep(2600);
  await waitFor("lobby after start reload", () => evaljs(`!!document.querySelector('.al-wk-split-go') && !!document.querySelector('.es-finder-launch') && !document.querySelector('.al-result-overlay') && !document.body.classList.contains('al-training-active') && window.__aimFinder?.getScreen?.() === "closed"`), 30000, 250);
  await sleep(500);
}
await ensureLobby();
const originalSettings = JSON.parse(await evaljs(`JSON.stringify((()=>{try{const d=JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'); return {ads:Number(d.adsSensitivity)||1, scoped:Number(d.scopedSensitivity)||1}}catch{return {ads:1,scoped:1}}})())`));
report.originalSettings = originalSettings;
const currentTrainer = Number(await evaljs(`document.querySelector('.hall-sens input')?.value`)) || 0.5;
report.trainerSensAtStart = currentTrainer;
await ensureLobbySens(CURRENT);
await openFinderFresh();
await sleep(250); await shot("intro");
await submitForm(MODE, GOAL, CURRENT, DPI);
await ensureLobbySens(CURRENT); // in case anything refreshed the lobby
const totalExpected = MODE === "adsScope" ? 43 : 25;
log(`session started: ${MODE}/${GOAL} opt=${OPT} dpi=${DPI} current=${CURRENT} prefAds=${PREF_ADS} prefScope=${PREF_SCOPE} seed=${SEED}`);
const played = {};
const t0 = Date.now();
let lastPlayedId = null, lastReported = 0, consecutiveFailures = 0;
while (Date.now() - t0 < 16 * 60 * 1000) {
  const st = await state();
  if (st.screen === "results") break;
  if (st.screen !== "running") { await sleep(200); continue; }
  if (st.phase === "interrupted") {
    consecutiveFailures++;
    if (consecutiveFailures > 3) throw new Error("Trial repeatedly interrupted: " + st.debug.lastError);
    log("interrupted, retrying:", st.debug.lastError); await clickSel('[data-action="retry-trial"]'); await sleep(500); continue;
  }
  if (st.phase === "in-round" && st.trial && st.trial.id !== lastPlayedId) {
    consecutiveFailures = 0;
    lastPlayedId = st.trial.id;
    const trial = st.trial; const seq = st.trialCount;
    const cfg = vpCfgFor(trial, seq);
    const began = Date.now();
    let summary = null, vpErr = null;
    try { summary = await evaljs(`(${vpPage.toString()})(${JSON.stringify(cfg)})`); }
    catch (e) { vpErr = String(e.message || e); }
    played[trial.id] = { ...(summary || {}), vpErr, wallMs: Date.now() - began };
    if (vpErr) log("vp error", trial.id, vpErr);
    // wait for the Finder to score the round / move on
    await waitFor("round scored", async () => { const cur = await state(); return cur.phase !== "in-round" || (cur.trial && cur.trial.id !== trial.id) || cur.screen === "results"; }, 6000, 80).catch(() => null);
    continue;
  }
  if (st.trialCount > lastReported) {
    lastReported = st.trialCount;
    const last = await evaljs(`window.__aimFinder.engineState()?.trials?.slice(-1).map(t=>({id:t.id,phase:t.phase,task:t.taskId,code:t.blindCode,sens:t.sens,score:t.score}))`);
    const row = last && last[0]; if (row) log(`progress ${st.trialCount}/${totalExpected} ${row.id} ${row.phase}/${row.task} code=${row.code} sens=${row.sens} score=${row.score}${played[row.id]?.outlier ? " OUTLIER" : ""}`);
  }
  await sleep(70);
}
const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
if ((await evaljs(`window.__aimFinder.getScreen()`)) !== "results") { const st = await state(); throw new Error("Session did not reach results: " + JSON.stringify(st.debug)); }
await sleep(400); await shot("results");
const result = await evaljs(`window.__aimFinder.getResult()`);
const rawTrials = await evaljs(`window.__aimFinder.engineState()?.trials?.map(t=>({id:t.id,phase:t.phase,taskId:t.taskId,blindCode:t.blindCode,sens:t.sens,multiplier:t.multiplier,zoom:t.zoom,zoomKind:t.zoomKind,score:t.score,valid:t.valid,metrics:t.metrics}))||[]`);
const trials = rawTrials.map((t) => ({ ...t, vp: played[t.id] || null }));
report.result = result; report.trials = trials; report.sessionSeconds = Number(elapsed);
log(`reached results in ${elapsed}s: rec=${result.recSens} (opt ${OPT}, err ${((result.recSens / OPT - 1) * 100).toFixed(1)}%) conf=${result.confidenceLabel}/${result.confidence} choseCurrent=${result.choseCurrent} imppts=${result.improvement.points} ads=${result.ads?.multiplier} scoped=${result.scoped?.multiplier}`);

const trialsExpected = MODE === "adsScope" ? 43 : 25;
const allTrialsValid = trials.length === trialsExpected && trials.every((t) => Number.isFinite(t.score) && t.vp && !t.vp.vpErr);
check("full real-engine session ran every trial through the virtual player and Finder scoreTrial", allTrialsValid, { trials: trials.length, expected: trialsExpected, scoredWithShots: trials.filter((t) => t.valid).length, zeroShotTrials: trials.filter((t) => !t.valid).map((t) => ({ id: t.id, sens: t.sens, score: t.score })), bad: trials.filter((t) => !Number.isFinite(t.score) || !t.vp || t.vp.vpErr).map((t) => ({ id: t.id, score: t.score, vp: t.vp })) });
const outlierTrials = trials.filter((t) => t.vp?.outlier).map((t) => t.id);
const zoomTrials = trials.filter((t) => t.zoom);
const uiMultApplied = zoomTrials.every((t) => {
  const s = t.vp || {};
  if (t.zoomKind === "scope") return Math.abs((Number(s.gameScoped) || 1) - Number(t.multiplier)) < 0.006;
  return Math.abs((Number(s.gameAds) || 1) - Number(t.multiplier)) < 0.006;
});
if (MODE === "adsScope") check("Finder UI applied each hidden blind ADS/scope multiplier inside the real game settings for every zoom trial", zoomTrials.length === 18 && uiMultApplied, zoomTrials.map((t) => ({ id: t.id, kind: t.zoomKind, mult: t.multiplier, vpAds: t.vp?.gameAds, vpScoped: t.vp?.gameScoped, score: t.score })));

// independent honesty checks from the raw confirmation trials
const confTrials = trials.filter((t) => t.phase === "confirm");
const meanOf = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
const recScoreTrials = confTrials.filter((t) => Math.abs(t.sens - result.confirmation.recSens) < 0.0005);
const chalScoreTrials = confTrials.filter((t) => Math.abs(t.sens - result.confirmation.challengerSens) < 0.0005);
const recMean = meanOf(recScoreTrials.map((t) => t.score)), chalMean = meanOf(chalScoreTrials.map((t) => t.score));
const confScoresHonest = result.confirmation && recScoreTrials.length === 2 && chalScoreTrials.length === 2 && Math.abs(recMean - result.confirmation.recScore) < 0.02 && Math.abs(chalMean - result.confirmation.challengerScore) < 0.02 && Math.abs((recMean - chalMean) - result.confirmation.delta) < 0.03;
let improvementHonest = false; const imp = result.improvement;
if (result.choseCurrent) improvementHonest = Math.abs(imp.points) < 0.005 && Math.abs(imp.afterScore - imp.beforeScore) < 0.005;
else if (imp.measured) improvementHonest = Math.abs(imp.beforeScore - chalMean) < 0.03 && Math.abs(imp.afterScore - recMean) < 0.03 && Math.abs(imp.points - (recMean - chalMean)) < 0.04;
else {
  const tasks = result.confirmation?.tasks || [];
  const predCur = meanOf(result.perTask.filter((p) => tasks.includes(p.taskId)).map((p) => p.predictedAtCurrent));
  const predRec = meanOf(result.perTask.filter((p) => tasks.includes(p.taskId)).map((p) => p.predictedAtRec));
  improvementHonest = Math.abs(imp.beforeScore - predCur) < 0.05 && Math.abs(imp.afterScore - predRec) < 0.05 && Math.abs(imp.points - (imp.afterScore - imp.beforeScore)) < 0.03;
}
check("blind confirmation means and before/after improvement are computed honestly from the real confirm trials", confScoresHonest && improvementHonest, { recMean, chalMean, conf: result.confirmation, imp, choseCurrent: result.choseCurrent });

// recovery measurements
const rec = result.recSens;
const pctErr = (rec / OPT - 1) * 100;
const logErr = Math.log(rec / OPT);
const within90 = result.uncertainty.lowSens <= OPT && OPT <= result.uncertainty.highSens;
const confidenceCalibrated = !(result.confidenceLabel === "High" && Math.abs(pctErr) > TOL_PCT);
const zoomMatch = MODE !== "adsScope" || (Math.abs(result.ads.multiplier - PREF_ADS) < 1e-6 && Math.abs(result.scoped.multiplier - PREF_SCOPE) < 1e-6);
const toleranceOk = Math.abs(pctErr) <= TOL_PCT;
report.measurements = {
  hiddenOpt: OPT, recommendedSens: rec, pctError: +pctErr.toFixed(2), logError: +logErr.toFixed(4),
  cm360Hidden: +core.cm360(OPT, DPI).toFixed(2), cm360Recommended: +core.cm360(rec, DPI).toFixed(2),
  within90Range: within90, range: [result.uncertainty.lowSens, result.uncertainty.highSens],
  confidence: result.confidence, confidenceLabel: result.confidenceLabel, flatFit: !!result.fit?.flat, choseCurrent: result.choseCurrent,
  hiddenAds: PREF_ADS, recommendedAds: result.ads?.multiplier, hiddenScoped: PREF_SCOPE, recommendedScoped: result.scoped?.multiplier,
  adsScopedMatch: zoomMatch, outlierTrials, trialCount: trials.length, tolerancePct: TOL_PCT,
  improvement: result.improvement, confirmation: result.confirmation,
};
check(`hipfire recommendation within ±${TOL_PCT}% of the hidden optimum`, toleranceOk, { opt: OPT, rec, pctError: +pctErr.toFixed(2), logError: +logErr.toFixed(4), cm360Hidden: +core.cm360(OPT, DPI).toFixed(1), cm360Rec: +core.cm360(rec, DPI).toFixed(1) });
check("reported 90% range covers the hidden optimum (or error is within 8%)", within90 || Math.abs(pctErr) <= 8, { within90, range: report.measurements.range, opt: OPT });
check(`confidence is not High on a >${TOL_PCT}% error`, confidenceCalibrated, { label: result.confidenceLabel, confidence: result.confidence, pctError: +pctErr.toFixed(2) });
if (MODE === "adsScope") check("hidden non-default ADS and Scoped multipliers recovered exactly", zoomMatch, { hiddenAds: PREF_ADS, recAds: result.ads?.multiplier, hiddenScoped: PREF_SCOPE, recScoped: result.scoped?.multiplier, adsTested: result.ads?.tested, scopedTested: result.scoped?.tested });

// ---------- Apply -> live yaw check -> reopen history -> Undo -> Keep ----------
async function measureAppliedYaw(kind) {
  await ensureClosed(); await ensureLobby(); await sleep(200);
  const code = kind === "ads" ? "ffce02c420de486b" : "ed634cf3296fb71b";
  await evaljs(`(()=>{document.querySelector('.al-wk-card[data-share-code="${code}"] .al-wk-split-go')?.click(); return 1})()`);
  await waitFor("cue for yaw", () => evaljs(`(()=>{const c=document.querySelector('.al-scene-start-cue'); return c&&c.offsetParent!==null&&!document.querySelector('section.al-wkload')})()`), 20000, 120);
  await evaljs(`(()=>{const b=document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas'); b?.click(); return !!b})()`);
  await waitFor("lock for yaw", () => evaljs(`globalThis.__aimRawDebug?.rawLocked===true`), 10000, 80);
  await sleep(420);
  if (kind === "ads") {
    await evaljs(`(()=>{const c=document.querySelector('.al-stage-canvas'); const init={bubbles:true,cancelable:true,button:2,buttons:2,clientX:innerWidth/2,clientY:innerHeight/2}; c.dispatchEvent(new MouseEvent('mousedown',init)); c.dispatchEvent(new MouseEvent('mouseup',{...init,buttons:0})); return 1})()`);
    await sleep(500);
  }
  await refreshSession();
  const a = await frameNow(); if (!a) return null;
  await evaljs(`(()=>{const t=performance.timeOrigin+performance.now(); window.__aimDesktop.rawMouse.testDelta(100,0,t); return 1})()`);
  await sleep(200);
  const b = await frameNow();
  const dyaw = b ? ((Number(b.cameraYawDeg) - Number(a.cameraYawDeg) + 540) % 360) - 180 : null;
  await evaljs(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true})); 1`); await sleep(260);
  await evaljs(`(()=>{const b=[...document.querySelectorAll('.al-run-actions button,.al-result-overlay button')].find(x=>x.offsetParent!==null&&/back to/i.test(x.textContent)); if(b){b.click(); return true;} const e=document.querySelector('.al-pause-act.is-exit'); if(e&&e.offsetParent!==null){e.click(); return true;} return false})()`);
  await waitFor("lobby after yaw", () => evaljs(`!document.body.classList.contains('al-training-active') && !document.querySelector('.al-result-overlay')`), 10000, 150);
  return dyaw;
}
async function reopenHistoryResult(sessionId) {
  await sleep(250);
  if ((await evaljs(`window.__aimFinder.getScreen()`)) === "closed") { await clickSel(".es-finder-launch"); await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(200); }
  const clicked = await evaljs(`(()=>{const row=[...document.querySelectorAll('.sf-history-row')].find(r=>r.textContent.includes(${enc(TAG)}) || true); const b=row?.querySelector('[data-action="view-history"]') || document.querySelector('[data-action="view-history"]'); if(!b) return false; b.click(); return true})()`);
  if (!clicked) throw new Error("history View button not found");
  await waitFor("history result", () => evaljs(`window.__aimFinder.getScreen()==="results"`), 5000); await sleep(250);
}
report.actions.appendResult = null;
try {
  // Apply
  await clickSel('[data-action="apply"]'); await sleep(250);
  await waitFor("apply completion", () => evaljs(`!!document.querySelector('[data-action="undo-apply"]') && /Applied/.test(document.querySelector('#sf-result-status')?.textContent || "")`), 14000, 120).catch(() => null);
  await sleep(250);
  const applied = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').find(h=>h.sessionId===${enc(result.sessionId)})?.outcome, disabled:!!document.querySelector('[data-action="apply"]')?.disabled, undo:!!document.querySelector('[data-action="undo-apply"]')})`));
  const applySensOk = Math.abs(applied.sens - rec) < 0.001;
  const applyZoomOk = MODE !== "adsScope" || (Math.abs(Number(applied.stored.adsSensitivity || 1) - result.ads.multiplier) < 0.006 && Math.abs(Number(applied.stored.scopedSensitivity || 1) - result.scoped.multiplier) < 0.006);
  await shot("applied");
  // live worker yaw check (hipfire Flick or ADS Flick depending on mode)
  let yaw = null, yawExpected = null;
  if (MODE === "adsScope") { yaw = await measureAppliedYaw("ads"); yawExpected = -100 * 0.07 * rec * result.ads.multiplier / 1.5; }
  else { yaw = await measureAppliedYaw("hip"); yawExpected = -100 * 0.07 * rec; }
  const yawOk = yaw !== null && Math.abs(yaw - yawExpected) < 0.06;
  await reopenHistoryResult(result.sessionId);
  const undoBtn = await evaljs(`!!document.querySelector('[data-action="undo-apply"]')`);
  let undone = null;
  if (undoBtn) {
    await clickSel('[data-action="undo-apply"]'); await sleep(300);
    await waitFor("undo completion", () => evaljs(`/Reverted/.test(document.querySelector('#sf-result-status')?.textContent || "") && !document.querySelector('[data-action="apply"]')?.disabled`), 14000, 120).catch(() => null);
    await sleep(250);
    undone = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').find(h=>h.sessionId===${enc(result.sessionId)})?.outcome ?? null})`));
  }
  // Keep after undo
  await clickSel('[data-action="keep"]'); await sleep(300);
  await waitFor("keep completion", () => evaljs(`/Kept/.test(document.querySelector('#sf-result-status')?.textContent || "")`), 14000, 120).catch(() => null);
  await sleep(250);
  const kept = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').find(h=>h.sessionId===${enc(result.sessionId)})?.outcome})`));
  await shot("kept");
  const undoHonest = !!undone && Math.abs(undone.sens - CURRENT) < 0.001 && Math.abs(Number(undone.stored.adsSensitivity || 1) - originalSettings.ads) < 0.006 && Math.abs(Number(undone.stored.scopedSensitivity || 1) - originalSettings.scoped) < 0.006 && undone.history === null;
  const keepHonest = Math.abs(kept.sens - CURRENT) < 0.001 && Math.abs(Number(kept.stored.adsSensitivity || 1) - originalSettings.ads) < 0.006 && Math.abs(Number(kept.stored.scopedSensitivity || 1) - originalSettings.scoped) < 0.006 && kept.history === "kept";
  report.actions = { applied, yaw: { measured: yaw, expected: yawExpected }, undoBtn, undone, kept };
  check("Apply writes the recommended hipfire sens (and tested ADS/Scoped multipliers) to the game", applySensOk && applyZoomOk && applied.history === "applied" && applied.disabled && applied.undo, { sens: applied.sens, rec, ads: applied.stored.adsSensitivity, scoped: applied.stored.scopedSensitivity, history: applied.history });
  check("Applied sensitivity takes effect live in the worker (real raw-mouse yaw check)", yawOk, { measured: yaw, expected: yawExpected, mode: MODE });
  check("Undo apply restores the pre-session sensitivity and ADS/Scoped settings; Keep leaves them untouched", undoHonest && keepHonest, { undone: undone ? { sens: undone.sens, ads: undone.stored.adsSensitivity, scoped: undone.stored.scopedSensitivity, history: undone.history } : null, kept: { sens: kept.sens, ads: kept.stored.adsSensitivity, scoped: kept.stored.scopedSensitivity, history: kept.history } });
  await clickSel('[data-action="back-intro"]'); await sleep(250);
  await ensureClosed(); await ensureLobby();
} catch (err) {
  report.actions = { ...report.actions, error: String(err?.stack || err) };
  check("Apply/Undo/Keep flow completed without error", false, String(err?.message || err));
  try { await send("Page.reload"); await sleep(2500); } catch {}
}

report.ok = report.checks.every((c) => c.ok);
report.passed = report.checks.filter((c) => c.ok).length;
report.total = report.checks.length;
report.finishedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n[${TAG}] ${report.passed}/${report.total} checks passed${report.ok ? "" : " (FAILED)"}; wrote ${OUT}`);
try { ws.close(); } catch {}
process.exit(report.ok ? 0 : 1);
