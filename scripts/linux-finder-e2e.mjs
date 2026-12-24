#!/usr/bin/env node
// Headless end-to-end test for the Sensitivity Finder on the real app / packaged Linux AppImage.
// Drives the real UI and real drill engine over CDP; aims at humanoid bots using the test-only raw
// mouse hook (OPENVAIM_RAW_TEST=1) and the app's own performance capture frames. No OS pointer or
// keyboard is used. Run with the app already launched with --remote-debugging-port:
//   node scripts/linux-finder-e2e.mjs --port 9228 --mode hipfire --audit --actions export,copy,apply,reload-history,keep,back-intro
//   node scripts/linux-finder-e2e.mjs --port 9228 --mode adsScope --actions export,copy,apply,undo,reload-history,keep,back-intro
import fs from "node:fs";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((s) => {
  const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true];
}));
const PORT = Number(args.port || 9228);
const MODE = String(args.mode || "hipfire");
const GOAL = String(args.goal || "experienced");
const SENS = Number(args.sens || 0.5);
const DPI = Number(args.dpi || 800);
const AUDIT = args.audit === true || args.audit === "true";
const ACTIONS = String(args.actions || "").split(",").filter(Boolean);
const TAG = String(args.tag || `${MODE}-${GOAL}`);
const OUT = args.out ? String(args.out) : path.resolve("benchmarks", `linux-finder-e2e-${TAG}.json`);
const SHOTS = args.shots ? String(args.shots) : "";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampInt = (v, a, b) => Math.max(a, Math.min(b, Math.round(v)));
const enc = (s) => JSON.stringify(s);
const log = (...a) => console.log(`[${TAG}]`, ...a);

const report = { when: new Date().toISOString(), port: PORT, tag: TAG, mode: MODE, goal: GOAL, dpi: DPI, sens: SENS, checks: [], actions: [], audit: {}, result: null, trials: [] };
const check = (name, ok, detail) => {
  report.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${TAG}] ${name}${detail === undefined ? "" : ": " + (typeof detail === "string" ? detail : JSON.stringify(detail))}`);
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
const mouse = (type, button, buttons) => send("Input.dispatchMouseEvent", { type, x: 1280, y: 720, button, buttons, clickCount: 1, pointerType: "mouse" });
const rawDelta = (dx, dy) => evaljs(`(()=>{const t=performance.timeOrigin+performance.now(); window.__aimDesktop.rawMouse.testDelta(${Number(dx)},${Number(dy)},t); return t})()`);
const clickSel = (selector) => evaljs(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; el.click(); return true})()`);
const setNativeValue = (selector, value) => evaljs(`(()=>{const el=document.querySelector(${enc(selector)}); if(!el) return false; const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(el, ${enc(String(value))}); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true})()`);
const state = () => evaljs(`(()=>{const f=window.__aimFinder; return {screen:f.getScreen(), phase:f.getPhase(), trial:f.currentTrial(), debug:f.debug(), trialCount:f.engineState()?.trials?.length||0}})()`);
const snap = async () => JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), phase:window.__aimFinder.getPhase(), active:window.__aimFinder.hasActiveSession(), btn:document.querySelector('.es-finder-launch')?.textContent, btnClass:document.querySelector('.es-finder-launch')?.className, sens:document.querySelector('.hall-sens input')?.value, trial:window.__aimFinder.currentTrial(), count:window.__aimFinder.engineState()?.trials?.length, train:document.body.classList.contains('al-training-active'), title:document.querySelector('#sf-title')?.textContent, hist:window.__aimFinder.getHistory().length, notes:window.__aimFinder.debug().notes.slice(-4)})`));

// ---------- performance capture frames ----------
let sessionDir = null, schemaCols = null, schemaDir = null;
const refreshSession = async () => { sessionDir = await evaljs(`window.__aimPerformanceMeter?.session?.directory ?? null`); return sessionDir; };
const flush = async (wait = 110) => { await evaljs(`window.__aimPerformanceMeter.flush().then(()=>1)`); await sleep(wait); };
function lastRunningRow() {
  if (!sessionDir) return null;
  const schemaFile = path.join(sessionDir, "worker-schema.json");
  if (schemaDir !== sessionDir || !schemaCols) { schemaCols = JSON.parse(fs.readFileSync(schemaFile, "utf8")).columns; schemaDir = sessionDir; }
  const raw = fs.readFileSync(path.join(sessionDir, "worker-frames.f64"));
  const n = schemaCols.length;
  if (!n || raw.length < n * 8) return null;
  for (let off = Math.floor(raw.length / (n * 8) - 1) * n * 8; off >= 0; off -= n * 8) {
    const row = {}; for (let c = 0; c < n; c++) row[schemaCols[c]] = raw.readDoubleLE(off + c * 8);
    if (row.running === 1) return row;
  }
  return null;
}
const frameNow = async (wait = 110) => { try { await flush(wait); } catch {} return lastRunningRow(); };
async function currentAdsMult(trial) {
  return evaljs(`(()=>{try{const d=JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'); return Number(${trial.zoomKind === "scope" ? "d.scopedSensitivity" : "d.adsSensitivity"})||1}catch{return 1}})()`);
}

// ---------- lobby / Finder helpers ----------
async function ensureClosed() {
  const s = await evaljs(`window.__aimFinder?.getScreen?.() ?? "closed"`);
  if (s === "closed") return;
  if (s === "intro" || s === "results" || s === "paused") { await clickSel('[data-action="close"]'); await sleep(350); return; }
  // running: end via UI
  await evaljs(`(()=>{const b=[...document.querySelectorAll('[data-action="open-confirm-abort"]')].find(x=>x.offsetParent!==null); b?.click(); return !!b})()`); await sleep(250);
  await clickSel('[data-action="confirm-abort"]');
  await waitFor("intro after end", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 20000);
  await clickSel('[data-action="close"]'); await sleep(300);
}
async function ensureLobby() {
  await waitFor("lobby page", () => evaljs(`!!document.querySelector('.es-finder-launch') && !!document.querySelector('.hall-sens input') && !document.body.classList.contains('al-training-active') && !document.querySelector('.al-result-overlay')`), 20000, 200);
}
async function openFinderFresh() {
  const s = await evaljs(`window.__aimFinder.getScreen()`);
  if (s === "closed") { await clickSel(".es-finder-launch"); await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 5000); }
  else if (s !== "intro") { await ensureClosed(); await waitFor("lobby", () => evaljs(`!!document.querySelector('.es-finder-launch')`), 15000); if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) await clickSel(".es-finder-launch"); await sleep(300); }
  await waitFor("intro visible", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 8000);
  await sleep(200);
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
async function submitForm(mode, goal, sens, dpi) {
  await setNativeValue("#sf-dpi", String(dpi));
  await setNativeValue("#sf-sens", String(sens));
  if ((await evaljs(`document.querySelector('input[name="sf-goal"]:checked')?.value`)) !== goal) { await evaljs(`document.querySelector('input[name="sf-goal"][value="${goal}"]').click()`); await sleep(150); }
  if ((await evaljs(`document.querySelector('input[name="sf-mode"]:checked')?.value`)) !== mode) { await evaljs(`document.querySelector('input[name="sf-mode"][value="${mode}"]').click()`); await sleep(150); }
  await evaljs(`document.querySelector('#sf-setup-form').requestSubmit()`);
  await waitFor("running", () => evaljs(`window.__aimFinder.getScreen()==="running"`), 6000);
}

// ---------- audit: validation, a11y, responsive, keyboard, pause/resume/reload/abort, discard ----------
async function runAudit() {
  log("audit: validation, accessibility, responsive, keyboard");
  await openFinderFresh();
  const a11y = JSON.parse(await evaljs(`JSON.stringify({role:document.querySelector('.sf-dialog').getAttribute('role'), modal:document.querySelector('.sf-dialog').getAttribute('aria-modal'), title:document.querySelector('#sf-title')?.textContent, focusables:[...document.querySelectorAll('.sf-dialog input[name="sf-goal"],.sf-dialog input[name="sf-mode"]')].filter(x=>x.offsetParent!==null).length})`));
  const a11yOk = check("dialog has role=dialog, aria-modal=true, labelled title", a11y.role === "dialog" && a11y.modal === "true" && /Sensitivity Finder/.test(a11y.title), a11y);
  check("radio choices are keyboard-focusable (not display:none)", a11y.focusables >= 2, a11y.focusables);
  // validation
  await setNativeValue("#sf-dpi", "50"); await setNativeValue("#sf-sens", "9");
  await evaljs(`document.querySelector('#sf-setup-form').requestSubmit()`); await sleep(200);
  const val = JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), dpiErr:document.querySelector('#sf-dpi-err')?.textContent, sensErr:document.querySelector('#sf-sens-err')?.textContent, invalid:[document.querySelector('#sf-dpi')?.getAttribute('aria-invalid'), document.querySelector('#sf-sens')?.getAttribute('aria-invalid')], focused:document.activeElement?.id})`));
  check("invalid DPI/sensitivity are blocked with accessible errors", val.screen === "intro" && /100 and 32000/.test(val.dpiErr || "") && /0\.05 and 2\.0/.test(val.sensErr || "") && val.invalid.every((v) => v === "true"), val);
  await setNativeValue("#sf-dpi", String(DPI)); await setNativeValue("#sf-sens", String(SENS));
  // responsive intro
  const responsive = [];
  for (const [w, h] of [[1366, 768], [1024, 768], [1920, 1080], [2560, 1440]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(250);
    const r = JSON.parse(await evaljs(`JSON.stringify({w:innerWidth, h:innerHeight, docW:document.documentElement.scrollWidth, dialogW:document.querySelector('.sf-dialog').scrollWidth, clientW:document.querySelector('.sf-dialog').clientWidth, start:!!document.querySelector('#sf-setup-form button[type=submit]')?.offsetParent})`));
    responsive.push({ size: `${w}x${h}`, ...r });
    if (w === 1366 && h === 768) await shot("intro-1366x768");
    if (w === 1024 && h === 768) await shot("intro-1024x768");
  }
  await send("Emulation.clearDeviceMetricsOverride"); await sleep(250);
  check("intro layout has no horizontal overflow at 2560x1440, 1920x1080, 1366x768, 1024x768", responsive.every((r) => r.docW <= r.w + 1 && r.dialogW <= r.clientW + 1 && r.start), responsive);
  // keyboard focus trap + Escape
  await evaljs(`(()=>{const d=document.querySelector('.sf-dialog'); window.__fl=[...d.querySelectorAll('button:not([disabled]), input:not([disabled]), select, textarea, a[href], summary, [tabindex]:not([tabindex="-1"])')].filter(el=>el.offsetParent!==null); window.__fl.at(-1).focus(); return 1})()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 }); await sleep(120);
  const wrap = await evaljs(`document.activeElement===window.__fl[0]`);
  check("keyboard focus trap wraps Tab inside the dialog", wrap, await evaljs(`document.activeElement?.getAttribute('aria-label') || document.activeElement?.textContent?.trim().slice(0,30)`));
  // radio arrow keys
  await evaljs(`document.querySelector('input[name="sf-goal"][value="experienced"]').focus(); 1`);
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37, nativeVirtualKeyCode: 37 });
  await sleep(250);
  const goalAfter = await evaljs(`document.querySelector('input[name="sf-goal"]:checked')?.value`);
  check("radio choices change with arrow keys and keep focus", goalAfter === "novice" && (await evaljs(`document.activeElement?.name === "sf-goal"`)), goalAfter);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 }); await sleep(200);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }); await sleep(300);
  check("Escape closes the intro dialog", (await evaljs(`window.__aimFinder.getScreen()`)) === "closed" && (await evaljs(`document.querySelector('#es-finder-root').hidden`)), null);
  // Tools menu + Sens tools CTA
  await evaljs(`document.querySelector('.es-tools-btn').click()`); await sleep(200);
  const toolsMenu = await evaljs(`[...document.querySelectorAll('.es-tools-menu button')].map(b=>b.textContent.trim())`);
  await evaljs(`(()=>{const b=[...document.querySelectorAll('.es-tools-menu button')].find(x=>/sens tools/i.test(x.textContent)); b?.click(); return !!b})()`); await sleep(300);
  const cta = await evaljs(`!!document.querySelector('.es-finder-cta [data-act="finder"]')`);
  if (cta) await clickSel('.es-finder-cta [data-act="finder"]'); await sleep(350);
  check("Tools menu and Sens tools both open Sensitivity Finder", toolsMenu.includes("Sensitivity Finder") && cta && (await evaljs(`window.__aimFinder.getScreen()`)) === "intro", { toolsMenu, cta });
  report.audit.a11y = a11y; report.audit.validation = val; report.audit.responsiveIntro = responsive;

  log("audit: pause -> close -> reload -> resume -> end");
  await submitForm("hipfire", "experienced", SENS, DPI);
  // With invalid-trial rejection, a zero-shot warm-up is (correctly) interrupted rather than
  // scored. Fire one real test-harness shot mid-round so the warm-up scores as a valid trial and
  // the audit can pause during the transition as before.
  await waitFor("warmup in round", async () => { const s = await state(); return s.screen === "running" && s.phase === "in-round" && s.trial?.id === "t1"; }, 35000, 150);
  await mouse("mousePressed", "left", 1); await sleep(45); await mouse("mouseReleased", "left", 0);
  await waitFor("transition after warmup", async () => (await state()).phase === "transition", 35000, 150);
  await shot("hud-transition");
  await clickSel('[data-action="pause"]');
  await waitFor("paused", async () => (await state()).screen === "paused", 20000);
  const pausedSnap = await snap();
  check("Pause during transition enters paused state, keeps session, restores original sens", pausedSnap.screen === "paused" && pausedSnap.active && Number(pausedSnap.sens) === SENS && pausedSnap.count === 1 && !pausedSnap.train, { screen: pausedSnap.screen, active: pausedSnap.active, sens: pausedSnap.sens, count: pausedSnap.count });
  await shot("paused");
  await clickSel('[data-action="close"]'); await sleep(500);
  const closedSnap = await snap();
  check("Closing while paused keeps active session and shows Resume Finder", closedSnap.screen === "closed" && closedSnap.active && closedSnap.btn === "Resume Finder" && /has-session/.test(closedSnap.btnClass), { btn: closedSnap.btn });
  await send("Page.reload"); await sleep(2400);
  await ensureLobby(); await sleep(2200);
  const afterReload = await snap();
  check("After page reload the paused session survives, sens is restored, button says Resume Finder", afterReload.active && afterReload.btn === "Resume Finder" && Number(afterReload.sens) === SENS && afterReload.hist === 0, { btn: afterReload.btn, sens: afterReload.sens, hist: afterReload.hist });
  await clickSel(".es-finder-launch"); await sleep(450);
  const openedPaused = await snap();
  check("Opening Finder with a saved paused session lands on the paused screen", openedPaused.screen === "paused", openedPaused.screen);
  await clickSel('[data-action="resume"]');
  await waitFor("resumed in round trial 2", async () => { const s = await snap(); return s.screen === "running" && s.phase === "in-round" && s.trial?.id === "t2"; }, 35000, 150);
  const resumed = await snap();
  check("Resume continues at trial 2 with the trial's blind sensitivity and does not repeat trial 1", resumed.trial?.id === "t2" && Math.abs(Number(resumed.sens) - Number(resumed.trial.sens)) < 0.001 && resumed.count === 1, { trial: resumed.trial?.id, sens: resumed.sens, trialSens: resumed.trial?.sens, count: resumed.count });
  await shot("hud-in-round");
  await evaljs(`(()=>{const b=[...document.querySelectorAll('[data-action="open-confirm-abort"]')].find(x=>x.offsetParent!==null); b?.click(); return !!b})()`); await sleep(250);
  const confirmShown = await evaljs(`!!document.querySelector('[data-action="confirm-abort"]')`);
  await clickSel('[data-action="confirm-abort"]'); await sleep(300);
  await waitFor("intro after end session", async () => (await state()).screen === "intro", 20000);
  const aborted = await snap();
  check("End session (even mid-round) returns to intro, clears active session, restores sens, keeps history clean", confirmShown && aborted.screen === "intro" && !aborted.active && Number(aborted.sens) === SENS && aborted.hist === 0 && !aborted.train, { confirmShown, active: aborted.active, sens: aborted.sens, hist: aborted.hist });
  report.audit.pauseResumeAbort = { pausedSnap, afterReload, resumed, aborted };

  log("audit: reload mid-round -> resume banner -> discard");
  await submitForm("hipfire", "experienced", SENS, DPI);
  await waitFor("in round", async () => (await state()).phase === "in-round", 35000, 200);
  await send("Page.reload"); await sleep(2400);
  await ensureLobby(); await sleep(2300);
  const leftover = await snap();
  check("Reload mid-round leaves active session, restores original sens, shows Resume Finder", leftover.active && Number(leftover.sens) === SENS && leftover.btn === "Resume Finder", { active: leftover.active, sens: leftover.sens, btn: leftover.btn });
  await clickSel(".es-finder-launch"); await sleep(400);
  const banner = JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), banner:!!document.querySelector('.sf-banner-resume'), startDisabled:!!document.querySelector('#sf-setup-form button[type=submit]')?.disabled})`));
  await clickSel('[data-action="discard"]'); await sleep(150); await clickSel('[data-action="confirm-discard"]'); await sleep(900);
  const discarded = await snap();
  check("Intro shows Resume banner for a mid-round reload; Discard clears it and restores sens", banner.screen === "intro" && banner.banner && banner.startDisabled && !discarded.active && Number(discarded.sens) === SENS && discarded.btn === "Sensitivity Finder", { banner, discarded: { active: discarded.active, sens: discarded.sens, btn: discarded.btn } });
  report.audit.reloadDiscard = { leftover, banner, discarded };

  log("audit: blank trial rejected -> retry -> focus-loss auto-pause -> resume same trial");
  await submitForm("hipfire", "experienced", SENS, DPI);
  await waitFor("blank trial running", async () => { const s = await state(); return s.screen === "running" && s.phase === "in-round" && s.trial?.id === "t1"; }, 35000, 150);
  await waitFor("blank trial rejected", async () => { const s = await state(); return s.screen === "running" && s.phase === "interrupted"; }, 25000, 150);
  const blank = await snap();
  const blankDetail = {
    ...blank, retry: await evaljs(`!!document.querySelector('[data-action="retry-trial"]')`),
    message: await evaljs(`document.querySelector('.sf-transition-title')?.textContent || ''`),
    trials: await evaljs(`window.__aimFinder.engineState()?.trials?.length || 0`),
  };
  check("blank/zero-shot trial is rejected without entering the fit and offers Retry for the same trial", blankDetail.phase === "interrupted" && blankDetail.count === 0 && blankDetail.trial?.id === "t1" && blankDetail.retry && /No valid result/i.test(blankDetail.message), { phase: blankDetail.phase, count: blankDetail.count, trial: blankDetail.trial?.id, retry: blankDetail.retry, message: blankDetail.message });
  await clickSel('[data-action="retry-trial"]');
  await waitFor("retry same trial running", async () => { const s = await state(); return s.screen === "running" && s.phase === "in-round" && s.trial?.id === "t1"; }, 35000, 150);
  const retried = await snap();
  check("Retry re-enters the same pending trial without consuming it", retried.trial?.id === "t1" && retried.count === 0 && Math.abs(Number(retried.sens) - Number(retried.trial.sens)) < 0.001, { trial: retried.trial?.id, count: retried.count, sens: retried.sens });
  await evaljs(`window.dispatchEvent(new Event("blur")); 1`);
  await waitFor("auto paused after focus loss", async () => (await state()).screen === "paused", 20000, 150);
  const autoPaused = await snap();
  const autoLead = await evaljs(`document.querySelector('.sf-paused .sf-lead')?.textContent || ''`);
  check("Losing focus mid-trial auto-pauses safely without scoring/consuming the trial and restores original sens", autoPaused.screen === "paused" && autoPaused.count === 0 && Number(autoPaused.sens) === SENS && !autoPaused.train && /Paused automatically/i.test(autoLead), { screen: autoPaused.screen, count: autoPaused.count, sens: autoPaused.sens, lead: autoLead.slice(0, 120) });
  await clickSel('[data-action="resume"]');
  await waitFor("resume same trial after auto-pause", async () => { const s = await state(); return s.screen === "running" && s.phase === "in-round" && s.trial?.id === "t1"; }, 35000, 150);
  const resumedSame = await snap();
  check("Resume after auto-pause re-enters the same trial with blind sensitivity restored", resumedSame.trial?.id === "t1" && resumedSame.count === 0 && Math.abs(Number(resumedSame.sens) - Number(resumedSame.trial.sens)) < 0.001, { trial: resumedSame.trial?.id, count: resumedSame.count, sens: resumedSame.sens, trialSens: resumedSame.trial?.sens });
  await evaljs(`(()=>{const b=[...document.querySelectorAll('[data-action="open-confirm-abort"]')].find(x=>x.offsetParent!==null); b?.click(); return !!b})()`); await sleep(250);
  await clickSel('[data-action="confirm-abort"]'); await sleep(300);
  await waitFor("intro after auto-pause audit", async () => (await state()).screen === "intro", 20000);
  report.audit.autoPause = { blankDetail, retried, autoPaused, resumedSame };
  await clickSel('[data-action="close"]'); await sleep(300);
  return a11yOk;
}

// ---------- audit: synthetic ADS/scoped Apply -> live worker yaw -> undo ----------
async function measureAdsYaw() {
  await evaljs(`window.__aimFinder.close(); 1`); await sleep(300);
  await ensureLobby();
  const clicked = await evaljs(`(()=>{const b=document.querySelector('.al-wk-card[data-share-code="ffce02c420de486b"] .al-wk-split-go'); b?.click(); return !!b})()`);
  if (!clicked) return null;
  await waitFor("ADS cue", () => evaljs(`(()=>{const c=document.querySelector('.al-scene-start-cue'); return c&&c.offsetParent!==null&&!document.querySelector('section.al-wkload')})()`), 20000, 150);
  await evaljs(`(()=>{const b=document.querySelector('.al-scene-start')||document.querySelector('.al-stage-canvas'); b?.click(); return !!b})()`);
  await waitFor("ADS raw lock", () => evaljs(`globalThis.__aimRawDebug?.rawLocked===true`), 12000, 120);
  await sleep(450);
  await evaljs(`(()=>{const c=document.querySelector('.al-stage-canvas'); const init={bubbles:true,cancelable:true,button:2,buttons:2,clientX:innerWidth/2,clientY:innerHeight/2}; c.dispatchEvent(new MouseEvent('mousedown',init)); c.dispatchEvent(new MouseEvent('mouseup',{...init,buttons:0})); return 1})()`);
  await sleep(650);
  await refreshSession();
  const a = await frameNow(120);
  await rawDelta(100, 0); await sleep(260);
  const b = await frameNow(120);
  const dyaw = a && b ? ((Number(b.cameraYawDeg) - Number(a.cameraYawDeg) + 540) % 360) - 180 : null;
  await evaljs(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',keyCode:27,which:27,bubbles:true})); 1`); await sleep(400);
  await evaljs(`(()=>{const b=document.querySelector('.al-pause-act.is-exit'); b?.click(); return !!b})()`); await sleep(750);
  return dyaw;
}
async function runAdsApplyAudit(baseResult) {
  log("audit: synthetic ADS/scope Apply writes live worker settings, Undo restores");
  if (!baseResult) return;
  await ensureClosed(); await ensureLobby(); await sleep(250);
  const beforeSens = Number(await evaljs(`document.querySelector('.hall-sens input')?.value`)) || SENS;
  const beforeDispRaw = await evaljs(`(()=>{try{const d=JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'); return JSON.stringify({ads:Number(d.adsSensitivity)||1, scoped:Number(d.scopedSensitivity)||1})}catch{return '{"ads":1,"scoped":1}'}})()`);
  const beforeDisp = JSON.parse(beforeDispRaw);
  const fake = JSON.parse(JSON.stringify(baseResult));
  fake.sessionId = "audit-ads-apply-" + Date.now();
  fake.mode = "adsScope"; fake.recSens = 0.75; fake.currentSens = 0.4; fake.choseCurrent = false;
  fake.ads = { ...(fake.ads || {}), multiplier: 0.8, defaulted: false, margin: 8, note: "Audit fixture: ADS 0.8 chosen." };
  fake.scoped = { ...(fake.scoped || {}), multiplier: 1.2, defaulted: false, margin: 9, note: "Audit fixture: Scoped 1.2 chosen." };
  await evaljs(`(()=>{const h=JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').filter(x=>x.sessionId!==${enc(fake.sessionId)}); h.unshift(${JSON.stringify(fake)}); localStorage.setItem('es-sens-finder-history-v1', JSON.stringify(h)); return 1})()`);
  await send("Page.reload"); await sleep(2400); await ensureLobby(); await sleep(2200);
  if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) await clickSel(".es-finder-launch");
  await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(250);
  await evaljs(`document.querySelector('[data-action="view-history"]').click()`); await sleep(350);
  const viewOk = await evaljs(`window.__aimFinder.getScreen()==="results" && (document.querySelector('[data-action="apply"]')?.textContent || "").includes("hipfire + ADS")`);
  await clickSel('[data-action="apply"]');
  await waitFor("apply done", () => evaljs(`!!document.querySelector('[data-action="undo-apply"]')`), 10000); await sleep(500);
  const applied = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), lobby:!!document.querySelector('.es-ml .es-ml-go'), train:document.body.classList.contains('al-training-active'), hist:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').find(x=>x.sessionId===${enc(fake.sessionId)})?.outcome})`));
  check("Synthetic ADS/scope Apply updates sens + ADS 0.80 + Scoped 1.20 in the game store and returns to lobby", viewOk && Math.abs(applied.sens - 0.75) < 0.001 && Math.abs(applied.stored.adsSensitivity - 0.8) < 0.001 && Math.abs(applied.stored.scopedSensitivity - 1.2) < 0.001 && applied.lobby && !applied.train && applied.hist === "applied", { viewOk, sens: applied.sens, ads: applied.stored.adsSensitivity, scoped: applied.stored.scopedSensitivity, hist: applied.hist, status: applied.status });
  const yaw = await measureAdsYaw();
  const expectedYaw = -100 * 0.07 * 0.75 * 0.8 / 1.5;
  check("Applied ADS 0.80 takes effect live in the worker (Guardian 1.5x yaw per 100 counts)", yaw !== null && Math.abs(yaw - expectedYaw) < 0.06, { measured: yaw, expected: expectedYaw, sens: 0.75, untouchedOne: -100 * 0.07 * 0.75 / 1.5 });
  // reopen, view fake history, undo apply
  if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) await clickSel(".es-finder-launch");
  await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(250);
  await evaljs(`document.querySelector('[data-action="view-history"]').click()`); await sleep(300);
  const undoBtn = await evaljs(`!!document.querySelector('[data-action="undo-apply"]')`);
  if (undoBtn) { await clickSel('[data-action="undo-apply"]'); await sleep(1600); }
  let undone = null;
  if (undoBtn) undone = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), lobby:!!document.querySelector('.es-ml .es-ml-go'), hist:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').find(x=>x.sessionId===${enc(fake.sessionId)})?.outcome ?? null})`));
  check("Undo apply restores the previous sensitivity and ADS/Scoped multipliers live", !!undone && Math.abs(undone.sens - beforeSens) < 0.001 && Math.abs(undone.stored.adsSensitivity - beforeDisp.ads) < 0.001 && Math.abs(undone.stored.scopedSensitivity - beforeDisp.scoped) < 0.001 && undone.lobby && undone.hist === null, { undoBtn, undone });
  report.audit.adsApply = { beforeSens, beforeDisp, applied: { sens: applied.sens, ads: applied.stored.adsSensitivity, scoped: applied.stored.scopedSensitivity, status: applied.status }, yaw: { measured: yaw, expected: expectedYaw }, undone: undone ? { sens: undone.sens, ads: undone.stored.adsSensitivity, scoped: undone.stored.scopedSensitivity, status: undone.status } : null };
  // cleanup the synthetic fixture entry; keep real history
  await clickSel('[data-action="back-intro"]'); await sleep(250);
  await evaljs(`(()=>{const h=JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]').filter(x=>x.sessionId!==${enc(fake.sessionId)}); localStorage.setItem('es-sens-finder-history-v1', JSON.stringify(h)); return 1})()`);
  await send("Page.reload"); await sleep(2300); await ensureLobby(); await sleep(2100);
  await clickSel('[data-action="close"]'); await sleep(300);
}

try {
  await send("Page.enable");
  // Make sure the page starts in the lobby with no overlay or leftover drill/active session.
  await sleep(400);
  const startState = await evaljs(`(()=>({lobby:!!document.querySelector('.al-wk-card[data-share-code]') && !!document.querySelector('.es-finder-launch') && !document.querySelector('.al-result-overlay') && !document.body.classList.contains('al-training-active'), screen:window.__aimFinder?.getScreen?.() ?? 'closed', active:!!window.__aimFinder?.hasActiveSession?.()}))()`).catch(() => null);
  if (!startState || !startState.lobby || startState.screen !== "closed" || startState.active) {
    await send("Page.reload"); await sleep(2600);
    await waitFor("lobby after start reload", () => evaljs(`!!document.querySelector('.al-wk-card[data-share-code]') && !!document.querySelector('.es-finder-launch') && !document.querySelector('.al-result-overlay') && !document.body.classList.contains('al-training-active') && window.__aimFinder?.getScreen?.() === "closed"`), 30000, 250);
    await sleep(600);
  }
  await ensureLobby();

  let auditOk = true;
  if (AUDIT) auditOk = await runAudit();

  // ---------- main full session ----------
  log(`starting full ${MODE}/${GOAL} session at sens=${SENS} dpi=${DPI}`);
  if (await evaljs(`window.__aimFinder.getScreen()==="closed"`)) { await clickSel(".es-finder-launch"); await waitFor("intro", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 6000); await sleep(300); }
  await waitFor("intro visible", () => evaljs(`window.__aimFinder.getScreen()==="intro"`), 8000);
  await discardActiveViaUi();
  await waitFor("intro no active", () => evaljs(`window.__aimFinder.getScreen()==="intro" && !window.__aimFinder.hasActiveSession()`), 8000);
  await sleep(300);
  await shot("intro");
  await submitForm(MODE, GOAL, SENS, DPI);
  const totalExpected = MODE === "adsScope" ? 43 : 25;
  log("session started");

  const t0 = Date.now();
  let lastReported = 0, consecutiveFailures = 0;
  const activeRound = { trialId: null, taskId: null, runningSince: 0 };
  while (Date.now() - t0 < 15 * 60 * 1000) {
    const st = await state();
    if (st.screen === "results") break;
    if (st.screen !== "running") { await sleep(250); continue; }
    if (st.phase === "interrupted") {
      consecutiveFailures++;
      if (consecutiveFailures > 3) throw new Error("Trial repeatedly interrupted: " + st.debug.lastError);
      log("interrupted, retrying:", st.debug.lastError); await clickSel('[data-action="retry-trial"]'); await sleep(600); continue;
    }
    if (st.phase !== "in-round" || !st.trial) {
      if (st.trialCount > lastReported) {
        lastReported = st.trialCount;
        const last = await evaljs(`window.__aimFinder.engineState()?.trials?.slice(-1).map(t=>({id:t.id,phase:t.phase,task:t.taskId,code:t.blindCode,sens:t.sens,score:t.score}))`);
        log(`progress ${st.trialCount}/${totalExpected}`, JSON.stringify(last[0]));
      }
      if (!sessionDir || st.trialCount === 0) await refreshSession();
      await sleep(100); continue;
    }
    consecutiveFailures = 0;
    const trial = st.trial;
    const trialKey = trial.id + ":" + trial.taskId;
    if (activeRound.trialId !== trialKey) {
      activeRound.trialId = trialKey; activeRound.taskId = trial.taskId; activeRound.runningSince = Date.now();
      await refreshSession();
      log(`round ${trial.id} ${trial.phase}/${trial.taskId} code=${trial.blindCode} sens=${trial.sens}${trial.zoom ? " zoom=" + trial.zoomKind + "x" + trial.zoomMultiplier : ""}`);
    }
    const isTracking = trial.taskId === "tracking";
    const isClick = ["flick", "micro", "switching", "ads", "scope"].includes(trial.taskId);
    if (!isClick && !isTracking) { await sleep(150); continue; }
    if (isTracking) {
      await mouse("mousePressed", "left", 1);
      const roundEnd = Date.now() + 15000; let shotTaken = false;
      while (Date.now() < roundEnd) {
        const cur = await state(); if (cur.phase !== "in-round" || cur.trial?.id !== trial.id) break;
        if (!shotTaken) { await shot("hud-tracking"); shotTaken = true; }
        const f = await frameNow(45);
        if (f && f.botId >= 0 && Number.isFinite(f.botScreenX)) {
          const zoom = trial.zoom ? Number(trial.zoomMultiplier || 1) : 1;
          const mult = trial.zoom ? await currentAdsMult(trial) : 1;
          const yawPerCount = 0.07 * trial.sens * (trial.zoom ? mult / zoom : 1);
          const hfov = 103 / zoom, aspect = 2560 / 1440, vfov = 2 * Math.atan(Math.tan(hfov * Math.PI / 360) / aspect);
          const ax = Math.atan(f.botScreenX * Math.tan(hfov * Math.PI / 360)) * 180 / Math.PI;
          const ay = Math.atan(f.botScreenY * Math.tan(vfov / 2)) * 180 / Math.PI;
          const dx = clampInt(Math.round(ax / yawPerCount), -900, 900), dy = clampInt(Math.round(-ay / yawPerCount), -600, 600);
          if (dx || dy) { await rawDelta(dx, dy); await sleep(28); } else await sleep(22);
        } else await sleep(50);
      }
      await mouse("mouseReleased", "left", 0);
    } else {
      const roundEnd = Date.now() + 14000; let lastShot = 0;
      while (Date.now() < roundEnd) {
        const cur = await state(); if (cur.phase !== "in-round" || cur.trial?.id !== trial.id) break;
        if (trial.zoom && Date.now() - activeRound.runningSince < 360) { await sleep(80); continue; }
        if (Date.now() - lastShot > 3500) { lastShot = Date.now(); await shot("hud-" + trial.taskId); }
        const f = await frameNow(100);
        if (!f || !(f.botId >= 0) || !Number.isFinite(f.botScreenX) || !Number.isFinite(f.botScreenY)) { await sleep(50); continue; }
        const onTarget = Math.abs(f.botScreenX) < 0.017 && Math.abs(f.botScreenY) < 0.034;
        if (!onTarget) {
          const zoom = trial.zoom ? Number(trial.zoomMultiplier || 1) : 1;
          const mult = trial.zoom ? await currentAdsMult(trial) : 1;
          const yawPerCount = 0.07 * trial.sens * (trial.zoom ? mult / zoom : 1);
          const hfov = 103 / zoom, aspect = 2560 / 1440, vfov = 2 * Math.atan(Math.tan(hfov * Math.PI / 360) / aspect);
          const ax = Math.atan(f.botScreenX * Math.tan(hfov * Math.PI / 360)) * 180 / Math.PI;
          const ay = Math.atan(f.botScreenY * Math.tan(vfov / 2)) * 180 / Math.PI;
          const dx = clampInt(Math.round(ax / yawPerCount), -1200, 1200), dy = clampInt(Math.round(-ay / yawPerCount), -800, 800);
          if (dx || dy) await rawDelta(dx, dy);
          await sleep(70);
        } else {
          await mouse("mousePressed", "left", 1); await sleep(42); await mouse("mouseReleased", "left", 0); await sleep(95);
        }
      }
      await sleep(60);
    }
    await waitFor("round scored", async () => { const cur = await state(); return cur.phase !== "in-round" && cur.trial?.id !== trial.id; }, 5000, 100).catch(() => null);
  }
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  if ((await evaljs(`window.__aimFinder.getScreen()`)) !== "results") { const st = await state(); throw new Error("Session did not reach results: " + JSON.stringify(st.debug)); }
  log(`reached results in ${elapsed}s`);
  await sleep(500); await shot("results");
  const result = await evaljs(`window.__aimFinder.getResult()`);
  const allTrials = await evaljs(`window.__aimFinder.engineState()?.trials?.map(t=>({id:t.id,phase:t.phase,taskId:t.taskId,blindCode:t.blindCode,sens:t.sens,multiplier:t.multiplier,zoom:t.zoom,zoomKind:t.zoomKind,score:t.score,valid:t.valid,metrics:t.metrics}))||[]`);
  report.result = result; report.trials = allTrials; report.startedAt = new Date(Date.now() - t0).toISOString(); report.sessionSeconds = Number(elapsed);
  log(`result rec=${result.recSens} conf=${result.confidenceLabel}/${result.confidence} imp=${result.improvement.points} (${result.improvement.measured ? "measured" : "model"}) ads=${result.ads?.multiplier} scoped=${result.scoped?.multiplier}`);
  const trialsExpected = MODE === "adsScope" ? 43 : 25;
  check("full session ran the documented number of real-engine trials", allTrials.length === trialsExpected && result.trialCount === trialsExpected, { trials: allTrials.length, expected: trialsExpected });
  check("session finished on the results screen with curve, 4 task rows, task-consistent confirmation and Apply/Keep", result.curve?.points?.length > 40 && result.perTask.length === 4 && Array.isArray(result.confirmation?.taskDeltas) && result.confirmation.taskDeltas.length === 2 && typeof result.confirmation.consistent === "boolean" && !!result.historyComparison && result.historyComparison.goal === GOAL && result.historyComparison.mode === MODE && Array.isArray(result.historyComparison.rows) && (await evaljs(`!!document.querySelector('.sf-curve polyline') && document.querySelectorAll('.sf-task-table tbody tr').length === 4 && /Tasks:/.test(document.querySelector('.sf-confirm-box small')?.textContent || '') && !!document.querySelector('[data-sf-history]') && /Session trend/i.test(document.querySelector('[data-sf-history]')?.innerText || '') && !!document.querySelector('[data-action="apply"]') && !!document.querySelector('[data-action="keep"]')`)) && Number.isFinite(result.recSens) && result.confidence >= 5, { rec: result.recSens, curvePoints: result.curve?.points?.length, perTask: result.perTask.length, confirmation: result.confirmation });
  const diag = result.diagnostics || {};
  const diagUi = JSON.parse(await evaljs(`(()=>{const c=document.querySelector('[data-sf-diagnostics]'); return JSON.stringify({shown:!!c, text:c?.innerText?.slice(0,1600)||'', advice:c?.querySelectorAll('[data-sf-advice]').length||0, tiles:c?.querySelectorAll('.sf-diag-tile').length||0})})()`));
  const dNoise = diag.noise || {}, dHabits = diag.habits || {};
  check("results include coaching diagnostics with true-aim noise separation and honest aim habits", dNoise.trials > 0 && dNoise.trueAimShots > 0 && Number.isFinite(dNoise.trueAimAccuracyPct) && Number.isFinite(dNoise.accuracyPct) && dHabits.clickTrials > 0 && dHabits.overshootPct != null && dHabits.undershootPct != null && Number.isFinite(dHabits.avgFirstSeenErrorDeg) && Number.isFinite(dHabits.avgCorrections) && Number.isFinite(dHabits.avgSettleMs) && dHabits.targetsSeen > 0 && Number.isFinite(dHabits.targetsUnhit) && Number.isFinite(dNoise.downweightedTrials) && diag.components?.click?.trials > 0 && Number.isFinite(diag.components.click.weakestValue) && typeof diag.components.click.weakest === "string" && Array.isArray(diag.advice) && diagUi.shown && /coaching diagnostics/i.test(diagUi.text) && /true-aim accuracy/i.test(diagUi.text) && /noise misses/i.test(diagUi.text) && /score drivers/i.test(diagUi.text) && diagUi.advice === diag.advice.length && diagUi.tiles >= 9, { noise: dNoise, habits: { clickTrials: dHabits.clickTrials, overshootPct: dHabits.overshootPct, undershootPct: dHabits.undershootPct, avgCorrections: dHabits.avgCorrections, avgSettleMs: dHabits.avgSettleMs, avgFirstSeenErrorDeg: dHabits.avgFirstSeenErrorDeg, preAimHoldKills: dHabits.preAimHoldKills, avgPreAimHoldMs: dHabits.avgPreAimHoldMs, centerBiasHDeg: dHabits.centerBiasHDeg, centerBiasVDeg: dHabits.centerBiasVDeg, targetsSeen: dHabits.targetsSeen, targetsKilled: dHabits.targetsKilled, targetsUnhit: dHabits.targetsUnhit }, components: diag.components, advice: diag.advice || [], ui: { shown: diagUi.shown, tiles: diagUi.tiles, advice: diagUi.advice, text: diagUi.text?.slice(0, 320) } });
  if (MODE === "adsScope") {
    const adsTrials = allTrials.filter((t) => t.phase === "ads"), scopeTrials = allTrials.filter((t) => t.phase === "scope");
    check("ADS & scope mode ran 9 ADS + 9 scoped real trials with all multipliers", adsTrials.length === 9 && scopeTrials.length === 9 && adsTrials.every((t) => t.valid) && scopeTrials.every((t) => t.valid) && [0.8, 1, 1.2].every((m) => adsTrials.filter((t) => Math.abs(t.multiplier - m) < 1e-6).length === 3) && [0.8, 1, 1.2].every((m) => scopeTrials.filter((t) => Math.abs(t.multiplier - m) < 1e-6).length === 3), { ads: adsTrials.map((t) => [t.multiplier, t.score]), scope: scopeTrials.map((t) => [t.multiplier, t.score]) });
    const zoomNoiseUi = await evaljs(`!!document.querySelector('[data-sf-zoom-noise]') && /scatter MAD/i.test(document.querySelector('[data-sf-zoom-noise]')?.textContent || '') && document.querySelectorAll('[data-sf-zoom-noise]').length === 2`);
    check("ADS/scope result guidance exposes tested multipliers, effective sens, scatter/noise flags and notes", !!result.ads?.tested?.length && !!result.scoped?.tested?.length && Number.isFinite(result.ads.effective?.guardian) && Number.isFinite(result.scoped.effective?.operatorFirst) && typeof result.ads.note === "string" && Number.isFinite(result.ads.noise) && Number.isFinite(result.scoped.noise) && typeof result.ads.noisy === "boolean" && typeof result.scoped.noisy === "boolean" && Number.isFinite(result.ads.minMargin) && Number.isFinite(result.scoped.minMargin) && typeof result.ads.blockedByNoise === "boolean" && typeof result.scoped.blockedByNoise === "boolean" && result.ads.tested.every((t) => Number.isFinite(t.mad) && Number.isFinite(t.range)) && result.scoped.tested.every((t) => Number.isFinite(t.mad) && Number.isFinite(t.range)) && zoomNoiseUi, { adsMult: result.ads.multiplier, scopedMult: result.scoped.multiplier, adsNoise: result.ads.noise, adsNoisy: result.ads.noisy, adsMinMargin: result.ads.minMargin, adsBlockedByNoise: result.ads.blockedByNoise, scopedNoise: result.scoped.noise, scopedNoisy: result.scoped.noisy, scopedMinMargin: result.scoped.minMargin, scopedBlockedByNoise: result.scoped.blockedByNoise, zoomNoiseUi, adsNote: result.ads.note, scopedNote: result.scoped.note });
  } else {
    check("hipfire-only result leaves ADS/scoped guidance marked untested with effective sens previews", result.ads?.tested?.length === 0 && result.scoped?.tested?.length === 0 && Number.isFinite(result.ads.effective?.guardian) && Number.isFinite(result.scoped.effective?.operatorFirst), { adsMult: result.ads.multiplier, scopedMult: result.scoped.multiplier });
  }
  if (AUDIT) {
    const resp = [];
    for (const [w, h] of [[1366, 768], [1024, 768], [2560, 1440]]) {
      await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }); await sleep(250);
      const r = JSON.parse(await evaljs(`JSON.stringify({w:innerWidth, h:innerHeight, docW:document.documentElement.scrollWidth, dialogW:document.querySelector('.sf-dialog').scrollWidth, clientW:document.querySelector('.sf-dialog').clientWidth, apply:!!document.querySelector('[data-action="apply"]')?.offsetParent})`));
      resp.push({ size: `${w}x${h}`, ...r }); if (w === 1024) await shot("results-1024x768");
    }
    await send("Emulation.clearDeviceMetricsOverride"); await sleep(250);
    check("results layout has no horizontal overflow and keeps Apply visible at 1366x768, 1024x768 and 2560x1440", resp.every((r) => r.docW <= r.w + 1 && r.dialogW <= r.clientW + 1 && r.apply), resp);
    report.audit.responsiveResults = resp;
  }

  // ---------- real button actions on the results screen ----------
  for (const action of ACTIONS) {
    if (action === "export") {
      const ok = await clickSel('[data-action="export"]'); await sleep(500);
      const last = await evaljs(`window.__aimFinder.lastExport()`);
      const status = await evaljs(`document.querySelector('#sf-result-status')?.textContent`);
      let fileOk = false, parsed = null;
      if (last?.ok && last.path && fs.existsSync(last.path)) { try { parsed = JSON.parse(fs.readFileSync(last.path, "utf8")); fileOk = parsed?.result?.recSens === result.recSens && parsed?.tool === "Sensitivity Finder" && parsed?.result?.diagnostics?.habits?.clickTrials === result.diagnostics?.habits?.clickTrials && parsed?.result?.historyComparison?.goal === result.historyComparison?.goal && Array.isArray(parsed?.result?.trials) && parsed.result.trials.every((t) => "noiseFactor" in t && (!t.counted || (t.components && Number.isFinite(t.components.accuracy)))); } catch {} }
      report.actions.push({ action, clicked: ok, result: last, status });
      check("Export JSON writes a readable result file with the full recommendation", ok && !!last?.ok && fileOk, { path: last?.path, status });
      if (last?.path) { try { fs.unlinkSync(last.path); } catch {} }
    } else if (action === "copy") {
      const ok = await clickSel('[data-action="copy-share"]'); await sleep(350);
      const text = await evaljs(`window.__aimFinder.lastCopied()`); const status = await evaljs(`document.querySelector('#sf-result-status')?.textContent`);
      report.actions.push({ action, clicked: ok, text, status });
      check("Copy summary puts the share text (sens, eDPI, confidence, ADS/scoped) on the clipboard", ok && /openVaim Sensitivity Finder/.test(text || "") && text.includes(result.recSens.toFixed(3)) && text.includes("eDPI " + result.edpi) && /ADS: \d\.\d\d/.test(text) && /Scoped: \d\.\d\d/.test(text) && /copied/i.test(status || ""), { status, excerpt: (text || "").split("\n").slice(0, 3) });
    } else if (action === "apply") {
      const ok = await clickSel('[data-action="apply"]'); await sleep(250);
      await waitFor("apply completion", () => evaljs(`!!document.querySelector('[data-action="undo-apply"]') && /Applied/.test(document.querySelector('#sf-result-status')?.textContent || "")`), 12000, 120).catch(() => null);
      await sleep(250);
      const info = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]')[0]?.outcome, disabled:!!document.querySelector('[data-action="apply"]')?.disabled, undo:!!document.querySelector('[data-action="undo-apply"]')})`));
      report.actions.push({ action, ...info });
      const adsOk = result.mode !== "adsScope" || Math.abs((Number(info.stored.adsSensitivity) || 1) - result.ads.multiplier) < 0.006;
      const scopedOk = result.mode !== "adsScope" || Math.abs((Number(info.stored.scopedSensitivity) || 1) - result.scoped.multiplier) < 0.006;
      check("Apply sets the trainer sensitivity to the recommendation (and tested ADS/scope multipliers) with Undo available", ok && Math.abs(info.sens - result.recSens) < 0.001 && info.history === "applied" && info.disabled && info.undo && adsOk && scopedOk, { sens: info.sens, history: info.history, ads: info.stored.adsSensitivity, scoped: info.stored.scopedSensitivity, status: info.status });
      await shot("applied");
    } else if (action === "undo") {
      const ok = await clickSel('[data-action="undo-apply"]'); await sleep(250);
      await waitFor("undo completion", () => evaljs(`/Reverted/.test(document.querySelector('#sf-result-status')?.textContent || "") && !document.querySelector('[data-action="apply"]')?.disabled`), 12000, 120).catch(() => null);
      await sleep(250);
      const info = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]')[0]?.outcome ?? null, applyDisabled:!!document.querySelector('[data-action="apply"]')?.disabled})`));
      report.actions.push({ action, ...info });
      check("Undo apply restores the pre-Apply sensitivity / ADS / Scoped settings", ok && Math.abs(info.sens - SENS) < 0.001 && info.history === null && !info.applyDisabled && Math.abs((Number(info.stored.adsSensitivity) || 1) - 1) < 0.006 && Math.abs((Number(info.stored.scopedSensitivity) || 1) - 1) < 0.006, { sens: info.sens, history: info.history, ads: info.stored.adsSensitivity, scoped: info.stored.scopedSensitivity });
    } else if (action === "keep") {
      const wasApplied = await evaljs(`!!document.querySelector('[data-action="undo-apply"]')`);
      const ok = await clickSel('[data-action="keep"]'); await sleep(300);
      await waitFor("keep completion", () => evaljs(`/Kept/.test(document.querySelector('#sf-result-status')?.textContent || "")`), 12000, 120).catch(() => null);
      await sleep(250);
      const info = JSON.parse(await evaljs(`JSON.stringify({status:document.querySelector('#sf-result-status')?.textContent, sens:Number(document.querySelector('.hall-sens input')?.value), stored:JSON.parse(localStorage.getItem('al-display-settings-v1')||'{}'), history:JSON.parse(localStorage.getItem('es-sens-finder-history-v1')||'[]')[0]?.outcome})`));
      report.actions.push({ action, wasApplied, ...info });
      check("Keep current leaves the original sensitivity active and marks the history entry kept", ok && Math.abs(info.sens - SENS) < 0.001 && info.history === "kept", { sens: info.sens, history: info.history, status: info.status });
      await shot("kept");
    } else if (action === "reload-history") {
      await send("Page.reload"); await sleep(2500);
      await waitFor("lobby after reload", () => evaljs(`!!document.querySelector('.es-finder-launch') && !document.querySelector('#es-finder-root:not([hidden])')`), 20000);
      await sleep(2200);
      await clickSel(".es-finder-launch"); await sleep(450);
      const info = JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), rows:document.querySelectorAll('.sf-history-row').length, history:window.__aimFinder.getHistory().length, outcome:window.__aimFinder.getHistory()[0]?.outcome, label:document.querySelector('.sf-history-row .sf-history-sens')?.textContent, btn:document.querySelector('.es-finder-launch')?.textContent})`));
      await shot("history");
      await clickSel('[data-action="view-history"]'); await sleep(400);
      const viewed = JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), title:document.querySelector('#sf-title')?.textContent, saved:/saved calibration/i.test(document.querySelector('.sf-results')?.innerText || ""), apply:!!document.querySelector('[data-action="apply"]')})`));
      report.actions.push({ action, ...info, viewed });
      check("History and the finished result survive an app reload; View reopens the saved result", info.screen === "intro" && info.rows >= 1 && info.history >= 1 && viewed.screen === "results" && viewed.saved && viewed.apply, { rows: info.rows, outcome: info.outcome, viewed: { saved: viewed.saved, apply: viewed.apply } });
      await shot("history-result");
    } else if (action === "back-intro") {
      await clickSel('[data-action="back-intro"]'); await sleep(300);
      const info = JSON.parse(await evaljs(`JSON.stringify({screen:window.__aimFinder.getScreen(), rows:document.querySelectorAll('.sf-history-row').length})`));
      report.actions.push({ action, ...info });
    }
  }

  if (AUDIT) {
    await runAdsApplyAudit(result);
    // final checks after all actions
    await ensureClosed(); await ensureLobby(); await sleep(300);
    const hist = await evaljs(`window.__aimFinder.getHistory()`);
    report.audit.final = { historyEntries: hist.length, lastOutcome: hist[0]?.outcome ?? null };
    check("real session remained in History after audit cleanup (only the synthetic fixture was removed)", hist.some((h) => h.sessionId === result.sessionId), { entries: hist.length, outcome: hist.find((h) => h.sessionId === result.sessionId)?.outcome });
  } else {
    await ensureClosed();
  }
  report.ok = report.checks.every((c) => c.ok);
  report.passed = report.checks.filter((c) => c.ok).length;
  report.total = report.checks.length;
} catch (err) {
  report.error = String(err?.stack || err);
  check("unexpected error", false, String(err?.message || err));
  report.ok = false; report.passed = report.checks.filter((c) => c.ok).length; report.total = report.checks.length;
}
report.finishedAt = new Date().toISOString();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n[${TAG}] ${report.passed}/${report.total} checks passed${report.ok ? "" : " (FAILED)"}; wrote ${OUT}`);
try { ws.close(); } catch {}
process.exit(report.ok ? 0 : 1);
