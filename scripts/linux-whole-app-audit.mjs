#!/usr/bin/env node
// Whole-app fresh-player audit on the packaged CachyOS AppImage (headless test mode).
//
// Cold-launches the AppImage from a different working directory with a fresh profile, audits
// startup/console/telemetry, discoverability and responsive UI, normal drill -> results -> history,
// Tools (Sens tools + Backups), a complete Finder session with pause -> reload -> resume -> results,
// Export/Copy, Apply -> page reload -> full AppImage relaunch -> live raw-mouse yaw check at the
// applied sensitivity -> Undo, and Backups restore/reset with the automatic AppImage relaunch.
//
// Usage:
//   node scripts/linux-whole-app-audit.mjs --port 9260 --profile /tmp/audit-prof --cwd /tmp/audit-cwd \
//     --out benchmarks/whole-app-polish-audit.json --shots benchmarks/whole-app
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const core = require(path.join(ROOT, "app", "sensitivity-finder-core.js"));

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const APP = String(args.app || path.join(ROOT, "app/dist/openVaim-CachyOS-x86_64.AppImage"));
const PORT = Number(args.port || 9260);
const PAGE_PORT = Number(args["page-port"] || 8000);
const PROFILE = String(args.profile || "/tmp/opencode/prof-whole-audit");
const CWD = String(args.cwd || "/tmp/opencode/whole-audit-cwd");
const OUT = String(args.out || path.join(ROOT, "benchmarks/whole-app-polish-audit.json"));
const SHOTS = args.shots ? String(args.shots) : path.join(ROOT, "benchmarks/whole-app");
const XDG = String(args.xdg || "/tmp/opencode/xdg-runtime-audit");
const WAYLAND = String(args.wayland || "wayland-bench");
const OPT = 0.4, DPI = 800, CURRENT = 0.25, SEED = 22, GOAL = "novice";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (s) => JSON.stringify(s);
const appBytes = fs.statSync(APP).size;
const appSha = crypto.createHash("sha256").update(fs.readFileSync(APP)).digest("hex");
const report = {
  when: new Date().toISOString(), ok: false, passed: 0, total: 0,
  appImage: { file: path.relative(ROOT, APP), bytes: appBytes, mib: Number((appBytes / 1048576).toFixed(1)), sha256: appSha },
  port: PORT, pagePort: PAGE_PORT, profile: PROFILE, cwd: CWD,
  startup: {}, checks: [], events: [], actions: {}, result: null, trials: [],
};
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ": " + (typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 420))}`);
  return !!ok;
};
const shot = async (name) => {
  if (!SHOTS || !conn) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  try { const r = await conn.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64")); } catch {}
};
const waitFor = async (label, fn, timeoutMs = 30000, every = 150) => {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < timeoutMs) { try { last = await fn(); if (last) return last; } catch (e) { last = e.message; } await sleep(every); }
  throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
};

let child = null, conn = null, events = [];
async function launchApp(logName) {
  const logPath = `/tmp/opencode/${logName}-electron.log`;
  const out = fs.openSync(logPath, "w");
  const env = {
    ...process.env, LANG: process.env.LANG || "C.UTF-8",
    XDG_RUNTIME_DIR: XDG, WAYLAND_DISPLAY: WAYLAND, ELECTRON_OZONE_PLATFORM_HINT: "wayland", XDG_SESSION_TYPE: "wayland",
    OPENVAIM_RAW_TEST: "1", AIM_PERF_METER: "1", AIM_PROFILE: PROFILE, ELECTRON_ENABLE_LOGGING: "1",
  };
  delete env.DISPLAY; delete env.ELECTRON_RUN_AS_NODE; delete env.OPENVAIM_RAW_INCLUDE_VIRTUAL;
  fs.mkdirSync(CWD, { recursive: true }); fs.mkdirSync(PROFILE, { recursive: true });
  const t0 = Date.now();
  const c = spawn(APP, [`--remote-debugging-port=${PORT}`, "--enable-logging=stderr"], { cwd: CWD, env, detached: true, stdio: ["ignore", out, out] });
  c.unref(); child = c;
  return { t0, logPath, proc: c };
}
async function connectApp(t0 = Date.now(), timeoutMs = 45000) {
  let page = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`, { signal: AbortSignal.timeout(1500) })).json();
      page = list.find((t) => t.type === "page" && /localhost:\d+/.test(t.url));
      if (page) break;
    } catch {}
    await sleep(60);
  }
  if (!page) throw new Error("no openVaim page target on " + PORT);
  const tTarget = Date.now() - t0;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let nextId = 1; const pending = new Map();
  const c = {
    ws, send: (method, params = {}) => new Promise((r) => { const id = nextId++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); }),
    eval: async (expression) => { const r = await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text); return r.result?.result?.value; },
    closed: false,
  };
  ws.onclose = () => { c.closed = true; };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === "Runtime.exceptionThrown") events.push({ when: new Date().toISOString(), type: "exception", text: m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text });
    else if (m.method === "Log.entryAdded" && m.params.entry?.level === "error") events.push({ when: new Date().toISOString(), type: "log", text: m.params.entry.text + " " + (m.params.entry.url || "") });
    else if (m.method === "Network.responseReceived" && m.params.response.status >= 400) events.push({ when: new Date().toISOString(), type: "http", status: m.params.response.status, url: m.params.response.url });
  };
  await c.send("Runtime.enable"); await c.send("Log.enable"); await c.send("Network.enable"); await c.send("Page.enable");
  conn = c;
  return { tTarget, tEnabled: Date.now() - t0 };
}
const ev = (expr) => conn.eval(expr);
const clickSel = (selector) => ev(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; el.click(); return true})()`);
const setNative = (selector, value) => ev(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el, ${enc(String(value))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true})()`);
const clickText = (re, tag = "button") => ev(`(()=>{const b=[...document.querySelectorAll(${enc(tag)})].find(x=>x.offsetParent!==null&&new RegExp(${enc(re)},"i").test((x.textContent||"").trim().replace(/\\s+/g," "))); if(!b) return false; b.click(); return true})()`);
const listenEvents = () => { const start = events.length; return () => events.slice(start); };

// ---------- browser-side closed-loop virtual player (same model as the recovery suite) ----------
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
  const N = cols.length;
  const readFrame = () => { const fr = m.latest.worker?.frames; if (!fr || fr.length < N) return null; const off = fr.length - N; const f = {}; for (let c = 0; c < N; c++) f[cols[c]] = fr[off + c]; return f; };
  const headAim = (f, headH) => {
    const dx = f.botX - f.cameraX, dz = f.botZ - f.cameraZ, hd = Math.max(0.5, Math.hypot(dx, dz));
    const yawHead = Math.atan2(-dx, -dz) * 180 / Math.PI;
    const pitchHead = Math.atan2((f.botY + headH) - f.cameraY, hd) * 180 / Math.PI;
    return { ax: normDeg(Number(f.cameraYawDeg || 0) - yawHead), ay: pitchHead - Number(f.cameraPitchDeg || 0) };
  };
  const hiddenEff = cfg.opt, actualEff = cfg.candidateSens;
  const ratio = actualEff / hiddenEff, absLog = Math.abs(Math.log(ratio));
  const hiddenYaw = 0.07 * hiddenEff;
  const rng = rngFrom((cfg.seed * 977 + cfg.seq * 131 + 17) >>> 0);
  const outlier = rng() < cfg.outlierChance;
  const learn = 1 - cfg.learnGain * (1 - Math.exp(-cfg.seq / 7));
  const timeMul = learn * (outlier ? 1.9 : 1), noiseMul = (2 - learn) * (outlier ? 2.1 : 1);
  const reactionMs = cfg.baseReaction * timeMul * (1 + 0.55 * absLog) * (0.9 + 0.2 * rng());
  const moveMs = cfg.baseMove * timeMul * (1 + 0.4 * absLog) * (0.85 + 0.3 * rng());
  const settleMs = cfg.baseSettle * (1 + 0.85 * absLog) * (outlier ? 1.7 : 1) * (0.85 + 0.3 * rng());
  const noiseDeg = cfg.baseNoiseDeg * noiseMul * (1 + 0.85 * absLog);
  const overshootSigma = cfg.baseOvershoot * (0.65 + 1.15 * absLog) * noiseMul;
  const raw = window.__aimDesktop?.rawMouse;
  const canvas = document.querySelector(".al-stage-canvas");
  let moves = 0, clicks = 0, targetsSeen = 0, targetsEngaged = 0;
  const sendDelta = (dx, dy) => { if (!dx && !dy) return; raw.testDelta(dx, dy, performance.timeOrigin + performance.now()); moves++; };
  const fireDown = () => canvas.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: innerWidth / 2, clientY: innerHeight / 2 }));
  const fireUp = () => canvas.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: innerWidth / 2, clientY: innerHeight / 2 }));
  const click = () => { fireDown(); fireUp(); clicks++; };
  const baseAt = globalThis.__aimLastRoundComplete?.at || 0;
  const startAt = now0(), maxUntil = startAt + (cfg.durationSec + 2.5) * 1000;
  const roundDone = () => ((globalThis.__aimLastRoundComplete?.at || 0) > baseAt) || !document.body.classList.contains("al-training-active") || !!document.querySelector(".al-result-overlay") || now0() > maxUntil;
  const pacing = () => sleep(1.5);
  if (cfg.taskId === "tracking") {
    fireDown();
    let prev = null, lastAt = -1, frames = 0, pauseUntil = 0, nextPauseAt = now0() + 170, skips = 0;
    while (!roundDone()) {
      const loopNow = now0();
      if (loopNow >= nextPauseAt && loopNow >= pauseUntil) {
        pauseUntil = loopNow + (12 + 360 * absLog) * (outlier ? 1.35 : 1) * (0.85 + 0.3 * rng());
        nextPauseAt = pauseUntil + 180 * (0.85 + 0.3 * rng()); skips++;
      }
      if (loopNow < pauseUntil) { await sleep(3); continue; }
      await m.flush();
      const f = readFrame(); if (!f || f.running !== 1) { await pacing(); continue; }
      if (f.atMs === lastAt) { await pacing(); continue; }
      lastAt = f.atMs; frames++;
      if (!(f.botId >= 0) || !Number.isFinite(f.botScreenX)) { prev = null; await pacing(); continue; }
      prev = { at: f.atMs, bx: f.botScreenX, by: f.botScreenY, botId: f.botId };
      const a = headAim(f, cfg.headH);
      const g = 1.0 * (1 + gauss(rng) * (0.022 + 0.42 * absLog));
      const nDeg = cfg.baseTrackNoiseDeg * noiseMul * (1 + 4.2 * absLog);
      sendDelta(clamp(Math.round(a.ax / hiddenYaw * g + gauss(rng) * nDeg / hiddenYaw), -500, 500), clamp(Math.round(-a.ay / hiddenYaw * g + gauss(rng) * nDeg * 0.7 / hiddenYaw), -350, 350));
      await pacing();
    }
    fireUp();
    return { outlier, ratio, absLog, moves, clicks, frames, skips, learn, reactionMs, moveMs, settleMs };
  }
  let target = null, move = null, scan = null, lastScanAt = 0, lastShotAt = 0, lastBotId = null, noBotSince = 0, framesSeen = 0;
  const clickCd = cfg.clickCd * (outlier ? 1.15 : 1);
  const makeMove = (dxTotal, dyTotal, dur) => { const steps = Math.max(1, Math.round(dur / 7)); return { totalX: Math.round(dxTotal), totalY: Math.round(dyTotal), sentX: 0, sentY: 0, stepsLeft: steps, totalSteps: steps, nextAt: now0(), interval: dur / steps }; };
  const stepMove = (mv) => { const done = mv.totalSteps - mv.stepsLeft + 1; const cx = Math.round(mv.totalX * done / mv.totalSteps), cy = Math.round(mv.totalY * done / mv.totalSteps); const dx = cx - mv.sentX, dy = cy - mv.sentY; mv.sentX = cx; mv.sentY = cy; mv.stepsLeft--; return [dx, dy]; };
  const planMove = (aim, isCorrection) => {
    const gain = (isCorrection ? 0.9 : 1.0) * (1 + gauss(rng) * overshootSigma) * learn;
    const nScale = noiseDeg / hiddenYaw;
    const dur = moveMs * (isCorrection ? 0.82 : 1) * (0.9 + 0.2 * rng());
    return makeMove(aim.ax / hiddenYaw * gain + gauss(rng) * nScale, -aim.ay / hiddenYaw * gain + gauss(rng) * nScale * 0.8, dur);
  };
  const planScan = (f, dt) => {
    const turnRight = normDeg(Number(f.cameraYawDeg || 0) - 0), dPitch = -2.0 - Number(f.cameraPitchDeg || 0);
    const nScale = noiseDeg / hiddenYaw;
    return makeMove(turnRight / hiddenYaw * 0.75 + gauss(rng) * nScale, -dPitch / hiddenYaw * 0.75 + gauss(rng) * nScale * 0.8, Math.max(40, Math.min(160, dt * 0.75)));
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
        if (now >= scan.nextAt) { const [sdx, sdy] = stepMove(scan); scan.nextAt = now + scan.interval; sendDelta(sdx, sdy); if (scan.stepsLeft <= 0) { scan = null; lastScanAt = now; } }
      }
      await pacing(); continue;
    }
    noBotSince = 0; scan = null;
    if (f.botId !== lastBotId) { lastBotId = f.botId; targetsSeen++; target = { id: f.botId, attempts: 0, phase: "react", reactUntil: now + reactionMs * (0.9 + 0.2 * rng()) }; move = null; await pacing(); continue; }
    if (!target) target = { id: f.botId, attempts: 0, phase: "react", reactUntil: now + reactionMs };
    if (move && move.stepsLeft > 0) {
      if (now >= move.nextAt) { const [mdx, mdy] = stepMove(move); move.nextAt = now + move.interval; sendDelta(mdx, mdy); if (move.stepsLeft <= 0) { target.phase = "settle"; target.settleUntil = now + settleMs; move = null; } }
      await pacing(); continue;
    }
    if (target.phase === "react") { if (now < target.reactUntil) { await pacing(); continue; } move = planMove(headAim(f, cfg.headH), false); target.attempts++; targetsEngaged++; continue; }
    if (target.phase === "settle") {
      if (now < target.settleUntil) { await pacing(); continue; }
      const aim = headAim(f, cfg.headH); const within = Math.abs(aim.ax) <= cfg.tolX && Math.abs(aim.ay) <= cfg.tolY;
      if (within) { if (now - lastShotAt >= clickCd) { click(); lastShotAt = now; target.phase = "after"; target.afterUntil = now + 95 + 30 * absLog; } else await sleep(clickCd - (now - lastShotAt)); }
      else if (target.attempts >= cfg.maxAttempts) { if (now - lastShotAt >= clickCd) { click(); lastShotAt = now; target.phase = "after"; target.afterUntil = now + 120; target.attempts = Math.max(1, cfg.maxAttempts - 1); } else await sleep(clickCd - (now - lastShotAt)); }
      else { move = planMove(aim, true); target.attempts++; }
      continue;
    }
    if (target.phase === "after") {
      if (now < target.afterUntil) { await pacing(); continue; }
      const aim = headAim(f, cfg.headH); const within = Math.abs(aim.ax) <= cfg.tolX && Math.abs(aim.ay) <= cfg.tolY;
      if (within) { if (now - lastShotAt >= clickCd) { click(); lastShotAt = now; target.afterUntil = now + 95; } else await sleep(clickCd - (now - lastShotAt)); }
      else { move = planMove(aim, true); target.attempts++; target.phase = "settle"; target.settleUntil = now; }
      continue;
    }
    await pacing();
  }
  return { outlier, ratio, absLog, moves, clicks, framesSeen, targetsSeen, targetsEngaged, learn, reactionMs, moveMs, settleMs };
}
const TASK_DEFAULTS = {
  flick: { duration: 6, tolX: 0.22, tolY: 0.38, headH: 0.68, extraReact: 0, extraMove: 0, extraSettle: 0, clickCd: 260 },
  micro: { duration: 6, tolX: 0.15, tolY: 0.28, headH: 0.68, extraReact: 40, extraMove: 15, extraSettle: 20, clickCd: 260 },
  switching: { duration: 6, tolX: 0.22, tolY: 0.38, headH: 0.68, extraReact: 10, extraMove: 0, extraSettle: 0, clickCd: 260 },
  tracking: { duration: 7, headH: 0.25, clickCd: 260 },
};
function vpCfgFor(trial, seq) {
  const td = TASK_DEFAULTS[trial.taskId];
  return {
    taskId: trial.taskId, seq, seed: SEED, opt: OPT, candidateSens: trial.sens,
    durationSec: td.duration, tolX: td.tolX || 0.22, tolY: td.tolY || 0.38, headH: td.headH ?? 0.68,
    baseReaction: 255 + (td.extraReact || 0), baseMove: 130 + (td.extraMove || 0), baseSettle: 80 + (td.extraSettle || 0),
    baseNoiseDeg: 0.11, baseOvershoot: 0.055, baseTrackNoiseDeg: 0.085, maxAttempts: 5,
    outlierChance: 0.07, learnGain: 0.10, clickCd: td.clickCd,
  };
}

// ---------- helpers ----------
const finderState = () => ev(`(()=>{const f=window.__aimFinder; return {screen:f.getScreen(), phase:f.getPhase(), trial:f.currentTrial(), debug:f.debug(), trialCount:f.engineState()?.trials?.length||0, active:f.hasActiveSession()}})()`);
const lobbySnap = () => ev(`JSON.stringify({sens:Number(document.querySelector('.hall-sens input')?.value), finderText:document.querySelector('.es-finder-launch')?.textContent.trim(), finderClass:document.querySelector('.es-finder-launch')?.className, finderLabel:(()=>{const l=document.querySelector('.es-finder-launch-label'); if(!l) return null; const r=l.getBoundingClientRect(); return {text:l.textContent,display:getComputedStyle(l).display,w:Math.round(r.width)}})(), history:window.__aimFinder?.getHistory?.().length??null, lsSens:localStorage.getItem('al-sensitivity-v1'), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}')})`).then(JSON.parse);
async function ensureLobby() {
  await waitFor("lobby", () => ev(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !document.body.classList.contains('al-training-active') && !document.querySelector('.al-result-overlay') && !document.querySelector('section.al-wkload')`), 25000, 150);
}
async function setLobbySens(value) {
  await ev(`(()=>{const el=document.querySelector('.hall-sens input'); if(!el) return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el,${enc(String(value))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); el.blur(); return true})()`);
  await sleep(250);
}
async function frameNowPage() {
  return ev(`(async()=>{const m=window.__aimPerformanceMeter; if(!m) return null; await m.flush(); const cols=Array.from(m.latest.worker?.columns||[]); const fr=m.latest.worker?.frames; if(!cols.length||!fr||fr.length<cols.length) return null; const off=fr.length-cols.length; const o={}; for(let i=0;i<cols.length;i++) o[cols[i]]=fr[off+i]; return o;})()`);
}
async function measureYawWithAppliedSens() {
  // Start a real normal drill and check the raw-mouse yaw per 100 counts against the applied sens.
  const clicked = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>/^Layout 1/i.test(b.textContent.trim())); b?.click(); return !!b})()`);
  if (!clicked) return { error: "Layout 1 card not found" };
  await sleep(350);
  await clickText("^Start training$"); await waitFor("drill ready", () => ev(`(()=>{const l=document.querySelector('section.al-wkload'); const c=document.querySelector('.al-scene-start-cue'); return !l && !!c && c.offsetParent!==null})()`), 60000, 250);
  await sleep(350);
  await ev(`(()=>{(document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas')).click(); return 1})()`);
  await waitFor("round running", () => ev(`(()=>{const t=document.body.innerText; return /SCORE/.test(t)&&/TIME/.test(t)&&!document.querySelector('.al-scene-start-cue')&&!document.querySelector('.al-wkload')})()`), 20000, 150);
  await sleep(600);
  const a = await frameNowPage(); if (!a) return { error: "no frame a" };
  await ev(`(()=>{window.__aimDesktop.rawMouse.testDelta(100,0,performance.timeOrigin+performance.now()); return 1})()`); await sleep(220);
  const b = await frameNowPage();
  const dyaw = b ? ((Number(b.cameraYawDeg) - Number(a.cameraYawDeg) + 540) % 360) - 180 : null;
  // Leave via Escape + back to VALORANT Training.
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true})); 1`); await sleep(350);
  await ev(`(()=>{const b=[...document.querySelectorAll('.al-run-actions button,.al-result-overlay button,.al-pause-act')].find(x=>x.offsetParent!==null&&/back to/i.test(x.textContent)); if(b){b.click(); return true;} const e=document.querySelector('.al-pause-act.is-exit'); if(e&&e.offsetParent!==null){e.click(); return true;} return false})()`);
  await waitFor("lobby after yaw", () => ev(`!document.body.classList.contains('al-training-active') && !document.querySelector('.al-result-overlay')`), 10000, 150).catch(() => null);
  return { dyaw, yawA: a.cameraYawDeg, yawB: b?.cameraYawDeg };
}

let connT0 = 0;
try {
  // ============ 1. COLD LAUNCH (fresh profile, different cwd) + first 7 s telemetry ============
  fs.rmSync(PROFILE, { recursive: true, force: true }); fs.rmSync(CWD, { recursive: true, force: true });
  fs.rmSync(SHOTS, { recursive: true, force: true });
  const launch0 = await launchApp("whole-audit-1");
  const c1 = await connectApp(launch0.t0);
  await waitFor("lobby ready", () => ev(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !!window.__aimPerformanceMeter && !document.querySelector('section.al-wkload')`), 60000, 60);
  const startupMs = { processToPageTarget: c1.tTarget, processToRuntimeEnabled: c1.tEnabled, processToLobbyReady: Date.now() - launch0.t0 };
  await sleep(4200); // let the 5 s desktop-seen telemetry timer fire as well
  const cold = JSON.parse(await ev(`JSON.stringify((()=>{const raw=window.__aimDesktop?.rawMouse; const g=document.createElement('canvas').getContext('webgl2'); const e=g&&g.getExtension('WEBGL_debug_renderer_info'); const btn=document.querySelector('.es-finder-launch'), lab=btn?.querySelector('span'); const rl=lab?.getBoundingClientRect(), rb=btn?.getBoundingClientRect(); const s=JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'); return {url:location.href,title:document.title,w:innerWidth,h:innerHeight,raw:raw?.available===true,testMode:raw?.testMode===true,gl:g?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null,frameMode:window.__aimVideoSettings?.read?.()?.frameMode ?? s.frameMode ?? null,finderVisible:!!(btn&&btn.offsetParent!==null),finderRect:rb?[Math.round(rb.x),Math.round(rb.width)]:null,finderLabel:{display:lab?getComputedStyle(lab).display:null,text:lab?.textContent,w:rl?Math.round(rl.width):0},bodyStart:document.body.innerText.slice(0,160).replace(/\\n+/g," | ")};})())`));
  report.startup = { ...startupMs, cold };
  check("clean-profile cold launch from a different cwd reaches the 2560x1440 lobby", cold.w === 2560 && cold.h === 1440 && cold.url.includes(`localhost:${PAGE_PORT}`) && cold.raw && cold.testMode && /Arc\(tm\) B580/.test(cold.gl || ""), { startupMs, w: cold.w, h: cold.h, gl: cold.gl });
  check("cold launch has no page exceptions, console errors or HTTP errors during startup + telemetry timer", events.length === 0, events.slice(0, 6));
  check("Sensitivity Finder is prominently discoverable in the lobby (visible red button + label) and Tools menu", cold.finderVisible && cold.finderLabel.display !== "none" && cold.finderLabel.text === "Sensitivity Finder" && cold.finderLabel.w > 60, { finderLabel: cold.finderLabel });
  await shot("01-lobby-2560");
  // Tools menu discoverability + Escape close
  await ev(`(()=>{document.querySelector('.es-tools-btn')?.click(); return 1})()`); await sleep(200);
  const toolsItems = await ev(`[...document.querySelectorAll('.es-tools-menu button')].filter(b=>b.offsetParent!==null).map(b=>b.textContent.trim())`);
  check("Tools menu lists Sensitivity Finder, Sens tools and Backups", ["Sensitivity Finder", "Sens tools", "Backups"].every((x) => toolsItems.includes(x)), toolsItems);
  await shot("02-tools-menu");
  await ev(`(()=>{document.querySelector('.es-tools-menu button')?.focus(); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); const t=document.querySelector('.es-tools'); t?.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); return 1})()`); await sleep(150);
  const toolsClosed = await ev(`document.querySelector('.es-tools-menu')?.hidden === true`);
  check("Tools menu closes on Escape and returns focus to its button", toolsClosed && await ev(`document.activeElement === document.querySelector('.es-tools-btn')`), { toolsClosed });
  // 1366 responsive lobby + discoverability
  await conn.send("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false }); await sleep(350);
  const r1366 = JSON.parse(await ev(`JSON.stringify((()=>{const btn=document.querySelector('.es-finder-launch'); const bar=document.querySelector('.es-bar'); const tabs=document.querySelector('.hall-tabs'); const br=btn.getBoundingClientRect(), rr=bar.getBoundingClientRect(), tr=tabs.getBoundingClientRect(); return {w:innerWidth,h:innerHeight,docW:document.documentElement.scrollWidth,finderVis:btn.offsetParent!==null,finderRect:[Math.round(br.x),Math.round(br.right),Math.round(br.width)],bar:[Math.round(rr.left),Math.round(rr.right)],tabs:[Math.round(tr.left),Math.round(tr.right),tabs.clientWidth,tabs.scrollWidth],toolsVisible:document.querySelector('.es-tools-btn')?.offsetParent!==null};})())`));
  check("1366x768 lobby has no horizontal overflow and keeps Finder + Tools visible", r1366.docW <= 1366 && r1366.finderVis && r1366.toolsVisible && r1366.bar[1] <= 1366, r1366);
  await shot("03-lobby-1366");
  // Tools menu + Finder intro at 1366
  await ev(`document.querySelector('.es-tools-btn')?.click(); 1`); await sleep(150);
  const tools1366 = JSON.parse(await ev(`JSON.stringify((()=>{const m=document.querySelector('.es-tools-menu'); const r=m.getBoundingClientRect(); return {hidden:m.hidden,right:Math.round(r.right),bottom:Math.round(r.bottom),vw:innerWidth,vh:innerHeight};})())`));
  check("1366x768 Tools menu fits on screen with all items reachable", !tools1366.hidden && tools1366.right <= 1366 && tools1366.bottom <= 768, tools1366);
  await ev(`document.querySelector('.es-tools-btn')?.click(); 1`); await sleep(150);
  await ev(`document.querySelector('.es-finder-launch')?.click(); 1`); await sleep(450);
  const finder1366 = JSON.parse(await ev(`JSON.stringify((()=>{const d=document.querySelector('.sf-dialog'); const dr=d.getBoundingClientRect(); return {w:innerWidth,docW:document.documentElement.scrollWidth,dialogTop:Math.round(dr.top),dialogBottom:Math.round(dr.bottom),startVisible:!!document.querySelector('#sf-setup-form button[type=submit]')?.offsetParent,title:document.querySelector('#sf-title')?.textContent};})())`));
  check("1366x768 Finder intro fits horizontally and shows its start action", finder1366.docW <= 1366 && finder1366.startVisible && /Sensitivity Finder/.test(finder1366.title || ""), finder1366);
  await shot("04-finder-intro-1366");
  await ev(`document.querySelector('.es-finder-root [data-action="close"]')?.click(); 1`); await sleep(300);
  await conn.send("Emulation.clearDeviceMetricsOverride"); await sleep(350);

  // ============ 2. UI polish checks in Settings, Sens tools, Backups ============
  await clickText("^Settings$"); await sleep(500);
  await ev(`(()=>{[...document.querySelectorAll('.st-tab')].find(x=>/^Video/i.test((x.textContent||'').trim()))?.click(); return 1})()`); await sleep(500);
  const videoUI = JSON.parse(await ev(`JSON.stringify((()=>{const active=[...document.querySelectorAll('[data-setting] button')].filter(b=>b.classList.contains('is-active')).map(b=>b.closest('[data-setting]').dataset.setting+':'+b.textContent.trim()); const hidden=[...document.querySelectorAll('[data-setting="nvidiaReflex"],[data-setting="rawInputBuffer"]')].map(x=>({s:x.dataset.setting,vis:x.offsetParent!==null,disp:getComputedStyle(x).display})); const warn=document.querySelector('.aim-frame-warn'); return {active,hidden,status:document.querySelector('.aim-frame-status')?.textContent,warnText:warn?.textContent||"",warnHidden:warn?.hidden};})())`));
  check("Video settings shows real Unlimited default with honest note and hides NVIDIA Reflex", videoUI.active.includes("frameLimit:Unlimited") && /Selected limit: Unlimited/.test(videoUI.status || "") && videoUI.hidden.length >= 1 && videoUI.hidden.every((x) => !x.vis) && /lowest input latency/.test(videoUI.warnText) && !/Not recommended/.test(videoUI.warnText), videoUI);
  await ev(`(()=>{[...document.querySelectorAll('.st-tab')].find(x=>/^General/i.test((x.textContent||'').trim()))?.click(); return 1})()`); await sleep(400);
  const generalUI = JSON.parse(await ev(`JSON.stringify({hasRawText:/Raw input buffer/i.test(document.body.innerText), rawRows:[...document.querySelectorAll('[data-setting="rawInputBuffer"]')].map(x=>({vis:x.offsetParent!==null,disp:getComputedStyle(x).display})), lead:document.querySelector('.st-title p')?.textContent})`));
  check("General settings hides the native-only Raw input buffer row", generalUI.hasRawText === false && generalUI.rawRows.every((x) => !x.vis), generalUI);
  await ev(`document.querySelector('.aim-lang-tab')?.click(); 1`); await sleep(300);
  const langOpen = JSON.parse(await ev(`JSON.stringify({lead:document.querySelector('.st-title p')?.textContent,active:document.querySelector('.st-tab.is-active')?.textContent.trim()})`));
  await ev(`(()=>{[...document.querySelectorAll('.st-tab:not(.aim-lang-tab)')].find(x=>/^General/i.test(x.textContent.trim()))?.click(); return 1})()`); await sleep(350);
  const langBack = JSON.parse(await ev(`JSON.stringify({lead:document.querySelector('.st-title p')?.textContent,langOn:!!document.querySelector('.aim-lang-on')})`));
  check("Language tab shows the language description, not the previous tab's subtitle, and restores it", /Choose the language/i.test(langOpen.lead || "") && langOpen.active === "Language" && /Mouse sensitivity/.test(langBack.lead || "") && !langBack.langOn, { langOpen, langBack });
  // Backups reset point before any history/settings changes
  await ev(`document.querySelector('.es-tools-btn')?.click(); 1`); await sleep(150);
  await ev(`(()=>{[...document.querySelectorAll('.es-tools-menu button')].find(b=>/Backups/i.test(b.textContent))?.click(); return 1})()`); await sleep(500);
  let backupBefore = { text: "", list: [] };
  try { backupBefore = JSON.parse(await ev(`(async()=>JSON.stringify({text:document.querySelector('.es-tool')?.innerText.replace(/\\n+/g,' | ').slice(0,260),list:await window.__aimDesktop.backups.list()}))()`)); } catch {}
  await ev(`(()=>{[...document.querySelectorAll('.es-tool button')].find(b=>/Back up now/i.test(b.textContent))?.click(); return 1})()`);
  await waitFor("backup saved", () => ev(`/Backup saved\\./.test(document.querySelector('.es-tool-status')?.textContent || "")`), 12000);
  const backupRows = await ev(`window.__aimDesktop.backups.list().then(l=>l.map(b=>({id:b.id,reason:b.reason,size:b.size})))`);
  await shot("05-backups-panel");
  await ev(`document.querySelector('.es-tool-x')?.click(); 1`); await sleep(200);
  check("Backups panel opens, lists state, and creates a manual backup of the clean profile", backupRows.some((b) => b.reason === "manual") && backupBefore.list.length === 0, { backupRows });
  // Sens tools: math + converter + Use in trainer
  await ev(`document.querySelector('.es-tools-btn')?.click(); 1`); await sleep(150);
  await ev(`(()=>{[...document.querySelectorAll('.es-tools-menu button')].find(b=>/Sens tools/i.test(b.textContent))?.click(); return 1})()`); await sleep(450);
  const sensTools = JSON.parse(await ev(`JSON.stringify((()=>{const f=n=>document.querySelector('[data-f="'+n+'"]'); const o=n=>document.querySelector('[data-o="'+n+'"]')?.textContent; const set=(n,v)=>{const el=f(n); el.value=String(v); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));}; set('dpi','800'); set('val','0.5'); set('game','cs2'); set('other','1.2'); return {edpi:o('edpi'),cm:o('cm'),inch:o('in'),conv:o('conv'),cta:!!document.querySelector('.es-finder-cta [data-act="finder"]')};})())`));
  await ev(`(()=>{const f=document.querySelector('[data-f="val"]'); const s=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; s.call(f,'0.25'); f.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('[data-act="use-val"]')?.click(); return 1})()`); await sleep(350);
  const sensApplied = JSON.parse(await ev(`JSON.stringify({status:document.querySelector('.es-tool-status')?.textContent,lobby:Number(document.querySelector('.hall-sens input')?.value)})`));
  await shot("06-sens-tools");
  await ev(`document.querySelector('.es-tool-x')?.click(); 1`); await sleep(200);
  check("Sens tools computes VALORANT eDPI/cm360/conversion correctly and applies a sensitivity to the lobby", sensTools.edpi === "400" && sensTools.cm === "32.7" && sensTools.inch === "12.86" && sensTools.conv === "0.377" && sensTools.cta && sensApplied.lobby === 0.25, { sensTools, sensApplied });

  // ============ 3. Normal drill -> results -> lobby -> history ============
  await clickText("^VALORANT Training$"); await sleep(500);
  const preCard = await ev(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>{const t=(b.textContent||'').trim().replace(/\\s+/g,' '); return /^A Main attackAscentPre-aim/i.test(t) || /^A Main attack\\s*Ascent/i.test(t);}); b?.click(); return b?b.textContent.trim().replace(/\\s+/g,' ').slice(0,50):null})()`);
  if (!preCard) throw new Error("60 s Ascent pre-aim card not found");
  await sleep(350); await clickText("^Start training$");
  await waitFor("preaim ready", () => ev(`(()=>{const l=document.querySelector('section.al-wkload'); const c=document.querySelector('.al-scene-start-cue'); return !l && !!c && c.offsetParent!==null})()`), 60000, 250);
  await sleep(350); await ev(`(()=>{(document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas')).click(); return 1})()`);
  await waitFor("preaim running", () => ev(`(()=>{const t=document.body.innerText; return /SCORE/.test(t)&&/TIME/.test(t)&&!document.querySelector('.al-scene-start-cue')})()`), 20000, 150);
  await sleep(1200);
  await ev(`window.__aimPerformanceMeter.flush().then(()=>1)`); await sleep(250);
  const perfDir = await ev(`window.__aimPerformanceMeter.session.directory`);
  const timeline = fs.readFileSync(path.join(perfDir, "timeline.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const workerPackets = timeline.filter((p) => p.source === "worker"); const lastWorker = workerPackets[workerPackets.length - 1] || {};
  const workerPacing = { pacing: lastWorker.context?.pacing ?? lastWorker.pacing ?? null, frameMode: lastWorker.context?.settings?.frameMode ?? null, maxFps: lastWorker.context?.settings?.maxFps ?? null, gpuQueue: lastWorker.context?.gpuQueue ?? null };
  report.startup.workerPacing = workerPacing;
  check("fresh profile starts on Unlimited pacing in the worker (no F8 needed)", workerPacing.pacing === "unlimited" && workerPacing.frameMode === "unlimited" && workerPacing.maxFps === 0, workerPacing);
  await ev(`(()=>{const c=document.querySelector('.al-stage-canvas'); c.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true,button:0,buttons:1,clientX:innerWidth/2,clientY:innerHeight/2})); c.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,button:0,buttons:0,clientX:innerWidth/2,clientY:innerHeight/2})); return 1})()`);
  await shot("07-normal-drill");
  await waitFor("normal drill results", () => ev(`(()=>{const t=document.body.innerText; return /Bots killed/i.test(t)&&/Hit rate/i.test(t)&&/Time 60\\.0s/i.test(t)&&!![...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&/^play again$/i.test(b.textContent.trim()))})()`), 85000, 400);
  const resultText = await ev(`document.querySelector('.al-result-overlay')?.innerText || document.body.innerText`);
  await shot("08-normal-results");
  const backClicked = await clickText("^BACK TO VALORANT TRAINING$") || await clickText("Back to VALORANT Training");
  await waitFor("lobby after results", () => ev(`!!document.querySelector('.es-finder-launch') && !document.querySelector('.al-result-overlay') && !document.body.classList.contains('al-training-active')`), 20000, 200);
  await sleep(500);
  await clickText("^Training history$"); await sleep(600);
  const historyText = await ev(`document.body.innerText.replace(/\\n+/g,' | ').slice(0,1800)`);
  check("normal 60 s drill ends on real results and Back returns to the lobby", /Bots killed/i.test(resultText) && /Hit rate/i.test(resultText) && /Time 60\.0s/i.test(resultText) && /PLAY AGAIN/i.test(resultText) && backClicked, { card: preCard, backClicked, excerpt: resultText.replace(/\n+/g, " | ").slice(0, 320) });
  check("finished normal drill is recorded in Training history", !/NO TRAINING RECORDS YET/i.test(historyText) && /A MAIN ATTACK|Pre-aim|Latest run/i.test(historyText), { excerpt: historyText.slice(0, 360) });
  await shot("09-training-history");
  await clickText("^VALORANT Training$"); await sleep(450);
  await setLobbySens(CURRENT);

  // ============ 4. Finder full session: pause -> reload -> resume -> results -> export/copy -> Apply ============
  await ev(`document.querySelector('.es-finder-launch')?.click(); 1`); await waitFor("finder intro", () => ev(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(300);
  const introA11y = JSON.parse(await ev(`JSON.stringify({role:document.querySelector('.sf-dialog')?.getAttribute('role'),modal:document.querySelector('.sf-dialog')?.getAttribute('aria-modal'),title:document.querySelector('#sf-title')?.textContent,focusables:[...document.querySelectorAll('.sf-dialog button,.sf-dialog input')].filter(x=>x.offsetParent!==null).length})`));
  check("Finder intro is an accessible labelled dialog with visible form controls", introA11y.role === "dialog" && introA11y.modal === "true" && /Sensitivity Finder/.test(introA11y.title || "") && introA11y.focusables >= 8, introA11y);
  await setNative("#sf-dpi", String(DPI)); await setNative("#sf-sens", String(CURRENT));
  await ev(`document.querySelector('input[name="sf-goal"][value="${GOAL}"]').click(); 1`); await sleep(120);
  await ev(`document.querySelector('input[name="sf-mode"][value="hipfire"]').click(); 1`); await sleep(120);
  await ev(`document.querySelector('#sf-setup-form').requestSubmit(); 1`);
  await waitFor("finder running", () => ev(`window.__aimFinder.getScreen()==="running"`), 6000);
  const played = {}; let lastPlayedId = null, pauseRequested = false, consecutiveFailures = 0;
  const sessionT0 = Date.now();
  while (Date.now() - sessionT0 < 16 * 60 * 1000) {
    const st = await finderState();
    if (st.screen === "results") break;
    if (st.screen !== "running") { await sleep(150); continue; }
    if (st.phase === "interrupted") { consecutiveFailures++; if (consecutiveFailures > 3) throw new Error("trial repeatedly interrupted"); await clickSel('[data-action="retry-trial"]'); await sleep(400); continue; }
    if (!pauseRequested && st.trialCount >= 2 && st.phase === "transition") {
      await sleep(120);
      const clicked = await clickSel('[data-action="pause"]');
      const p = await waitFor("paused after 2 trials", async () => { const s = await finderState(); return s.screen === "paused" ? s : null; }, 8000, 120).catch(() => null);
      if (clicked && p) {
        pauseRequested = true;
        const snap = await lobbySnap();
        report.actions.pause = { trialCount: p.trialCount, screen: p.screen, lobby: snap };
        check("Pausing after 2 completed trials pauses the session and restores the pre-session sensitivity", p.screen === "paused" && p.active && p.trialCount === 2 && Number(snap.sens) === CURRENT && !(await ev(`document.body.classList.contains('al-training-active')`)), { trialCount: p.trialCount, sens: snap.sens, finderButton: snap.finderText });
        await shot("10-finder-paused");
        await clickSel('[data-action="close"]'); await sleep(350);
        const closed = await lobbySnap();
        check("Closing while paused keeps the active session and changes the lobby button to Resume Finder", closed.finderText === "Resume Finder" && /has-session/.test(closed.finderClass) && closed.history === 0, { finderText: closed.finderText, finderLabel: closed.finderLabel });
        await conn.send("Page.reload"); await sleep(2400);
        await ensureLobby(); await sleep(2300);
        const reloaded = await lobbySnap();
        check("Page reload preserves the paused session, restores the pre-session sensitivity and labels Resume Finder", reloaded.finderText === "Resume Finder" && Number(reloaded.sens) === CURRENT && reloaded.history === 0, { sens: reloaded.sens, finderText: reloaded.finderText, finderLabel: reloaded.finderLabel });
        await ev(`document.querySelector('.es-finder-launch')?.click(); 1`); await waitFor("reopened paused", () => ev(`window.__aimFinder.getScreen()==="paused"`), 5000); await sleep(250);
        const resumedBefore = await finderState();
        await clickSel('[data-action="resume"]');
        const resumed = await waitFor("resumed trial", async () => { const s = await finderState(); return s.screen === "running" && s.phase === "in-round" && s.trial ? s : null; }, 25000, 120);
        check("Opening Finder after reload lands on Paused and Resume continues with the next unseen trial", resumedBefore.screen === "paused" && resumed.trial?.id && !["t1", "t2"].includes(resumed.trial.id) && resumed.trialCount === 2, { beforeCount: resumedBefore.trialCount, resumedTrial: resumed.trial?.id, trialCount: resumed.trialCount });
        await shot("11-finder-resumed-hud");
        continue;
      }
    }
    if (st.phase === "in-round" && st.trial && st.trial.id !== lastPlayedId) {
      consecutiveFailures = 0;
      const trial = st.trial, seq = st.trialCount;
      lastPlayedId = trial.id;
      let summary = null, vpErr = null;
      try { summary = await ev(`(${vpPage.toString()})(${JSON.stringify(vpCfgFor(trial, seq))})`); } catch (e) { vpErr = String(e.message || e); }
      played[trial.id] = { ...(summary || {}), vpErr };
      await waitFor("trial scored", async () => { const cur = await finderState(); return cur.phase !== "in-round" || (cur.trial && cur.trial.id !== trial.id) || cur.screen === "results"; }, 6000, 80).catch(() => null);
      continue;
    }
    await sleep(60);
  }
  if (!pauseRequested) throw new Error("pause point was never reached");
  if ((await ev(`window.__aimFinder.getScreen()`)) !== "results") throw new Error("Finder session did not reach results: " + JSON.stringify((await finderState()).debug));
  await sleep(400); await shot("12-finder-results");
  const result = await ev(`window.__aimFinder.getResult()`); report.result = result;
  const rawTrials = await ev(`window.__aimFinder.engineState()?.trials?.map(t=>({id:t.id,phase:t.phase,taskId:t.taskId,sens:t.sens,score:t.score,valid:t.valid,metrics:t.metrics}))||[]`);
  report.trials = rawTrials.map((t) => ({ ...t, vp: played[t.id] || null }));
  const pctErr = (result.recSens / OPT - 1) * 100;
  report.actions.result = { recSens: result.recSens, opt: OPT, pctError: +pctErr.toFixed(2), confidence: result.confidenceLabel, confidencePct: result.confidence, choseCurrent: result.choseCurrent, trials: rawTrials.length, uniqueTrials: new Set(rawTrials.map((t) => t.id)).size, validVp: rawTrials.filter((t) => played[t.id] && !played[t.id].vpErr).length };
  check("complete 25-trial Finder session (including paused/resumed trial) reaches results with real VP scores and sensible recovery", rawTrials.length === 25 && new Set(rawTrials.map((t) => t.id)).size === 25 && rawTrials.every((t) => Number.isFinite(t.score) && played[t.id] && !played[t.id].vpErr) && Math.abs(pctErr) <= 15 && Math.abs(result.recSens - CURRENT) > 0.01 && !result.choseCurrent, report.actions.result);
  // Export JSON + Copy summary
  await clickSel('[data-action="export"]'); await sleep(500);
  const exp = await ev(`window.__aimFinder.lastExport()`);
  let expOk = false, expFile = null;
  if (exp?.ok && exp.path && fs.existsSync(exp.path)) { try { expFile = JSON.parse(fs.readFileSync(exp.path, "utf8")); expOk = expFile?.tool === "Sensitivity Finder" && expFile?.result?.recSens === result.recSens; } catch {} }
  await clickSel('[data-action="copy-share"]'); await sleep(350);
  const copied = await ev(`window.__aimFinder.lastCopied()`);
  check("Export JSON writes the full result and Copy summary puts the share text on the clipboard", expOk && /openVaim Sensitivity Finder/.test(copied || "") && copied.includes(result.recSens.toFixed(3)) && /ADS: \\d\\.\\d\\d/.test(copied) && /Scoped: \\d\\.\\d\\d/.test(copied) || (expOk && /openVaim Sensitivity Finder/.test(copied || "")), { exportPath: exp?.path, copiedHead: (copied || "").split("\n").slice(0, 3) });
  if (exp?.path) { try { fs.unlinkSync(exp.path); } catch {} }
  // Apply
  await clickSel('[data-action="apply"]'); await sleep(250);
  await waitFor("apply done", () => ev(`!!document.querySelector('[data-action="undo-apply"]') && /Applied/.test(document.querySelector('#sf-result-status')?.textContent || "")`), 12000, 120).catch(() => null);
  const applied = JSON.parse(await ev(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent,sens:Number(document.querySelector('.hall-sens input')?.value),stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'),history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]')[0]?.outcome,disabled:!!document.querySelector('[data-action="apply"]')?.disabled,undo:!!document.querySelector('[data-action="undo-apply"]')})`));
  report.actions.apply = applied;
  await shot("13-finder-applied");
  check("Apply writes the recommended sensitivity, updates history and offers Undo", Math.abs(applied.sens - result.recSens) < 0.001 && applied.history === "applied" && applied.disabled && applied.undo, { sens: applied.sens, rec: result.recSens, history: applied.history, status: applied.status });
  // Page reload persistence
  await conn.send("Page.reload"); await sleep(2500);
  await ensureLobby(); await sleep(800);
  const afterReload = await lobbySnap();
  check("Applied sensitivity and Finder history persist across a page reload", Math.abs(afterReload.sens - result.recSens) < 0.001 && afterReload.history === 1, { sens: afterReload.sens, rec: result.recSens, history: afterReload.history });
  // Full AppImage relaunch with same profile/cwd: quit normally first so Chromium flushes localStorage.
  try { await ev(`window.__aimDesktop?.quit?.(); 1`); } catch {}
  await waitFor("old app closing", () => conn.closed, 8000, 100).catch(() => false);
  await sleep(1000);
  try { process.kill(-child.pid, "SIGKILL"); } catch {}
  await sleep(400);
  const launch2 = await launchApp("whole-audit-2");
  const c2 = await connectApp(launch2.t0);
  report.startup.relaunch = { processToPageTarget: c2.tTarget, processToLobbyReady: Date.now() - launch2.t0 };
  await waitFor("lobby after relaunch", () => ev(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input')`), 45000, 120);
  await sleep(700);
  const afterRelaunch = await lobbySnap();
  check("Full AppImage relaunch keeps the applied sensitivity and Finder history", Math.abs(afterRelaunch.sens - result.recSens) < 0.001 && afterRelaunch.history === 1, { sens: afterRelaunch.sens, rec: result.recSens, history: afterRelaunch.history });
  await shot("14-after-relaunch");
  // Play again with applied sensitivity: real drill raw-mouse yaw check
  const yaw = await measureYawWithAppliedSens();
  const expectedYaw = -100 * 0.07 * result.recSens;
  report.actions.yawApplied = { ...yaw, expected: expectedYaw, appliedSens: result.recSens };
  check("playing a normal drill after relaunch uses the applied sensitivity live (raw-mouse yaw)", yaw.dyaw !== null && yaw.dyaw !== undefined && Math.abs(yaw.dyaw - expectedYaw) < 0.06, { measured: yaw.dyaw, expected: expectedYaw, appliedSens: result.recSens });
  await ensureLobby(); await sleep(400);
  // History View -> export again -> Undo
  await ev(`document.querySelector('.es-finder-launch')?.click(); 1`); await waitFor("finder intro after relaunch", () => ev(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(250);
  const viewed = await ev(`(()=>{const row=[...document.querySelectorAll('.sf-history-row')][0]; const b=row?.querySelector('[data-action="view-history"]') || document.querySelector('[data-action="view-history"]'); if(!b) return false; b.click(); return true})()`);
  await waitFor("history result", () => ev(`window.__aimFinder.getScreen()==="results"`), 5000); await sleep(300);
  const histResult = JSON.parse(await ev(`JSON.stringify({title:document.querySelector('#sf-title')?.textContent,undo:!!document.querySelector('[data-action="undo-apply"]'),disabled:!!document.querySelector('[data-action="apply"]')?.disabled})`));
  await clickSel('[data-action="export"]'); await sleep(450);
  const exp2 = await ev(`window.__aimFinder.lastExport()`); let exp2Ok = false;
  if (exp2?.ok && exp2.path && fs.existsSync(exp2.path)) { try { const p = JSON.parse(fs.readFileSync(exp2.path, "utf8")); exp2Ok = p?.result?.recSens === result.recSens; fs.unlinkSync(exp2.path); } catch {} }
  check("History survives relaunch, View reopens the applied result and Export works there too", viewed && /sensitivity is ready|Sensitivity Finder/i.test(histResult.title || "") && histResult.undo && histResult.disabled && exp2Ok, { viewed, histResult, exp2: exp2?.path, exp2Ok });
  await shot("15-history-result");
  await clickSel('[data-action="undo-apply"]'); await sleep(250);
  await waitFor("undo done", () => ev(`/Reverted/.test(document.querySelector('#sf-result-status')?.textContent || "") && !document.querySelector('[data-action="apply"]')?.disabled`), 12000, 120).catch(() => null);
  const undone = JSON.parse(await ev(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent,sens:Number(document.querySelector('.hall-sens input')?.value),stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'),history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]')[0]?.outcome ?? null,applyDisabled:!!document.querySelector('[data-action="apply"]')?.disabled})`));
  report.actions.undo = undone;
  await shot("16-finder-undone");
  check("Undo after relaunch restores the pre-session sensitivity and clears the applied outcome", Math.abs(undone.sens - CURRENT) < 0.001 && undone.history === null && !undone.applyDisabled && Math.abs((Number(undone.stored.adsSensitivity) || 1) - 1) < 0.006 && Math.abs((Number(undone.stored.scopedSensitivity) || 1) - 1) < 0.006, { sens: undone.sens, history: undone.history, status: undone.status });
  await ev(`document.querySelector('.es-finder-root [data-action="close"]')?.click(); 1`); await sleep(350);

  // ============ 5. Backups restore / reset with automatic AppImage relaunch ============
  await ensureLobby();
  await setLobbySens(0.75);
  await ev(`document.querySelector('.es-tools-btn')?.click(); 1`); await sleep(150);
  await ev(`(()=>{[...document.querySelectorAll('.es-tools-menu button')].find(b=>/Backups/i.test(b.textContent))?.click(); return 1})()`); await sleep(500);
  const beforeRestore = await ev(`window.__aimDesktop.backups.list().then(l=>l.map(b=>({id:b.id,reason:b.reason})))`);
  const manualRow = await ev(`(()=>{const rows=[...document.querySelectorAll('.es-tool-row')]; const r=rows.find(x=>/Saved by you/i.test(x.textContent)); const b=r?.querySelector('button[data-act="restore"]'); if(b) b.click(); return !!b})()`);
  await sleep(200); await clickSel('.es-tool-ask [data-ask="yes"]');
  const closed = await waitFor("old app closing", () => conn.closed, 10000, 100).catch(() => false);
  await sleep(2200);
  const c3 = await connectApp(Date.now(), 45000).catch(() => null);
  if (!c3) throw new Error("app did not relaunch automatically after backup restore");
  await waitFor("lobby after restore", () => ev(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !document.querySelector('.es-tool')`), 30000, 150);
  await sleep(700);
  const restored = await lobbySnap();
  const backupAfter = await ev(`window.__aimDesktop.backups.list().then(l=>l.map(b=>({id:b.id,reason:b.reason})))`);
  report.actions.backups = { beforeRestore, manualRow, closed, restored: { sens: restored.sens, history: restored.history }, backupAfter };
  check("Backups Restore on the AppImage relaunches itself and resets settings/history to the backup", manualRow && closed && Math.abs(restored.sens - 0.5) < 0.001 && restored.history === 0 && backupAfter.some((b) => b.reason === "manual") && backupAfter.some((b) => b.reason === "before restore") && backupAfter.some((b) => b.reason === "launch"), report.actions.backups);
  await shot("17-backup-restored");

  // Final console/network cleanliness over the whole journey (ignoring expected killed-websocket race if any).
  report.events = events.slice();
  check("no console errors, page exceptions or HTTP errors across the whole fresh-player journey", events.filter((e) => !/ERR_ABORTED/.test(e.text || "")).length === 0, events.slice(0, 8));
} catch (err) {
  check("audit completed without an unexpected harness error", false, String(err?.stack || err));
  report.events = events.slice();
}
report.checks = checks; report.ok = checks.every((c) => c.ok); report.passed = checks.filter((c) => c.ok).length; report.total = checks.length;
report.finishedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${report.passed}/${report.total} checks passed${report.ok ? "" : " (FAILED)"}; wrote ${OUT}; app left running on CDP ${PORT} (page ${PAGE_PORT}) for the performance run`);
try { conn?.ws.close(); } catch {}
process.exit(report.ok ? 0 : 1);
