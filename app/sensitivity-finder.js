/* Sensitivity Finder — guided, blind-coded calibration UI for openVaim.
 * Drives the real lobby/drill engine: sets blind trial sensitivities, starts the generated
 * Finder scenarios, listens for aim-round-complete, scores with __aimFinderCore, and shows
 * results/apply/keep/history/export. Nothing is written to the player's sensitivity or
 * ADS/scoped settings until the user presses Apply on the results screen.
 */
(function () {
  "use strict";
  const core = window.__aimFinderCore;
  if (!core || window.__aimFinder) return;

  const ACTIVE_KEY = "es-sens-finder-active-v1";
  const HISTORY_KEY = "es-sens-finder-history-v1";
  const PREFS_KEY = "es-sens-finder-prefs-v1";
  const UNDO_KEY = "es-sens-finder-undo-v1";
  const DPI_KEY = "es-mouse-dpi";
  const DISPLAY_KEY = "al-display-settings-v1";
  const SENS_KEY = "al-sensitivity-v1";
  const TEST_MODE = window.__aimDesktop?.rawMouse?.testMode === true;

  // ---------- tiny utilities ----------
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const round3 = (v) => Math.round(Number(v) * 1000) / 1000;
  const fmtSens = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(3) : "–");
  const fmtScore = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(1) : "–");
  const signed = (v, digits = 1) => (Number.isFinite(Number(v)) ? (Number(v) >= 0 ? "+" : "") + Number(v).toFixed(digits) : "–");
  const readJson = (key, fallback) => { try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fallback; } catch { return fallback; } };
  const writeJson = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } };
  function fmtDateTime(iso) {
    const d = new Date(iso || Date.now()); if (Number.isNaN(d.getTime())) return "–";
    try { return d.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); }
    catch { return d.toISOString().slice(0, 16).replace("T", " "); }
  }
  const goalLabel = (id) => (core.GOALS[id] || core.GOALS.experienced).label;
  const modeLabel = (id) => (core.MODES[id] || core.MODES.hipfire).label;
  const scenarioCode = (trial) => {
    const key = trial?.scenario || core.TASKS[trial?.taskId]?.scenario;
    const info = core.SCENARIOS[key] || Object.values(core.SCENARIOS).find((s) => s.short.toLowerCase().includes(String(key || "").toLowerCase()));
    return info?.code || null;
  };

  // ---------- state ----------
  const ui = {
    root: null, dialog: null, content: null, toastEl: null,
    screen: "closed", modal: false, phase: "idle", engine: null, pendingTrial: null,
    result: null, resultSource: "live", resultLive: false,
    applyState: null, lastTrialResult: null, lastError: null,
    token: 0, advanceTimer: null, resultPoll: null, watchdog: null, stuckPoll: null,
    awaitingResult: false, awaitingSince: 0, lastRoundAt: 0, roundHandling: false,
    transitionDelay: 1100, sawRoundRunning: false,
    confirmAbort: false, confirmDiscard: false, confirmClearHistory: false,
    form: null, shouldFocus: false, lastScreen: "closed", prevFocus: null,
    lastExport: null, lastCopied: "", finishedState: null, debug: { lastEvent: "", notes: [] },
    pauseReason: "", toastTimer: null,
  };

  function note(text) { ui.debug.notes.push({ at: Date.now(), text }); if (ui.debug.notes.length > 60) ui.debug.notes.shift(); }

  // ---------- settings / sensitivity helpers ----------
  function getTrainerSens() {
    const input = $(".hall-sens input");
    const typed = parseFloat(input?.value);
    if (typed > 0) return typed;
    try {
      const raw = localStorage.getItem(SENS_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      const n = typeof parsed === "number" ? parsed : Number(parsed?.sensitivity ?? parseFloat(raw));
      if (Number.isFinite(n) && n > 0) return n;
    } catch {}
    return 0.5;
  }
  function setTrainerSens(value) {
    const input = $(".hall-sens input");
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    input.blur();
    return Math.abs(parseFloat(input.value) - Number(value)) < 0.0005;
  }
  async function restoreTrainerSens(value) {
    for (let i = 0; i < 8; i++) {
      if (setTrainerSens(value)) return true;
      await sleep(140);
    }
    try { localStorage.setItem(SENS_KEY, String(Number(value))); } catch {}
    return false;
  }
  function readDisplaySettings() { const d = readJson(DISPLAY_KEY, {}); return d && typeof d === "object" ? d : {}; }
  function readAimMultipliers() {
    const d = readDisplaySettings();
    const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 1; };
    return { ads: num(d.adsSensitivity), scoped: num(d.scopedSensitivity) };
  }
  function setSettingInput(key, value) {
    const inputs = $$(`[data-setting="${key}"] input`);
    const el = inputs.find((x) => x.type === "number") || inputs[0];
    if (!el) return false;
    try {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(el, String(value));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      el.blur();
      return true;
    } catch { return false; }
  }
  // ADS/scoped multipliers live in the game's displaySettings store; writing localStorage alone is not
  // enough for the running worker until restart. When the Settings inputs are not mounted, briefly open
  // the game's Settings tab (under our overlay), change the real inputs so the store + worker update live,
  // then return to VALORANT Training. Falls back to direct storage only if the Settings tab is unavailable.
  async function applyGameSettings(values) {
    const entries = Object.entries(values).filter(([k, v]) => (k === "adsSensitivity" || k === "scopedSensitivity") && Number.isFinite(Number(v)));
    if (!entries.length) return true;
    let switched = false;
    if (!entries.every(([k]) => $(`[data-setting="${k}"] input`))) {
      const settingsTab = $$(".hall-tab").find((b) => /^settings$/i.test((b.textContent || "").trim()));
      if (settingsTab) {
        settingsTab.click(); switched = true;
        await waitFor(() => entries.every(([k]) => $(`[data-setting="${k}"] input`)), 1800, 80);
      }
    }
    for (const [k, v] of entries) {
      if (!setSettingInput(k, v)) {
        try { const d = readDisplaySettings(); d[k] = Number(v); localStorage.setItem(DISPLAY_KEY, JSON.stringify(d)); } catch {}
      }
      await sleep(90);
    }
    if (switched) {
      const trainTab = $$(".hall-tab").find((b) => /^valorant training$/i.test((b.textContent || "").trim()));
      if (trainTab) {
        trainTab.click();
        await sleep(200);
        await waitFor(() => !!$(".hall-sens input") && (!$(".es-ml") || !!$(".es-ml .es-ml-go")), 2500, 100).catch(() => null);
        await sleep(180);
      }
    }
    await sleep(120);
    const stored = readDisplaySettings();
    return entries.every(([k, v]) => Math.abs(Number(stored[k]) - Number(v)) < 0.006);
  }

  function zoomKeyFor(kind) { return kind === "scope" ? "scopedSensitivity" : "adsSensitivity"; }
  function zoomOriginalFor(state, kind) { return Number((kind === "scope" ? state.currentScoped : state.currentAds) ?? 1); }
  async function restoreZoomForState(state) {
    if (!state) return false;
    const cur = readAimMultipliers();
    const updates = {};
    const wantAds = Number(state.currentAds ?? 1), wantScoped = Number(state.currentScoped ?? 1);
    if (Math.abs(wantAds - cur.ads) > 0.005) updates.adsSensitivity = wantAds;
    if (Math.abs(wantScoped - cur.scoped) > 0.005) updates.scopedSensitivity = wantScoped;
    if (!Object.keys(updates).length) return false;
    await applyGameSettings(updates);
    return true;
  }
  async function prepareZoomForTrial(trial) {
    if (!trial || !trial.zoom || !ui.engine) return false;
    if (!Number.isFinite(Number(trial.multiplier))) return false;
    const key = zoomKeyFor(trial.zoomKind);
    const candidate = Number(trial.multiplier);
    // Compare against the live game setting, not the session's original value: a previous blind
    // trial may have left 0.80/1.20 in place, and a 1.00 candidate must still switch it back.
    const cur = readAimMultipliers();
    const curVal = trial.zoomKind === "scope" ? cur.scoped : cur.ads;
    if (Math.abs(curVal - candidate) < 0.005) return false;
    await applyGameSettings({ [key]: candidate });
    return true;
  }

  // ---------- storage ----------
  function loadActive() {
    const a = readJson(ACTIVE_KEY, null);
    if (!a || !a.state) return null;
    try { return { active: a, engine: core.FinderEngine.fromJSON(a.state) }; }
    catch { return null; }
  }
  function saveActive() {
    if (!ui.engine || ui.engine.isFinished()) return;
    writeJson(ACTIVE_KEY, {
      version: 1, state: ui.engine.toJSON(), uiScreen: ui.screen === "paused" ? "paused" : "running",
      savedAt: new Date().toISOString(), pendingTrialId: ui.engine.pendingTrial()?.id || null,
      inRound: !!ui.awaitingResult, phase: ui.phase,
    });
  }
  function clearActive() { try { localStorage.removeItem(ACTIVE_KEY); } catch {} }
  function getHistory() { const h = readJson(HISTORY_KEY, []); return Array.isArray(h) ? h : []; }
  function upsertHistory(result, patch = {}) {
    const list = getHistory();
    const idx = list.findIndex((x) => x && x.sessionId === result.sessionId);
    const entry = { ...(idx >= 0 ? list[idx] : {}), ...result, ...patch };
    if (idx >= 0) list.splice(idx, 1);
    list.unshift(entry);
    writeJson(HISTORY_KEY, list.slice(0, 20));
    return entry;
  }
  function dispatchState() {
    try { window.dispatchEvent(new CustomEvent("aim-finder-state", { detail: { screen: ui.screen, hasActive: !!loadActive() } })); } catch {}
  }

  // ---------- lobby / drill engine helpers ----------
  function lobbyReady() {
    if (document.body.classList.contains("al-training-active")) return false;
    if ($("section.al-wkload")) return false;
    if (window.__aimLobby?.ready?.()) return true;
    return !!$(".es-ml .es-ml-go") || $$("button").some((b) => b.offsetParent !== null && /^start training$/i.test((b.textContent || "").trim()));
  }
  function cueVisible() {
    const cue = $(".al-scene-start-cue");
    if (!cue) return false;
    if (cue.offsetParent === null) return false;
    return !$("section.al-wkload");
  }
  function roundIsRunning() {
    if (!document.body.classList.contains("al-training-active")) return false;
    if (cueVisible() || $("section.al-wkload")) return false;
    const d = globalThis.__aimRawDebug;
    if (d && (d.rawLocked === true || d.isLocked === true)) return true;
    if (document.pointerLockElement) return true;
    const text = document.body.innerText || "";
    if (!/SCORE/.test(text) || !/TIME/.test(text)) return false;
    if ($$("button").some((b) => b.offsetParent !== null && /^resume$/i.test((b.textContent || "").trim()))) return false;
    return document.body.classList.contains("al-training-active");
  }
  function startCard(code) {
    if (!code) return false;
    try { if (window.__aimLobby?.start?.(code)) return true; } catch (err) { note("aimLobby.start failed: " + err); }
    const findBtn = () => $(`.al-wk-card[data-share-code="${code}"] .al-wk-split-go`);
    let btn = findBtn();
    if (!btn) {
      const all = $(".al-wk-slice.is-all"); if (all && !all.classList.contains("is-on")) all.click();
      btn = findBtn();
    }
    if (btn) { btn.click(); return true; }
    return false;
  }
  function clickExitCandidate() {
    const visible = (el) => el && el.offsetParent !== null;
    const byText = (sel, re) => {
      const el = $$(sel).find((b) => visible(b) && re.test(((b.getAttribute("aria-label") || "") + " " + (b.textContent || "")).trim()));
      if (el) { el.click(); return true; }
      return false;
    };
    if (byText(".al-pause-act.is-exit", /exit/i)) return true;
    if (byText(".al-run-actions button", /back to|back to lobby|exit/i)) return true;
    if (byText(".al-result-overlay button", /back to|back to lobby/i)) return true;
    const exit = $(".hall-train-exit");
    if (visible(exit) && !document.querySelector(".al-pause")) { exit.click(); return true; }
    if (byText("button", /^back to lobby$|^back to valorant training$/i)) return true;
    return false;
  }
  function pressEscape() {
    try {
      for (const type of ["keydown", "keyup"]) {
        const ev = new KeyboardEvent(type, { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true });
        window.dispatchEvent(ev);
      }
    } catch {}
  }
  async function leaveRound() {
    if (lobbyReady()) return true;
    let lastClick = 0;
    for (let i = 0; i < 90; i++) {
      const now = Date.now();
      if (now - lastClick > 380) {
        if (clickExitCandidate()) { lastClick = now; note("leaveRound click at attempt " + i); }
        else if (i === 5 || i === 22) {
          // A live round has no lobby/result exit button: open the game's pause menu, which has
          // "Exit training", then click it on the next pass.
          if (roundIsRunning()) { pressEscape(); note("leaveRound pressed Escape at attempt " + i); }
        }
      }
      await sleep(140);
      if (lobbyReady()) return true;
    }
    return lobbyReady();
  }
  async function waitFor(fn, timeoutMs, every = 120, cancel) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (cancel && cancel()) return null;
      try { const v = fn(); if (v) return v; } catch {}
      await sleep(every);
    }
    return null;
  }
  function engageZoom() {
    const canvas = $(".al-stage-canvas") || $(".al-trainer-shell canvas") || $$("canvas").find((c) => c.offsetParent !== null);
    if (!canvas) { note("zoom: canvas not found"); return false; }
    try {
      const init = { bubbles: true, cancelable: true, button: 2, buttons: 2, clientX: innerWidth / 2, clientY: innerHeight / 2 };
      canvas.dispatchEvent(new MouseEvent("mousedown", init));
      canvas.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
      note("zoom dispatched on " + (canvas.className || "canvas"));
      return true;
    } catch (err) { note("zoom dispatch error " + err); return false; }
  }

  // ---------- form ----------
  function defaultForm() {
    const prefs = readJson(PREFS_KEY, {});
    const savedDpi = parseInt(localStorage.getItem(DPI_KEY), 10);
    const dpi = Number.isFinite(savedDpi) && savedDpi >= core.DPI_MIN && savedDpi <= core.DPI_MAX ? savedDpi : (Number.isFinite(Number(prefs.dpi)) ? Number(prefs.dpi) : core.DPI_DEFAULT);
    return {
      dpi: String(dpi), sens: String(round3(getTrainerSens())),
      goal: prefs.goal === "novice" ? "novice" : "experienced",
      mode: prefs.mode === "adsScope" ? "adsScope" : "hipfire",
      errors: {},
    };
  }
  function validateForm() {
    const errors = {};
    const dpi = Number(ui.form.dpi), sens = Number(ui.form.sens);
    if (String(ui.form.dpi).trim() === "" || !core.validateDpi(dpi)) errors.dpi = "Enter a DPI between 100 and 32000.";
    if (String(ui.form.sens).trim() === "" || !core.validateSens(sens)) errors.sens = "Enter a VALORANT sensitivity between 0.05 and 2.0.";
    ui.form.errors = errors;
    return { ok: Object.keys(errors).length === 0, errors, dpi, sens };
  }
  function previewNumbers() {
    const dpi = Number(ui.form.dpi), sens = Number(ui.form.sens);
    const ok = core.validateDpi(dpi) && core.validateSens(sens);
    const mult = readAimMultipliers();
    const vals = ok ? {
      edpi: String(Math.round(sens * dpi * 10) / 10),
      cm: (core.cm360(sens, dpi)).toFixed(1) + " cm",
      counts: String(Math.round(core.counts360(sens))),
      ads: Number(mult.ads).toFixed(2), scoped: Number(mult.scoped).toFixed(2),
    } : { edpi: "–", cm: "–", counts: "–", ads: Number(mult.ads).toFixed(2), scoped: Number(mult.scoped).toFixed(2) };
    const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
    set("#sf-prev-edpi", vals.edpi); set("#sf-prev-cm", vals.cm); set("#sf-prev-counts", vals.counts);
    set("#sf-prev-mult", `ADS ${vals.ads} · Scope ${vals.scoped}`);
    const total = ui.form.mode === "adsScope" ? 43 : 25;
    const totalEl = $("#sf-mode-total"); if (totalEl) totalEl.textContent = `${total} trials · ~${total === 43 ? 12 : 6} min`;
    for (const field of ["dpi", "sens"]) {
      const errEl = $(`#sf-${field}-err`); const input = $(`#sf-${field}`);
      if (errEl) errEl.textContent = ui.form.errors[field] || "";
      if (input) input.setAttribute("aria-invalid", ui.form.errors[field] ? "true" : "false");
    }
  }
  function syncIntroChoices() {
    for (const input of $$('input[name="sf-goal"]')) input.checked = input.value === ui.form.goal;
    for (const input of $$('input[name="sf-mode"]')) input.checked = input.value === ui.form.mode;
    for (const card of $$(".sf-choice")) {
      const input = $("input", card); card.classList.toggle("is-selected", !!input?.checked);
    }
    previewNumbers();
  }

  // ---------- session lifecycle ----------
  function clearTimers() {
    cancelAutoPause();
    if (ui.advanceTimer) { clearTimeout(ui.advanceTimer); ui.advanceTimer = null; }
    if (ui.resultPoll) { clearInterval(ui.resultPoll); ui.resultPoll = null; }
    if (ui.watchdog) { clearTimeout(ui.watchdog); ui.watchdog = null; }
    if (ui.stuckPoll) { clearInterval(ui.stuckPoll); ui.stuckPoll = null; }
  }
  // Real-play safety: losing window focus, hiding the window, or losing pointer lock (Alt-Tab, a
  // notification, Esc pausing the game) during a live trial pauses the Finder instead of letting a
  // partial/blank round score. The pending trial stays in the queue, so Resume re-enters the same
  // trial with sensitivity and ADS/scope settings restored.
  let autoPauseTimer = null;
  function cancelAutoPause() { if (autoPauseTimer) { clearTimeout(autoPauseTimer); autoPauseTimer = null; } }
  function roundResultPending() {
    const last = globalThis.__aimLastRoundComplete;
    return !!((last && last.at && last.at > ui.lastRoundAt) || document.querySelector(".al-result-overlay") || globalThis.__aimRoundPhase === "result");
  }
  function scheduleAutoPause(reason) {
    if (ui.screen !== "running" || !ui.engine || ui.engine.isFinished()) return;
    const midTrial = ui.awaitingResult && (ui.phase === "in-round" || (ui.phase === "waiting" && !ui.sawRoundRunning));
    if (!midTrial) return;
    if (reason === "pointer-lock" && (TEST_MODE || ui.phase !== "in-round" || !ui.sawRoundRunning)) return;
    const token = ui.token;
    cancelAutoPause();
    autoPauseTimer = setTimeout(() => {
      autoPauseTimer = null;
      if (token !== ui.token || ui.screen !== "running" || !ui.awaitingResult) return;
      if (roundResultPending()) return;
      if (reason === "visibility" && !document.hidden) return;
      if (reason === "pointer-lock" && document.pointerLockElement) return;
      note("auto-pause (" + reason + ")");
      ui.pauseReason = reason;
      pauseSession(reason);
    }, 260);
  }
  function cancelRun() {
    clearTimers();
    ui.awaitingResult = false; ui.roundHandling = false; ui.sawRoundRunning = false;
    ui.token++;
    return ui.token;
  }
  function startSession(cfg) {
    const dpi = Number(cfg.dpi), sens = Number(cfg.currentSens);
    if (!core.validateDpi(dpi)) return { ok: false, error: "DPI must be between 100 and 32000." };
    if (!core.validateSens(sens)) return { ok: false, error: "Sensitivity must be between 0.05 and 2.0." };
    const goal = cfg.goal === "novice" ? "novice" : "experienced";
    const mode = cfg.mode === "adsScope" ? "adsScope" : "hipfire";
    const mult = readAimMultipliers();
    let engine;
    try { engine = new core.FinderEngine({ currentSens: sens, dpi, goal, mode, currentAds: mult.ads, currentScoped: mult.scoped }); }
    catch (err) { return { ok: false, error: String(err?.message || err) }; }
    cancelRun();
    ui.engine = engine; ui.screen = "running"; ui.modal = false; ui.phase = "navigating";
    ui.result = null; ui.applyState = null; ui.resultSource = "live"; ui.resultLive = false; ui.finishedState = null;
    ui.pendingTrial = null; ui.lastTrialResult = null; ui.lastError = null; ui.confirmAbort = false; ui.pauseReason = "";
    writeJson(PREFS_KEY, { goal, mode, dpi });
    try { localStorage.setItem(DPI_KEY, String(Math.round(dpi))); } catch {}
    saveActive();
    render(); dispatchState();
    const token = ui.token;
    void beginCurrentTrial(token);
    return { ok: true, sessionId: engine.state.id };
  }
  function resumeSession() {
    const a = loadActive();
    if (!a) { render(); return { ok: false, error: "No paused session to resume." }; }
    cancelRun();
    ui.engine = a.engine; ui.screen = "running"; ui.modal = false; ui.phase = "navigating";
    ui.result = null; ui.applyState = null; ui.resultSource = "live"; ui.resultLive = false;
    ui.pendingTrial = null; ui.lastTrialResult = null; ui.confirmAbort = false; ui.confirmDiscard = false; ui.pauseReason = "";
    if (ui.engine.isFinished()) {
      const rec = ui.engine.recommendation() || ui.engine.state.recommendation;
      if (rec) { void finishSession(rec); return { ok: true, finished: true }; }
      clearActive(); ui.screen = "intro"; ui.modal = true; render(); return { ok: false, error: "The saved session had already finished." };
    }
    saveActive(); render(); dispatchState();
    const token = ui.token;
    void beginCurrentTrial(token);
    return { ok: true, sessionId: ui.engine.state.id };
  }
  function pauseSession(reason = "user") {
    if (!ui.engine || ui.engine.isFinished() || !["running"].includes(ui.screen)) return false;
    const token = cancelRun();
    ui.phase = "pausing"; render();
    void (async () => {
      await leaveRound();
      if (ui.token !== token) return;
      if (ui.engine && !ui.engine.isFinished()) {
        await restoreZoomForState(ui.engine.state);
        await restoreTrainerSens(ui.engine.state.startSens);
      }
      if (ui.token !== token) return;
      if (ui.closeAfterPause) {
        ui.closeAfterPause = false; ui.engine = null; ui.pendingTrial = null; ui.screen = "closed"; ui.modal = false; ui.phase = "idle";
        render(); dispatchState(); return;
      }
      ui.screen = "paused"; ui.modal = true; ui.phase = "paused"; ui.pauseReason = reason; ui.pendingTrial = null;
      ui.shouldFocus = true; saveActive(); render(); dispatchState();
    })();
    return true;
  }
  async function performAbort() {
    const startSens = ui.engine?.state?.startSens;
    const abortState = ui.engine?.state ? JSON.parse(JSON.stringify(ui.engine.state)) : null;
    cancelRun();
    ui.confirmAbort = false; ui.phase = "aborting"; render();
    await leaveRound();
    await restoreZoomForState(abortState);
    if (Number.isFinite(startSens)) await restoreTrainerSens(startSens);
    clearActive();
    ui.engine = null; ui.pendingTrial = null; ui.result = null; ui.resultSource = "live"; ui.resultLive = false;
    ui.screen = "intro"; ui.modal = true; ui.phase = "idle"; ui.applyState = null;
    ui.form = defaultForm(); ui.form.errors = {}; ui.lastError = "Session ended — your original sensitivity was restored.";
    ui.shouldFocus = true; render(); dispatchState();
    return { ok: true };
  }
  function discardActive() {
    const a = loadActive();
    if (a) {
      const s = a.engine?.state?.startSens; if (Number.isFinite(s)) { void restoreTrainerSens(s); }
      if (a.engine?.state) void restoreZoomForState(a.engine.state);
    }
    clearActive(); ui.confirmDiscard = false;
    if (ui.engine && ui.engine.isFinished()) ui.engine = null;
    render(); dispatchState();
  }
  async function finishSession(rec) {
    cancelRun();
    ui.phase = "finishing"; render();
    if (ui.engine) ui.finishedState = ui.engine.toJSON();
    await leaveRound();
    await restoreZoomForState(ui.engine?.state);
    await restoreTrainerSens(rec.currentSens);
    rec.historyComparison = core.buildHistoryComparison(rec, getHistory());
    saveHistoryEntry(rec);
    clearActive();
    ui.engine = null; ui.pendingTrial = null;
    ui.result = rec; ui.resultSource = "live"; ui.resultLive = true; ui.applyState = null;
    ui.screen = "results"; ui.modal = true; ui.phase = "done"; ui.confirmAbort = false;
    ui.shouldFocus = true; render(); dispatchState();
  }
  function saveHistoryEntry(rec, patch = {}) {
    const existing = getHistory().find((x) => x.sessionId === rec.sessionId);
    return upsertHistory(rec, existing ? patch : { outcome: null, ...patch });
  }

  // ---------- trial runner ----------
  async function beginCurrentTrial(token) {
    if (ui.token !== token) return;
    const engine = ui.engine;
    if (!engine) return;
    const trial = engine.nextTrial();
    if (!trial) { const rec = engine.recommendation() || engine.state.recommendation; if (rec) await finishSession(rec); return; }
    ui.pendingTrial = trial;
    ui.phase = "navigating"; ui.lastError = null; ui.awaitingResult = false; ui.roundHandling = false; ui.sawRoundRunning = false;
    ui.lastTrialResult = null;
    render();
    saveActive();
    const alive = () => ui.token === token && ui.screen === "running";
    // 1. Make sure we are in the lobby, then set the blind trial's sensitivity.
    if (!lobbyReady()) { await leaveRound(); if (!alive()) return; }
    const ready = await waitFor(lobbyReady, 12000, 140, () => !alive());
    if (!alive()) return;
    if (!ready) { trialError("Could not return to the lobby. Use Pause or End session to continue."); return; }
    await restoreTrainerSens(trial.sens);
    if (!alive()) return;
    // Blind ADS/scope multiplier check: temporarily set the game's ADS or Scoped multiplier for this
    // trial (hidden from the player) and restore the original before results/pause/abort.
    if (trial.zoom) {
      await prepareZoomForTrial(trial);
      if (!alive()) return;
      if (!(await waitFor(lobbyReady, 4000, 100, () => !alive()))) { /* keep going; startCard may still work */ }
      if (!alive()) return;
    }
    // 2. Start the generated Finder scenario from the lobby.
    const code = scenarioCode(trial);
    if (!code || !startCard(code)) {
      if (!alive()) return;
      trialError("Could not find the Sensitivity Finder drill card. Refresh the lobby and resume the session.");
      return;
    }
    // 3. Wait for the drill's Start cue.
    const cue = await waitFor(cueVisible, TEST_MODE ? 25000 : 180000, 120, () => !alive());
    if (!alive()) return;
    if (!cue) {
      if (TEST_MODE) { trialError("The drill did not become ready to start. Pause and resume the session."); return; }
      // In normal play we keep waiting for a manual click, but still show the HUD.
    }
    ui.phase = "waiting"; render();
    // 4. Start the round. Test mode clicks the cue automatically; real players click the game's Start cue.
    ui.awaitingSince = Date.now();
    ui.awaitingResult = true;
    ui.lastRoundAt = globalThis.__aimLastRoundComplete?.at || 0;
    startResultWatch(token);
    let didClick = false;
    const autoClick = async () => {
      if (!TEST_MODE || didClick || !alive()) return;
      const btn = $(".al-scene-start") || $(".al-stage-canvas");
      if (btn && cueVisible()) { didClick = true; try { btn.click(); } catch (err) { note("start click failed " + err); } }
    };
    if (TEST_MODE) {
      void (async () => {
        while (alive() && ui.awaitingResult && !roundIsRunning()) {
          await autoClick();
          await sleep(220);
        }
      })();
    }
    const running = await waitFor(roundIsRunning, TEST_MODE ? 20000 : 600000, 100, () => !alive() || !ui.awaitingResult);
    if (!alive() || !ui.awaitingResult) return;
    if (!running) { if (ui.phase !== "interrupted") trialError("The round did not start. Pause and resume to retry this trial."); return; }
    ui.sawRoundRunning = true;
    ui.phase = "in-round"; render();
    if (trial.zoom) {
      await sleep(TEST_MODE ? 280 : 500);
      if (!alive()) return;
      engageZoom();
      await sleep(120);
    }
    // 5. Watchdog: if the round disappears without a result, surface a retry card.
    if (ui.stuckPoll) clearInterval(ui.stuckPoll);
    ui.stuckPoll = setInterval(() => {
      if (ui.token !== token || !ui.awaitingResult) return;
      if (!ui.sawRoundRunning) return;
      if (lobbyReady() && !roundIsRunning()) {
        note("round interrupted before result");
        clearInterval(ui.stuckPoll); ui.stuckPoll = null; clearTimeout(ui.watchdog); ui.watchdog = null;
        ui.awaitingResult = false; ui.phase = "interrupted"; ui.roundHandling = false;
        render();
      }
    }, 450);
    const taskDuration = (core.TASKS[trial.taskId]?.duration || 8) * 1000;
    if (ui.watchdog) clearTimeout(ui.watchdog);
    ui.watchdog = setTimeout(() => {
      if (ui.token !== token || !ui.awaitingResult) return;
      note("round watchdog: no result yet");
      if (lobbyReady()) {
        clearInterval(ui.stuckPoll); ui.stuckPoll = null; ui.awaitingResult = false;
        ui.phase = "interrupted"; render();
      }
    }, taskDuration + 25000);
  }
  function trialError(message) {
    ui.lastError = message; ui.phase = "interrupted"; ui.awaitingResult = false;
    if (ui.stuckPoll) { clearInterval(ui.stuckPoll); ui.stuckPoll = null; }
    if (ui.watchdog) { clearTimeout(ui.watchdog); ui.watchdog = null; }
    note("trialError: " + message);
    render();
  }
  function startResultWatch(token) {
    if (ui.resultPoll) clearInterval(ui.resultPoll);
    ui.resultPoll = setInterval(() => {
      if (ui.token !== token || !ui.awaitingResult) return;
      const last = globalThis.__aimLastRoundComplete;
      if (last && last.at && last.at > ui.lastRoundAt && last.args) handleRoundComplete(last);
    }, 180);
  }
  function handleRoundComplete(detail) {
    if (ui.screen !== "running" || !ui.awaitingResult || ui.roundHandling) return;
    if (!ui.pendingTrial || !detail || !detail.args) return;
    const at = Number(detail.at) || Date.now();
    if (ui.lastRoundAt && at <= ui.lastRoundAt) return;
    if (ui.awaitingSince && at < ui.awaitingSince - 800) return;
    cancelAutoPause();
    ui.roundHandling = true; ui.awaitingResult = false; ui.lastRoundAt = at;
    if (ui.resultPoll) { clearInterval(ui.resultPoll); ui.resultPoll = null; }
    if (ui.watchdog) { clearTimeout(ui.watchdog); ui.watchdog = null; }
    if (ui.stuckPoll) { clearInterval(ui.stuckPoll); ui.stuckPoll = null; }
    let saved;
    try { saved = ui.engine.submitTrial(detail.args, { at: new Date(at).toISOString() }); }
    catch (err) {
      note("submitTrial failed: " + err);
      ui.roundHandling = false; ui.phase = "interrupted"; ui.lastError = "Could not score the round: " + String(err?.message || err); render(); return;
    }
    if (saved && saved.invalid) {
      ui.roundHandling = false; ui.lastTrialResult = saved; ui.pendingTrial = ui.engine.pendingTrial();
      ui.phase = "interrupted";
      ui.lastError = "No valid result was recorded for this trial (no shots or no tracking frames). Your progress is unchanged — retry this trial.";
      note("invalid trial rejected: " + (saved.reason || "no payload"));
      saveActive(); render(); return;
    }
    ui.lastTrialResult = saved; ui.pendingTrial = null; ui.phase = "transition"; ui.roundHandling = false;
    saveActive();
    const token = ui.token;
    // Leave the drill's result screen in parallel so the next trial can start immediately.
    void (async () => { await sleep(180); if (ui.token !== token) return; await leaveRound(); })();
    const delay = TEST_MODE ? 620 : 1250;
    ui.transitionDelay = delay;
    ui.advanceTimer = setTimeout(() => { void advanceFromTransition(token); }, delay);
    render();
  }
  async function advanceFromTransition(token) {
    if (ui.token !== token || ui.phase !== "transition") return;
    ui.advanceTimer = null;
    const alive = () => ui.token === token && ui.screen === "running";
    if (!ui.engine) return;
    if (!lobbyReady()) { const ok = await waitFor(lobbyReady, 6000, 140, () => !alive()); if (!alive()) return; if (!ok) { const left = await leaveRound(); if (!alive()) return; if (!left) { trialError("Could not return to the lobby for the next trial."); return; } } }
    if (ui.engine.isFinished()) {
      await restoreZoomForState(ui.engine.state);
      const rec = ui.engine.recommendation() || ui.engine.state.recommendation;
      if (rec) await finishSession(rec); else trialError("The session finished without a recommendation.");
      return;
    }
    const nextTrial = ui.engine.pendingTrial();
    if (!nextTrial || !nextTrial.zoom) await restoreZoomForState(ui.engine.state);
    if (!alive()) return;
    ui.phase = "navigating"; ui.pendingTrial = null; render();
    await beginCurrentTrial(token);
  }
  function retryTrial() {
    if (!ui.engine || ui.screen !== "running") return;
    const token = cancelRun();
    ui.phase = "navigating"; ui.lastError = null; ui.pendingTrial = null;
    render();
    void beginCurrentTrial(token);
  }

  // ---------- apply / keep / export ----------
  function resultStatusText() {
    const r = ui.result; if (!r) return "";
    if (ui.applyState?.status) return ui.applyState.status;
    if (ui.resultSource === "history") {
      if (r.outcome === "applied") return `Applied ${fmtSens(r.recSens)} on ${fmtDateTime(r.appliedAt)}.`;
      if (r.outcome === "kept") return `Kept ${fmtSens(r.currentSens)}${r.keptAt ? " on " + fmtDateTime(r.keptAt) : ""}.`;
      return "Saved result — nothing changes unless you press Apply.";
    }
    return "Nothing has been changed yet — Apply to use this recommendation, or Keep to leave your settings as they are.";
  }
  async function applyCurrent() {
    const result = ui.result; if (!result) return { ok: false, error: "No result to apply." };
    if (ui.applyState?.applied) return { ok: true, already: true };
    const before = { hipSens: getTrainerSens(), ads: readAimMultipliers().ads, scoped: readAimMultipliers().scoped, at: new Date().toISOString(), sessionId: result.sessionId };
    writeJson(UNDO_KEY, before);
    let setSensOk = await restoreTrainerSens(result.recSens);
    let adsChanged = false, scopedChanged = false;
    if (result.mode === "adsScope") {
      const ads = result.ads?.multiplier ?? 1, scoped = result.scoped?.multiplier ?? 1;
      const updates = {};
      if (Math.abs(ads - before.ads) > 0.005) { updates.adsSensitivity = ads; adsChanged = true; }
      if (Math.abs(scoped - before.scoped) > 0.005) { updates.scopedSensitivity = scoped; scopedChanged = true; }
      if (Object.keys(updates).length) await applyGameSettings(updates);
      setSensOk = setTrainerSens(result.recSens) || setSensOk;
    }
    await sleep(70);
    const after = { hipSens: getTrainerSens(), ads: readAimMultipliers().ads, scoped: readAimMultipliers().scoped };
    upsertHistory(result, { outcome: "applied", appliedAt: new Date().toISOString(), appliedSens: result.recSens });
    result.outcome = "applied"; result.appliedAt = new Date().toISOString();
    const changed = [];
    if (adsChanged) changed.push("ADS " + Number(after.ads).toFixed(2));
    if (scopedChanged) changed.push("Scoped " + Number(after.scoped).toFixed(2));
    const status = setSensOk
      ? `Applied ${fmtSens(result.recSens)} to the trainer${changed.length ? " · " + changed.join(" · ") : ""}.`
      : `Could not update the lobby sensitivity input — open the lobby and try Apply again.`;
    ui.applyState = { applied: true, kept: false, before, after, adsChanged, scopedChanged, setSensOk, status };
    ui.resultLive = false;
    render();
    return { ok: setSensOk, before, after, status, adsChanged, scopedChanged };
  }
  async function undoApply(markOutcome = null) {
    const result = ui.result; if (!result) return { ok: false };
    const snap = ui.applyState?.before || readJson(UNDO_KEY, null);
    if (!snap) return { ok: false, error: "No undo snapshot." };
    let ok = await restoreTrainerSens(snap.hipSens);
    if (result.mode === "adsScope") {
      const cur = readAimMultipliers();
      const updates = {};
      if (Number.isFinite(Number(snap.ads)) && Math.abs(Number(snap.ads) - cur.ads) > 0.005) updates.adsSensitivity = Number(snap.ads);
      if (Number.isFinite(Number(snap.scoped)) && Math.abs(Number(snap.scoped) - cur.scoped) > 0.005) updates.scopedSensitivity = Number(snap.scoped);
      if (Object.keys(updates).length) { await applyGameSettings(updates); ok = setTrainerSens(snap.hipSens) || ok; }
    }
    if (markOutcome === "kept") {
      const at = new Date().toISOString();
      upsertHistory(result, { outcome: "kept", keptAt: at });
      result.outcome = "kept"; result.keptAt = at;
      ui.applyState = { applied: false, kept: true, before: null, status: `Kept ${fmtSens(result.currentSens)} — your settings were left unchanged.` };
    } else {
      upsertHistory(result, { outcome: null });
      result.outcome = null;
      ui.applyState = { applied: false, kept: false, before: null, status: `Reverted to ${fmtSens(snap.hipSens)} (the sensitivity before Apply).` };
    }
    render();
    return { ok, restored: readAimMultipliers() };
  }
  async function keepCurrent() {
    const result = ui.result; if (!result) return { ok: false };
    if (ui.applyState?.applied) return undoApply("kept");
    const cur = getTrainerSens();
    if (Math.abs(cur - result.currentSens) > 0.0005) await restoreTrainerSens(result.currentSens);
    const at = new Date().toISOString();
    upsertHistory(result, { outcome: "kept", keptAt: at });
    result.outcome = "kept"; result.keptAt = at;
    ui.applyState = { applied: false, kept: true, before: null, status: `Kept ${fmtSens(result.currentSens)} — your settings were left unchanged.` };
    ui.resultLive = false;
    render();
    return { ok: true };
  }
  function exportPayload(result) {
    return { exportedAt: new Date().toISOString(), app: "openVaim", tool: "Sensitivity Finder", formatVersion: 1, result };
  }
  async function exportCurrentResult() {
    const result = ui.result; if (!result) return { ok: false };
    const text = JSON.stringify(exportPayload(result), null, 2);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const filename = `openvaim-sensitivity-finder-${fmtSens(result.recSens).replace(".", "_")}-${stamp}.json`;
    let res = null;
    try {
      if (window.__aimDesktop?.finder?.export) res = await window.__aimDesktop.finder.export(filename, text);
    } catch (err) { res = { ok: false, error: String(err?.message || err) }; }
    if (!res) {
      try {
        const blob = new Blob([text], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        res = { ok: true, path: filename, download: true };
      } catch (err) { res = { ok: false, error: String(err?.message || err) }; }
    }
    ui.lastExport = res;
    const status = res.ok ? `Exported JSON${res.path ? " → " + res.path : ""}` : `Export failed${res.error ? ": " + res.error : ""}`;
    ui.applyState = { ...(ui.applyState || {}), status };
    render();
    return { ...res, text, filename };
  }
  async function copyShareSummary() {
    const result = ui.result; if (!result) return { ok: false };
    const text = core.formatShareText(result);
    let ok = false;
    try {
      if (window.__aimDesktop?.finder?.copy) ok = await window.__aimDesktop.finder.copy(text);
      else if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement("textarea"); ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); ta.remove();
      } catch { ok = false; }
    }
    ui.lastCopied = text;
    const status = ok ? "Share summary copied to the clipboard." : "Could not copy automatically — open Export JSON instead.";
    ui.applyState = { ...(ui.applyState || {}), status };
    render();
    return { ok, text };
  }
  function viewHistory(sessionId) {
    const entry = getHistory().find((x) => x && x.sessionId === sessionId);
    if (!entry) return;
    const viewed = { ...entry, historyComparison: core.buildHistoryComparison(entry, getHistory()) };
    ui.screen = "results"; ui.modal = true; ui.result = viewed; ui.resultSource = "history"; ui.resultLive = false;
    ui.applyState = entry.outcome === "applied"
      ? { applied: true, before: readJson(UNDO_KEY, null)?.sessionId === entry.sessionId ? readJson(UNDO_KEY, null) : null, status: `Applied ${fmtSens(entry.recSens)}${entry.appliedAt ? " on " + fmtDateTime(entry.appliedAt) : ""}.` }
      : entry.outcome === "kept" ? { applied: false, kept: true, status: `Kept ${fmtSens(entry.currentSens)}${entry.keptAt ? " on " + fmtDateTime(entry.keptAt) : ""}.` } : null;
    ui.shouldFocus = true; render();
  }
  function retestFrom(result, overrides = {}) {
    if (!result) return;
    startSession({ currentSens: overrides.currentSens ?? result.recSens, dpi: result.dpi, goal: result.goal, mode: overrides.mode ?? result.mode });
  }

  // ---------- rendering ----------
  function initDom() {
    if (ui.root) return;
    const root = document.createElement("div");
    root.id = "es-finder-root";
    root.className = "es-finder-root";
    root.hidden = true;
    root.innerHTML = `<div class="sf-scrim" aria-hidden="true"></div>
      <section class="sf-dialog" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="sf-title"><div class="sf-content"></div></section>
      <div class="sf-toast" role="status" aria-live="polite" hidden></div>`;
    document.body.appendChild(root);
    ui.root = root; ui.dialog = $(".sf-dialog", root); ui.content = $(".sf-content", root); ui.toastEl = $(".sf-toast", root);
    root.addEventListener("click", onClick);
    root.addEventListener("input", onInput);
    root.addEventListener("change", onChange);
    root.addEventListener("submit", onSubmit);
    document.addEventListener("keydown", onKeydown, true);
    document.addEventListener("pointerlockchange", () => {
      syncPointerClass();
      if (document.pointerLockElement) cancelAutoPause();
      else scheduleAutoPause("pointer-lock");
    });
    window.addEventListener("blur", () => scheduleAutoPause("focus"));
    window.addEventListener("focus", cancelAutoPause);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) scheduleAutoPause("visibility"); else cancelAutoPause();
    });
    window.addEventListener("aim-round-complete", (ev) => handleRoundComplete(ev.detail));
    window.addEventListener("aim-finder-state", updateLobbyButton);
  }
  function syncPointerClass() {
    if (!ui.root) return;
    ui.root.classList.toggle("is-unlocked", !document.pointerLockElement);
  }
  function showToast(text) {
    if (!ui.toastEl) return;
    ui.toastEl.textContent = text; ui.toastEl.hidden = !text;
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    if (text) ui.toastTimer = setTimeout(() => { ui.toastEl.hidden = true; }, 3800);
  }
  function render() {
    initDom();
    if (ui.screen === "closed") {
      ui.root.hidden = true; ui.root.className = "es-finder-root"; ui.lastScreen = "closed";
      document.body.classList.remove("sf-open");
      return;
    }
    ui.root.hidden = false;
    document.body.classList.add("sf-open");
    const modal = ui.screen !== "running";
    ui.modal = modal;
    const phaseClass = ui.screen === "running" ? `is-hud is-running is-${ui.phase}` : `is-modal is-open is-${ui.screen}`;
    const unlocked = !document.pointerLockElement ? " is-unlocked" : "";
    const transitionLike = ui.phase === "transition" || ui.phase === "interrupted" || ui.phase === "aborting" || ui.phase === "finishing" || ui.phase === "pausing";
    ui.root.className = `es-finder-root ${phaseClass}${unlocked}${transitionLike ? " is-transition" : ""}`;
    ui.dialog.setAttribute("aria-modal", modal ? "true" : "false");
    ui.dialog.setAttribute("role", modal ? "dialog" : "region");
    if (modal) ui.dialog.setAttribute("aria-labelledby", "sf-title");
    else ui.dialog.removeAttribute("aria-labelledby");
    let html = "";
    if (ui.screen === "intro") html = renderIntro();
    else if (ui.screen === "paused") html = renderPaused();
    else if (ui.screen === "running") html = renderRunning();
    else if (ui.screen === "results") html = renderResults();
    ui.content.innerHTML = html;
    if (ui.screen === "intro") previewNumbers();
    if (ui.shouldFocus) {
      ui.shouldFocus = false;
      requestAnimationFrame(() => {
        if (!ui.root || ui.root.hidden) return;
        try {
          if (ui.modal) { ui.dialog.focus({ preventScroll: true }); }
          else { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); syncPointerClass(); }
        } catch {}
      });
    }
    if (ui.lastScreen !== ui.screen) { ui.lastScreen = ui.screen; dispatchState(); }
  }

  function confirmationHtml(kind) {
    const ending = kind === "abort";
    return `<div class="sf-confirm sf-clickable" role="alertdialog" aria-label="${ending ? "End session?" : "Discard saved session?"}">
      <div><b>${ending ? "End this calibration session?" : "Discard the saved session?"}</b>
      <p>${ending ? "Progress in this session will be lost. Your original sensitivity (" + fmtSens(ui.engine?.state?.startSens) + ") will be restored; history from finished sessions is kept." : "The paused session will be deleted and your original sensitivity (" + fmtSens(loadActive()?.engine?.state?.startSens) + ") restored."}</p></div>
      <div class="sf-actions"><button type="button" class="sf-btn sf-btn-danger" data-action="${ending ? "confirm-abort" : "confirm-discard"}">${ending ? "End session" : "Discard session"}</button><button type="button" class="sf-btn" data-action="cancel-confirm">Cancel</button></div>
    </div>`;
  }

  function renderIntro() {
    const activeInfo = loadActive();
    const active = activeInfo?.engine;
    const prog = active ? active.progress() : null;
    const history = getHistory();
    const f = ui.form;
    const activeBanner = active ? `<div class="sf-banner sf-banner-resume">
      <div class="sf-banner-main">
        <span class="sf-pill">Session in progress</span>
        <b>Trial ${Math.min(prog.index, prog.total)} of ${prog.total} · ${esc(prog.phaseLabel)}</b>
        <p>Started ${fmtDateTime(active.state.createdAt)} · ${esc(goalLabel(active.state.goal))} · ${esc(modeLabel(active.state.mode))} · ${active.state.dpi} DPI. Your original sensitivity (${fmtSens(active.state.startSens)}) is restored before resuming.</p>
      </div>
      <div class="sf-banner-actions">
        <button type="button" class="sf-btn sf-btn-primary" data-action="resume">Resume session</button>
        <button type="button" class="sf-btn" data-action="discard">Discard</button>
      </div>
      ${ui.confirmDiscard ? confirmationHtml("discard") : ""}
    </div>` : "";
    const steps = [
      ["01", "Warm-up", "One unscored flick at your current sensitivity to settle in."],
      ["02", "Blind scan", "Four candidates spanning 0.05–2.0, same task pair each, shuffled and coded A–D."],
      ["03", "Adaptive refine", "Three closer candidates around the best bracket on the complementary tasks."],
      ["04", "Fine-tune", "Three points around the fitted peak on your goal tasks."],
      ["05", "Blind confirmation", "Your fitted peak versus your current sensitivity, same tasks, blind codes."],
      ...(f.mode === "adsScope" ? [["06", "ADS & scope check", "Three blind trials each for ADS 0.8 / 1.0 / 1.2 and scope 0.8 / 1.0 / 1.2; median wins, ties keep 1.00."]] : []),
      [f.mode === "adsScope" ? "07" : "06", "Your result", "Curve, confidence range, per-task breakdown and expected improvement. Apply or Keep — your call."],
    ];
    const historyHtml = history.length ? history.map((h) => {
      const label = h.confidenceLabel || "Low";
      const outcome = h.outcome === "applied" ? `<span class="sf-outcome is-applied">Applied</span>` : h.outcome === "kept" ? `<span class="sf-outcome">Kept current</span>` : "";
      return `<article class="sf-history-row">
        <div class="sf-history-main">
          <span class="sf-conf sf-conf-${esc(label.toLowerCase())}">${esc(label)} · ${h.confidence}%</span>
          <b class="sf-history-sens">${fmtSens(h.recSens)}</b>
          <span class="sf-history-from">${h.choseCurrent ? "current kept" : "from " + fmtSens(h.currentSens)}</span>
          ${outcome}
          <span class="sf-history-meta">${esc(goalLabel(h.goal))} · ${esc(modeLabel(h.mode))} · ${h.dpi} DPI · ${fmtDateTime(h.finishedAt || h.createdAt)} · Δ ${signed(h.improvement?.points)} pts</span>
        </div>
        <div class="sf-history-actions sf-clickable">
          <button type="button" class="sf-btn sf-btn-ghost" data-action="view-history" data-id="${esc(h.sessionId)}">View</button>
          <button type="button" class="sf-btn sf-btn-ghost" data-action="retest-history" data-id="${esc(h.sessionId)}">Retest</button>
        </div>
      </article>`;
    }).join("") : `<p class="sf-empty">No saved sessions yet. Your first recommendation will appear here.</p>`;
    return `<div class="sf-screen sf-intro">
      <header class="sf-hero">
        <div class="sf-hero-copy">
          <div class="sf-eyebrow"><span class="sf-dot"></span> Guided blind calibration</div>
          <h1 id="sf-title">Sensitivity <span>Finder</span></h1>
          <p class="sf-lead">Find your VALORANT sensitivity with a guided, blind-coded test. Candidates are shuffled and hidden while you play real aim drills — then an adaptive fit narrows in on your peak.</p>
        </div>
        <div class="sf-hero-badges">
          <span class="sf-badge sf-badge-red">VALORANT · 0.07°/count</span>
          <span class="sf-badge">25–43 trials · ~6–12 min</span>
          <span class="sf-badge">Nothing changes until Apply</span>
        </div>
        <button type="button" class="sf-close sf-clickable" data-action="close" aria-label="Close Sensitivity Finder">✕</button>
      </header>
      ${activeBanner}
      <div class="sf-intro-grid">
        <form class="sf-card sf-setup" id="sf-setup-form" novalidate>
          <h2 class="sf-card-title">1 · Your setup</h2>
          <div class="sf-field-grid">
            <label class="sf-field" for="sf-dpi"><span>Mouse DPI</span>
              <input id="sf-dpi" name="dpi" type="number" inputmode="numeric" min="${core.DPI_MIN}" max="${core.DPI_MAX}" step="50" value="${esc(f.dpi)}" aria-describedby="sf-dpi-help sf-dpi-err">
              <small id="sf-dpi-help">Common: 400, 800, 1600, 3200</small>
              <em class="sf-err" id="sf-dpi-err">${esc(f.errors.dpi || "")}</em>
            </label>
            <label class="sf-field" for="sf-sens"><span>Current VALORANT sensitivity</span>
              <input id="sf-sens" name="sens" type="number" inputmode="decimal" min="${core.SENS_MIN}" max="${core.SENS_MAX}" step="0.001" value="${esc(f.sens)}" aria-describedby="sf-sens-help sf-sens-err">
              <small id="sf-sens-help">Hipfire sensitivity · 0.05 to 2.0</small>
              <em class="sf-err" id="sf-sens-err">${esc(f.errors.sens || "")}</em>
            </label>
          </div>
          <div class="sf-preview-strip" aria-live="polite">
            <div><span>eDPI</span><b id="sf-prev-edpi">–</b></div>
            <div><span>cm / 360°</span><b id="sf-prev-cm">–</b></div>
            <div><span>counts / 360°</span><b id="sf-prev-counts">–</b></div>
            <div><span>Current zoom multipliers</span><b id="sf-prev-mult">–</b></div>
          </div>
          <fieldset class="sf-fieldset">
            <legend>2 · Your experience with sensitivity tuning</legend>
            <div class="sf-choices sf-choices-2">
              <label class="sf-choice ${f.goal === "novice" ? "is-selected" : ""}">
                <input type="radio" name="sf-goal" value="novice" ${f.goal === "novice" ? "checked" : ""}>
                <span class="sf-choice-dot" aria-hidden="true"></span>
                <span><b>New to sensitivity tuning</b><small>Weights accuracy and control a little more, and confirms on flicking + strafe tracking.</small></span>
              </label>
              <label class="sf-choice ${f.goal === "experienced" ? "is-selected" : ""}">
                <input type="radio" name="sf-goal" value="experienced" ${f.goal === "experienced" ? "checked" : ""}>
                <span class="sf-choice-dot" aria-hidden="true"></span>
                <span><b>Experienced aimer</b><small>Weights speed and precision, and confirms on target switching + micro precision.</small></span>
              </label>
            </div>
          </fieldset>
          <fieldset class="sf-fieldset">
            <legend>3 · What should we calibrate?</legend>
            <div class="sf-choices sf-choices-2">
              <label class="sf-choice ${f.mode === "hipfire" ? "is-selected" : ""}">
                <input type="radio" name="sf-mode" value="hipfire" ${f.mode === "hipfire" ? "checked" : ""}>
                <span class="sf-choice-dot" aria-hidden="true"></span>
                <span><b>Hipfire only</b><small>25 trials · hipfire sens, eDPI, cm/360 and per-task breakdown. ADS/scoped settings stay untouched.</small></span>
              </label>
              <label class="sf-choice ${f.mode === "adsScope" ? "is-selected" : ""}">
                <input type="radio" name="sf-mode" value="adsScope" ${f.mode === "adsScope" ? "checked" : ""}>
                <span class="sf-choice-dot" aria-hidden="true"></span>
                <span><b>Hipfire + ADS &amp; scope</b><small>43 trials · adds three blind trials each for ADS 0.8 / 1.0 / 1.2 and scope 0.8 / 1.0 / 1.2 multipliers (median).</small></span>
              </label>
            </div>
          </fieldset>
          <div class="sf-form-actions">
            <button type="submit" class="sf-btn sf-btn-primary sf-btn-lg sf-clickable" ${active ? "disabled" : ""}>Start calibration <span aria-hidden="true">→</span></button>
            <span class="sf-hint" id="sf-mode-total">${f.mode === "adsScope" ? "43 trials · ~12 min" : "25 trials · ~6 min"}</span>
          </div>
          <p class="sf-form-error" id="sf-form-error" role="alert">${esc(ui.lastError || "")}</p>
          <p class="sf-hint">Blind A/B/C/D candidates · sensitivity is hidden during trials · ${active ? "resume or discard the session above to start a new one." : "your original sensitivity is restored before results."}</p>
        </form>
        <aside class="sf-card sf-how">
          <h2 class="sf-card-title">How it works</h2>
          <ol class="sf-steps">
            ${steps.map(([n, title, desc]) => `<li><i>${n}</i><div><b>${esc(title)}</b><p>${esc(desc)}</p></div></li>`).join("")}
          </ol>
          <div class="sf-note-box"><b>Blind until results.</b> The HUD shows only the blind code (A–D or W). Exact sensitivities and the curve stay hidden until the session finishes.</div>
        </aside>
      </div>
      <section class="sf-history">
        <div class="sf-section-head">
          <div><h2>History</h2><span>${history.length} saved session${history.length === 1 ? "" : "s"} · stored locally on this device</span></div>
          ${history.length ? `<button type="button" class="sf-btn sf-btn-ghost sf-clickable" data-action="clear-history">Clear history</button>` : ""}
        </div>
        ${ui.confirmClearHistory ? `<div class="sf-confirm sf-clickable"><div><b>Clear all saved results?</b><p>This removes ${history.length} saved session${history.length === 1 ? "" : "s"} from history. Active sessions and settings are not affected. App backups from earlier launches still contain the old history.</p></div><div class="sf-actions"><button type="button" class="sf-btn sf-btn-danger" data-action="confirm-clear-history">Clear history</button><button type="button" class="sf-btn" data-action="cancel-confirm">Cancel</button></div></div>` : ""}
        <div class="sf-history-list">${historyHtml}</div>
      </section>
      <footer class="sf-footer">VALORANT math: yaw = 0.07° per mouse count × sensitivity. ADS/scoped effective sens = hip × multiplier ÷ zoom. Sessions, history and undo snapshots live in local storage; the app's Backups include local storage.</footer>
    </div>`;
  }

  function renderPaused() {
    const engine = ui.engine; if (!engine) return "";
    const p = engine.progress(); const s = engine.state;
    const pending = engine.pendingTrial();
    const autoWhy = ui.pauseReason === "focus" ? "openVaim lost focus"
      : ui.pauseReason === "visibility" ? "the window was hidden"
      : ui.pauseReason === "pointer-lock" ? "pointer lock was released (Esc, Alt-Tab or another window took focus)"
      : "";
    const pauseLead = autoWhy
      ? `Paused automatically because ${autoWhy}. Your progress is saved and the interrupted trial was not counted. Your original sensitivity (${fmtSens(s.startSens)}) is active while paused; resuming re-enters trial ${Math.min(p.index, p.total)} of ${p.total}${pending ? " · " + esc(core.TASKS[pending.taskId]?.label || pending.taskId) : ""}.`
      : `Your progress is saved. Your original sensitivity (${fmtSens(s.startSens)}) is active while paused; resuming picks up at trial ${Math.min(p.index, p.total)} of ${p.total}${pending ? " · " + esc(core.TASKS[pending.taskId]?.label || pending.taskId) : ""}.`;
    return `<div class="sf-screen sf-paused">
      <header class="sf-hero compact">
        <div class="sf-hero-copy">
          <div class="sf-eyebrow"><span class="sf-dot"></span> Session paused</div>
          <h1 id="sf-title">Take a breather.</h1>
          <p class="sf-lead">${pauseLead}</p>
        </div>
        <button type="button" class="sf-close sf-clickable" data-action="close" aria-label="Close Sensitivity Finder">✕</button>
      </header>
      <section class="sf-card sf-paused-card">
        <div class="sf-pause-grid">
          <div><span>Progress</span><b>${p.completed} / ${p.total} trials</b></div>
          <div><span>Next phase</span><b>${esc(p.phaseLabel)}</b></div>
          <div><span>Goal</span><b>${esc(goalLabel(s.goal))}</b></div>
          <div><span>Mode</span><b>${esc(modeLabel(s.mode))}</b></div>
          <div><span>Setup</span><b>${s.dpi} DPI · ${esc(fmtSens(s.currentSens))} sens</b></div>
          <div><span>Saved</span><b>${fmtDateTime(new Date().toISOString())}</b></div>
        </div>
        <div class="sf-progress sf-progress-lg" aria-hidden="true"><i style="width:${p.percent}%"></i></div>
        <div class="sf-actions sf-clickable">
          <button type="button" class="sf-btn sf-btn-primary sf-btn-lg" data-action="resume">Resume session</button>
          <button type="button" class="sf-btn" data-action="open-confirm-abort">End session</button>
          <button type="button" class="sf-btn sf-btn-ghost" data-action="close">Back to lobby (stay paused)</button>
        </div>
        ${ui.confirmAbort ? confirmationHtml("abort") : ""}
        <p class="sf-hint">Pausing restores ${fmtSens(s.startSens)}. Resuming re-enters the trial that was next — completed trials are never repeated.</p>
      </section>
    </div>`;
  }

  function renderRunning() {
    if (ui.phase === "pausing" || ui.phase === "finishing" || ui.phase === "aborting") {
      const label = ui.phase === "finishing" ? "Returning to the lobby and preparing your results…" : ui.phase === "aborting" ? "Ending the session and restoring your sensitivity…" : "Pausing and returning to the lobby…";
      return `<div class="sf-transition"><div class="sf-transition-card" role="status" aria-live="polite"><span class="sf-eyebrow">Please wait</span><p class="sf-transition-next">${esc(label)}</p></div></div>`;
    }
    const engine = ui.engine;
    if (!engine) return "";
    const p = engine.progress();
    const trial = ui.pendingTrial || engine.pendingTrial();
    const saved = ui.lastTrialResult;
    const task = trial ? core.TASKS[trial.taskId] : null;
    if (ui.phase === "transition") {
      const next = engine.isFinished() ? "All trials complete — preparing your results…" : `Next: ${p.phaseLabel}${engine.pendingTrial() ? " · " + core.TASKS[engine.pendingTrial().taskId]?.label : ""}`;
      return `<div class="sf-transition sf-clickable">
        <div class="sf-transition-card" role="status" aria-live="polite">
          <span class="sf-eyebrow">Trial ${p.completed} of ${p.total} complete</span>
          <div class="sf-transition-score"><b>${fmtScore(saved?.score)}</b><span>pts · ${esc(core.TASKS[saved?.taskId]?.label || "")} · blind ${esc(saved?.blindCode || "")}</span></div>
          <p class="sf-transition-next">${esc(next)}</p>
          <div class="sf-actions">
            <button type="button" class="sf-btn" data-action="pause">Pause</button>
            <button type="button" class="sf-btn sf-btn-ghost" data-action="open-confirm-abort">End session</button>
          </div>
          ${ui.confirmAbort ? confirmationHtml("abort") : ""}
          <div class="sf-countdown" aria-hidden="true"><i style="animation-duration:${ui.transitionDelay}ms"></i></div>
        </div>
      </div>`;
    }
    if (ui.phase === "interrupted") {
      return `<div class="sf-transition sf-clickable">
        <div class="sf-transition-card" role="alertdialog" aria-label="Trial interrupted">
          <span class="sf-eyebrow">Trial interrupted</span>
          <h2 class="sf-transition-title">${esc(ui.lastError || "The round ended before a result arrived.")}</h2>
          <p class="sf-transition-next">Your progress is saved. Retry this trial, pause the session, or end it. Your original sensitivity is restored if you pause or end.</p>
          <div class="sf-actions">
            <button type="button" class="sf-btn sf-btn-primary" data-action="retry-trial">Retry trial</button>
            <button type="button" class="sf-btn" data-action="pause">Pause</button>
            <button type="button" class="sf-btn sf-btn-ghost" data-action="open-confirm-abort">End session</button>
          </div>
          ${ui.confirmAbort ? confirmationHtml("abort") : ""}
        </div>
      </div>`;
    }
    const inRound = ui.phase === "in-round";
    const zoomed = inRound && task?.zoom;
    return `<div class="sf-hud ${inRound ? "is-in-round" : "is-waiting"}">
      <div class="sf-hud-top">
        <div class="sf-hud-brand"><i aria-hidden="true"></i><span>SENSITIVITY FINDER</span></div>
        <div class="sf-hud-progress" aria-hidden="true"><i style="width:${p.percent}%"></i></div>
        <div class="sf-hud-step">${esc(p.phaseLabel)} · trial ${Math.min(p.index, p.total)} / ${p.total}</div>
        <div class="sf-hud-controls sf-clickable">
          <button type="button" class="sf-hud-btn" data-action="pause" title="Pause between trials or while the game is paused">Pause</button>
          <button type="button" class="sf-hud-btn is-danger" data-action="open-confirm-abort">End session</button>
        </div>
      </div>
      ${inRound ? `<div class="sf-hud-round">
          <div class="sf-hud-code"><span>BLIND CODE</span><b>${esc(trial?.blindCode || "–")}</b></div>
          <div class="sf-hud-task">${esc(task?.label || "Trial")}${task?.zoom ? `<em>${trial.zoomKind === "scope" ? "2.5× scope" : "1.5× ADS"} ${zoomed ? "engaged" : "engaging…"}</em>` : ""}</div>
        </div>
        <div class="sf-hud-hint">Round in progress — your sensitivity stays hidden. ${task?.zoom ? "" : task?.hint || ""}</div>`
      : `<div class="sf-hud-bottom">
          <div class="sf-hud-cue sf-clickable">
            <div class="sf-wait-head"><span class="sf-code-chip">BLIND ${esc(trial?.blindCode || "–")}</span><b>${esc(task?.label || "Preparing the next trial…")}</b></div>
            <p>${esc(task?.zoom ? (trial.zoomKind === "scope" ? "2.5× Operator scope" : "1.5× Guardian ADS") + " will switch on for you." : "")} ${TEST_MODE ? "Starting the round…" : "Click the game's Start button to begin. Your sensitivity is hidden for this trial."}</p>
            ${task?.hint ? `<small>${esc(task.hint)}</small>` : ""}
          </div>
        </div>`}
      ${ui.phase === "navigating" ? `<div class="sf-hud-loading"><span>Loading the next blind drill…</span></div>` : ""}
      ${ui.confirmAbort ? `<div class="sf-hud-confirm">${confirmationHtml("abort")}</div>` : ""}
    </div>`;
  }

  function renderCurveSvg(r) {
    const points = r.curve?.points || []; if (!points.length) return "";
    const obs = r.curve?.observations || [];
    const rec = Number(r.recSens), cur = Number(r.currentSens);
    const all = [...points.map((p) => p.sens), ...obs.map((o) => o.sens), rec, cur, r.uncertainty.lowSens, r.uncertainty.highSens].filter((v) => Number.isFinite(v) && v > 0);
    let lo = Math.log(Math.max(core.SENS_MIN, Math.min(...all) * 0.86));
    let hi = Math.log(Math.min(core.SENS_MAX, Math.max(...all) * 1.14));
    if (hi - lo < 0.9) { const mid = (lo + hi) / 2; lo = Math.max(Math.log(core.SENS_MIN), Math.min(mid - 0.45, Math.log(core.SENS_MIN))); hi = Math.min(Math.log(core.SENS_MAX), Math.max(mid + 0.45, lo + 0.9)); }
    const W = 700, H = 290, padL = 48, padR = 20, padT = 22, padB = 42;
    const X = (sens) => padL + ((Math.log(sens) - lo) / (hi - lo)) * (W - padL - padR);
    const Y = (score) => padT + (1 - clamp(Number(score) || 0, 0, 100) / 100) * (H - padT - padB);
    const visible = points.filter((p) => p.sens >= Math.exp(lo) - 1e-6 && p.sens <= Math.exp(hi) + 1e-6);
    const line = visible.map((p) => `${X(p.sens).toFixed(1)},${Y(p.predicted).toFixed(1)}`).join(" ");
    const phaseColor = { coarse: "#38bdf8", refine: "#a78bfa", fine: "#f472b6", confirm: "#fbbf24" };
    const dots = obs.map((o) => {
      const task = core.TASKS[o.taskId]?.label || o.taskId; const color = phaseColor[o.phase] || "#94a3b8";
      return `<circle cx="${X(o.sens).toFixed(1)}" cy="${Y(o.adjusted).toFixed(1)}" r="4.2" fill="${color}" stroke="#070c14" stroke-width="1.6"><title>${esc(o.blindCode)} · ${esc(task)} · ${fmtSens(o.sens)} sens · ${fmtScore(o.adjusted)} pts (${esc(o.phase)})</title></circle>`;
    }).join("");
    const yTicks = [0, 25, 50, 75, 100];
    const yGrid = yTicks.map((v) => `<line x1="${padL}" x2="${W - padR}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="sf-grid"/><text x="${padL - 9}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" class="sf-axis">${v}</text>`).join("");
    const nice = [0.05, 0.07, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0];
    let ticks = nice.filter((v) => Math.log(v) >= lo - 0.01 && Math.log(v) <= hi + 0.01);
    if (ticks.length > 6) { const out = []; for (let i = 0; i < 6; i++) out.push(ticks[Math.round(i * (ticks.length - 1) / 5)]); ticks = [...new Set(out)]; }
    const xTicks = ticks.map((v) => `<line x1="${X(v).toFixed(1)}" x2="${X(v).toFixed(1)}" y1="${padT}" y2="${H - padB}" class="sf-grid fainter"/><text x="${X(v).toFixed(1)}" y="${H - padB + 20}" text-anchor="middle" class="sf-axis">${v}</text>`).join("");
    const curX = X(cur), recX = X(rec);
    let recLabelX = clamp(recX, padL + 30, W - padR - 30);
    let curLabelX = clamp(curX, padL + 30, W - padR - 30);
    if (Math.abs(recLabelX - curLabelX) < 88 && Math.abs(rec - cur) > 1e-6) { if (recX > curX) { curLabelX = clamp(curX - 30, padL + 30, W - padR - 30); recLabelX = clamp(recX + 20, padL + 30, W - padR - 30); } else { recLabelX = clamp(recX - 20, padL + 30, W - padR - 30); curLabelX = clamp(curX + 30, padL + 30, W - padR - 30); } }
    const desc = `Predicted score curve peaking at sensitivity ${fmtSens(rec)}; current sensitivity ${fmtSens(cur)}. ${obs.length} task-adjusted trial points.`;
    return `<svg class="sf-curve" viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="sf-curve-title sf-curve-desc">
      <title id="sf-curve-title">Sensitivity performance curve</title><desc id="sf-curve-desc">${esc(desc)}</desc>
      <rect x="${padL}" y="${padT}" width="${W - padL - padR}" height="${H - padT - padB}" rx="6" class="sf-plot-bg"/>
      ${yGrid}${xTicks}
      <line x1="${curX.toFixed(1)}" x2="${curX.toFixed(1)}" y1="${padT}" y2="${H - padB}" class="sf-line-cur"/>
      <text x="${curLabelX.toFixed(1)}" y="${padT - 7}" text-anchor="middle" class="sf-tag sf-tag-cur">now ${fmtSens(cur)}</text>
      ${Math.abs(rec - cur) > 1e-6 ? `<line x1="${recX.toFixed(1)}" x2="${recX.toFixed(1)}" y1="${padT}" y2="${H - padB}" class="sf-line-rec"/><text x="${recLabelX.toFixed(1)}" y="${padT - 7}" text-anchor="middle" class="sf-tag sf-tag-rec">rec ${fmtSens(rec)}</text>` : ""}
      <polyline points="${line}" class="sf-curve-line"/>
      ${dots}
      <text x="${W - padR}" y="${H - 4}" text-anchor="end" class="sf-axis-label">sensitivity (log scale)</text>
      <text x="${padL}" y="12" text-anchor="start" class="sf-axis-label">score</text>
    </svg>`;
  }

  function zoomBlock(r) {
    const ads = r.ads || {}, scoped = r.scoped || {};
    const rows = (tested, chosen) => (tested || []).slice().sort((a, b) => a.multiplier - b.multiplier).map((t) =>
      `<span class="sf-test-chip ${Math.abs(t.multiplier - chosen) < 1e-6 ? "is-picked" : ""}${t.mad >= 4 ? " is-noisy" : ""}"><em>${esc(t.blindCode)}</em> ×${Number(t.multiplier).toFixed(2)} · ${fmtScore(t.score)}${t.trials > 1 ? " (" + t.trials + ")" : ""}${t.mad >= 4 ? ` · scatter ${Number(t.mad).toFixed(1)}` : ""}</span>`).join("");
    if (r.mode !== "adsScope") {
      const adsMult = r.currentAds ?? 1, scopedMult = r.currentScoped ?? 1;
      const eff = (m, zoom) => fmtSens(r.recSens * m / zoom);
      return `<section class="sf-card sf-zoom-card">
        <div class="sf-card-head"><h2>ADS &amp; scoped settings</h2><span>Not tested or changed in hipfire-only mode</span></div>
        <div class="sf-zoom-grid">
          <div class="sf-zoom-panel">
            <div class="sf-zoom-value">×${Number(adsMult).toFixed(2)} <small>current ADS multiplier</small></div>
            <p class="sf-small">Your ADS slider stays at ${Number(adsMult).toFixed(2)}. At ${fmtSens(r.recSens)} hipfire, VALORANT's zoom formula gives:</p>
            <div class="sf-eff-grid"><span>Vandal / Phantom 1.25× <b>${eff(adsMult, 1.25)}</b></span><span>Guardian 1.5× <b>${eff(adsMult, 1.5)}</b></span><span>Spectre / Odin 1.15× <b>${eff(adsMult, 1.15)}</b></span></div>
          </div>
          <div class="sf-zoom-panel">
            <div class="sf-zoom-value">×${Number(scopedMult).toFixed(2)} <small>current Scoped multiplier</small></div>
            <p class="sf-small">Your Scoped slider stays at ${Number(scopedMult).toFixed(2)}. Scoped effective sens scales with scope zoom:</p>
            <div class="sf-eff-grid"><span>Operator 2.5× <b>${eff(scopedMult, 2.5)}</b></span><span>Operator 5× <b>${eff(scopedMult, 5)}</b></span><span>Marshal / Outlaw 3.5× <b>${eff(scopedMult, 3.5)}</b></span></div>
          </div>
        </div>
        <div class="sf-zoom-cta sf-clickable"><p>Want a blind check of ADS 0.8 / 1.0 / 1.2 and scope 0.8 / 1.0 / 1.2 multipliers? Run the full 43-trial mode.</p><button type="button" class="sf-btn" data-action="retest-ads">Retest with ADS &amp; scope</button></div>
      </section>`;
    }
    const chosenAds = ads.multiplier ?? 1, chosenScoped = scoped.multiplier ?? 1;
    return `<section class="sf-card sf-zoom-card">
      <div class="sf-card-head"><h2>ADS &amp; scoped multipliers</h2><span>Blind three-trial checks per multiplier at ${fmtSens(r.recSens)} hipfire · median wins, ties keep 1.00</span></div>
      <div class="sf-zoom-grid">
        <div class="sf-zoom-panel">
          <div class="sf-zoom-head"><div class="sf-zoom-value">×${Number(chosenAds).toFixed(2)} <small>recommended ADS multiplier</small></div><span class="sf-chip ${ads.defaulted ? "" : ads.noisy ? "sf-chip-warn" : "sf-chip-hot"}">${ads.blockedByNoise ? "Noisy — default kept" : ads.defaulted ? "Default kept" : (ads.noisy ? "Alt won (noisy) by " : "Alt won by ") + fmtScore(ads.margin) + " pts"}</span></div>
          <div class="sf-test-row">${rows(ads.tested, chosenAds)}${Number.isFinite(Number(ads.noise)) ? `<span class="sf-test-chip ${ads.noisy ? "is-noisy" : ""}" data-sf-zoom-noise>scatter MAD ${Number(ads.noise).toFixed(1)} pts${ads.noisy ? " · noisy" : ""}</span>` : ""}</div>
          <p class="sf-small">${esc(ads.note || "")}</p>
          <div class="sf-eff-grid">
            <span>Vandal / Phantom 1.25× <b>${fmtSens(effVs(r, chosenAds, 1.25))}</b></span>
            <span>Guardian 1.5× <b>${fmtSens(effVs(r, chosenAds, 1.5))}</b></span>
            <span>Spectre / Odin 1.15× <b>${fmtSens(effVs(r, chosenAds, 1.15))}</b></span>
          </div>
        </div>
        <div class="sf-zoom-panel">
          <div class="sf-zoom-head"><div class="sf-zoom-value">×${Number(chosenScoped).toFixed(2)} <small>recommended Scoped multiplier</small></div><span class="sf-chip ${scoped.defaulted ? "" : scoped.noisy ? "sf-chip-warn" : "sf-chip-hot"}">${scoped.blockedByNoise ? "Noisy — default kept" : scoped.defaulted ? "Default kept" : (scoped.noisy ? "Alt won (noisy) by " : "Alt won by ") + fmtScore(scoped.margin) + " pts"}</span></div>
          <div class="sf-test-row">${rows(scoped.tested, chosenScoped)}${Number.isFinite(Number(scoped.noise)) ? `<span class="sf-test-chip ${scoped.noisy ? "is-noisy" : ""}" data-sf-zoom-noise>scatter MAD ${Number(scoped.noise).toFixed(1)} pts${scoped.noisy ? " · noisy" : ""}</span>` : ""}</div>
          <p class="sf-small">${esc(scoped.note || "")}</p>
          <div class="sf-eff-grid">
            <span>Operator 2.5× <b>${fmtSens(effVs(r, chosenScoped, 2.5))}</b></span>
            <span>Operator 5× <b>${fmtSens(effVs(r, chosenScoped, 5))}</b></span>
            <span>Marshal / Outlaw 3.5× <b>${fmtSens(effVs(r, chosenScoped, 3.5))}</b></span>
          </div>
        </div>
      </div>
      <p class="sf-small sf-zoom-note">Apply writes the recommended hipfire sensitivity plus any changed ADS/Scoped multiplier (with Undo). Keep leaves every setting untouched. Current before this session: ADS ${Number(r.currentAds ?? 1).toFixed(2)}, Scoped ${Number(r.currentScoped ?? 1).toFixed(2)}.</p>
    </section>`;
  }
  function effVs(r, mult, zoom) { return core.effectiveSens(r.recSens, mult, zoom); }

  function taskTable(r) {
    const rows = (r.perTask || []).map((p) => {
      const task = core.TASKS[p.taskId] || { label: p.taskId };
      const delta = (p.predictedAtRec ?? 0) - (p.predictedAtCurrent ?? 0);
      const metrics = p.taskId === "tracking"
        ? `Coverage ${p.coveragePct == null ? "–" : Number(p.coveragePct).toFixed(0) + "%"} · Smoothness ${p.smoothnessPct == null ? "–" : Number(p.smoothnessPct).toFixed(0) + "%"}`
        : `Accuracy ${p.accuracyPct == null ? "–" : Number(p.accuracyPct).toFixed(0) + "%"} · Kill ${p.avgKillTime == null ? "–" : Number(p.avgKillTime).toFixed(2) + "s"}${p.avgTimeToFirstHitMs != null ? ` · Seen→1st hit ${Number(p.avgTimeToFirstHitMs).toFixed(0)} ms` : ""}${p.avgFirstHitToKillMs != null ? ` · Hit→kill ${Number(p.avgFirstHitToKillMs).toFixed(0)} ms` : ""}${p.trueAimCenterMeanTotalDeg != null ? ` · Center ${Number(p.trueAimCenterMeanTotalDeg).toFixed(2)}°` : ""}${p.avgFirstSeenErrorDeg != null ? ` · 1st-seen ${Number(p.avgFirstSeenErrorDeg).toFixed(1)}°` : ""}${p.avgSettleMs != null ? ` · Settle ${Math.round(p.avgSettleMs)}ms` : ""} · Over ${p.overshootPct == null ? "–" : Number(p.overshootPct).toFixed(0) + "%"}`;
      return `<tr>
        <th scope="row"><b>${esc(task.label)}</b><small>${esc(metrics)}</small></th>
        <td>${p.trials}</td><td>${fmtScore(p.observedMean)}</td>
        <td>${p.best ? `<span class="sf-mini-code">${esc(p.best.blindCode)}</span> ${fmtSens(p.best.sens)}` : "–"}</td>
        <td>${fmtScore(p.predictedAtCurrent)}</td><td class="is-rec">${fmtScore(p.predictedAtRec)}</td>
        <td class="${delta >= 0 ? "is-up" : "is-down"}">${signed(delta)}</td>
      </tr>`;
    }).join("");
    return `<div class="sf-table-wrap"><table class="sf-task-table">
      <thead><tr><th scope="col">Task</th><th scope="col">Trials</th><th scope="col">Avg score</th><th scope="col">Best blind</th><th scope="col">At current</th><th scope="col">At rec</th><th scope="col">Δ</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
  }

  function detailsHtml(r) {
    const key = (r.blindKey || []).map((g) => `<tr><td>${esc(g.phase)}</td><td><span class="sf-mini-code">${esc(g.blindCode)}</span></td><td>${fmtSens(g.sens)}</td><td>${g.multiplier != null ? "×" + Number(g.multiplier).toFixed(2) : "–"}</td><td>${esc((g.tasks || []).map((t) => core.TASKS[t]?.short || t).join(", "))}</td><td>${g.trials}</td><td>${fmtScore(g.meanScore)}</td></tr>`).join("");
    const trialRows = (r.trials || []).map((t) => {
      const m = t.metrics || {};
      const task = core.TASKS[t.taskId]?.label || t.taskId || "Trial";
      const compObj = t.components && typeof t.components === "object" ? t.components : null;
      const compKeys = ["accuracy", "speed", "time", "precision", "consistency"];
      const compText = compObj && compKeys.some((k) => Number.isFinite(Number(compObj[k]))) ? ` · Score A${Math.round(Number(compObj.accuracy))} S${Math.round(Number(compObj.speed))} T${Math.round(Number(compObj.time))} P${Math.round(Number(compObj.precision))} C${Math.round(Number(compObj.consistency))}` : "";
      const metric = t.taskId === "tracking"
        ? `Cov ${m.coveragePct == null ? "–" : Number(m.coveragePct).toFixed(0) + "%"} · Smooth ${m.smoothnessPct == null ? "–" : Number(m.smoothnessPct).toFixed(0) + "%"}`
        : `Acc ${m.accuracyPct == null ? "–" : Number(m.accuracyPct).toFixed(0) + "%"}${m.avgKillTime != null ? ` · Kill ${Number(m.avgKillTime).toFixed(2)}s` : ""}${m.avgTimeToFirstHitMs != null ? ` · 1st hit ${Number(m.avgTimeToFirstHitMs).toFixed(0)}ms` : ""}${m.avgFirstHitToKillMs != null ? ` · Hit→kill ${Number(m.avgFirstHitToKillMs).toFixed(0)}ms` : ""}${m.trueAimAccuracyPct != null ? ` · True aim ${Number(m.trueAimAccuracyPct).toFixed(0)}%` : ""}${m.trueAimCenterMeanTotalDeg != null ? ` · Center ${Number(m.trueAimCenterMeanTotalDeg).toFixed(2)}°` : ""}${Number(m.recoilHeavyMisses) > 0 ? ` · Recoil ${Number(m.recoilHeavyMisses)}` : ""}${Number(m.movingMisses) > 0 ? ` · Moving ${Number(m.movingMisses)}` : ""}${Number(m.blindedMisses) > 0 ? ` · Blinded ${Number(m.blindedMisses)}` : ""}${m.avgFirstSeenErrorDeg != null ? ` · 1st-seen ${Number(m.avgFirstSeenErrorDeg).toFixed(1)}°` : ""}${Number(m.preAimHoldKills) > 0 && m.avgPreAimHoldMs != null ? ` · Hold ${Math.round(Number(m.avgPreAimHoldMs))}ms` : ""}${m.trueAimShots != null && m.effectiveShots != null && Number(m.trueAimShots) < Number(m.effectiveShots) ? ` · Clean ${Number(m.trueAimShots)}/${Number(m.effectiveShots)}` : ""}${compText}`;
      const mult = t.multiplier != null ? ` ×${Number(t.multiplier).toFixed(2)}` : "";
      const fitCol = t.predicted != null && t.residual != null ? `${fmtScore(t.predicted)} → ${signed(t.residual)}${t.noisy ? " (!)" : ""}` : "–";
      return `<tr${t.noisy ? ' class="is-noisy"' : ""}><td>${esc(t.phase || "–")}</td><td><span class="sf-mini-code">${esc(t.blindCode || "–")}</span></td><td>${esc(task)}</td><td>${fmtSens(t.sens)}${esc(mult)}</td><td>${fmtScore(t.score)}</td><td>${esc(fitCol)}</td><td>${t.counted ? "counted" : "not counted"}${t.counted && Number.isFinite(Number(t.weight)) ? ` · w ${Number(t.weight).toFixed(2)}` : ""}</td><td>${esc(metric)}</td></tr>`;
    }).join("");
    const conf = r.confirmation ? `<p><b>Blind confirmation:</b> recommended ${fmtSens(r.confirmation.recSens)} scored ${fmtScore(r.confirmation.recScore)} vs ${fmtSens(r.confirmation.challengerSens)}${r.confirmation.challengerIsCurrent ? " (current)" : ""} at ${fmtScore(r.confirmation.challengerScore)} · Δ ${signed(r.confirmation.delta)} pts on ${esc((r.confirmation.tasks || []).map((t) => core.TASKS[t]?.label || t).join(" + "))}${Array.isArray(r.confirmation.taskDeltas) && r.confirmation.taskDeltas.length ? ` · task deltas: ${r.confirmation.taskDeltas.map((t) => `${esc(core.TASKS[t.taskId]?.short || t.taskId)} ${signed(t.delta)}`).join(", ")}${r.confirmation.consistent === false ? " (split — inconclusive)" : ""}` : ""}.</p>` : "";
    const fit = r.fit ? `<p><b>Fit:</b> ${r.fit.n} hipfire trials · R² ${Number(r.fit.r2).toFixed(3)} · residual σ ${Number(r.fit.sigma).toFixed(2)} pts · peak at log-sens ${Number(r.fit.peakLog).toFixed(3)} · local curvature ${Number(r.fit.curvature).toFixed(1)}.</p>` : "";
    return `<details class="sf-card sf-details">
      <summary>Session details, fit &amp; blind key</summary>
      <div class="sf-details-body">
        <p><b>Session:</b> ${esc(r.sessionId)} · seed ${esc(r.seed ?? "–")} · ${esc(goalLabel(r.goal))} · ${esc(modeLabel(r.mode))} · ${r.dpi} DPI · ${r.trialCount} trials (${r.countedTrials} scored hipfire) · finished ${fmtDateTime(r.finishedAt)}</p>
        ${conf}${fit}
        <div class="sf-table-wrap"><table class="sf-key-table">
          <thead><tr><th scope="col">Phase</th><th scope="col">Code</th><th scope="col">Sensitivity</th><th scope="col">Multiplier</th><th scope="col">Tasks</th><th scope="col">Trials</th><th scope="col">Mean</th></tr></thead>
          <tbody>${key || `<tr><td colspan="7">No blind key saved in this older result.</td></tr>`}</tbody></table></div>
        <p><b>Per-trial log (${(r.trials || []).length} trials)</b> — phase, blind code, task, sensitivity, score, counted fit weight and coaching metrics (accuracy, kill time, first-hit timing, true aim, noise misses); trials with noisy shots carry reduced fit weight.</p>
        <div class="sf-table-wrap"><table class="sf-key-table sf-trial-table">
          <thead><tr><th scope="col">Phase</th><th scope="col">Code</th><th scope="col">Task</th><th scope="col">Sens</th><th scope="col">Score</th><th scope="col">Fit residual</th><th scope="col">Counted</th><th scope="col">Metrics</th></tr></thead>
          <tbody>${trialRows || `<tr><td colspan="8">No per-trial metrics saved in this older result.</td></tr>`}</tbody></table></div>
      </div>
    </details>`;
  }

  function coachingBlock(r) {
    const d = r.diagnostics || {};
    const n = d.noise || {}, h = d.habits || {};
    if (!r.diagnostics) return "";
    const hasN = Number(n.trials) > 0;
    const hasClick = Number(h.clickTrials) > 0;
    const hasTrack = Number(h.trackingTrials) > 0;
    const num = (v, digits = 1) => Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : "–";
    const tile = (label, value, sub = "") => `<div class="sf-diag-tile"><span>${esc(label)}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
    const tiles = [];
    if (hasN) {
      tiles.push(tile("True-aim accuracy", n.trueAimAccuracyPct == null ? "–" : num(n.trueAimAccuracyPct, 1) + "%", `${n.trueAimHits ?? 0}/${n.trueAimShots ?? 0} clean shots · ${n.accuracyPct == null ? "–" : num(n.accuracyPct, 1) + "%"} all aimed`));
      tiles.push(tile("Noise misses", String((Number(n.recoilHeavyMisses) || 0) + (Number(n.movingMisses) || 0) + (Number(n.blindedMisses) || 0)), `${n.recoilHeavyMisses ?? 0} recoil/spread · ${n.movingMisses ?? 0} moving · ${n.blindedMisses ?? 0} blinded${Number(n.downweightedTrials) > 0 ? ` · ${n.downweightedTrials} trial(s) down-weighted` : ""}`));
    }
    if (hasClick) {
      tiles.push(tile("Flick finish", h.overshootPct == null || h.undershootPct == null ? "–" : `${num(h.overshootPct, 0)}% over / ${num(h.undershootPct, 0)}% under`, `${h.approaches ?? 0} approaches · ${h.onTargetPct == null ? "–" : num(h.onTargetPct, 0) + "%"} on target`));
      tiles.push(tile("Path & settle", h.avgCorrections == null && h.avgSettleMs == null ? "–" : `${h.avgCorrections == null ? "–" : num(h.avgCorrections, 2)} corr · ${h.avgSettleMs == null ? "–" : Math.round(h.avgSettleMs) + " ms"}`, `${h.avgPathDeg == null ? "–" : num(h.avgPathDeg, 1) + "°"} avg path${h.avgStraightnessPct == null ? "" : ` · ${num(h.avgStraightnessPct, 0)}% straight`}`));
      tiles.push(tile("Timing", h.avgTimeToFirstHitMs == null ? "–" : `${Math.round(h.avgTimeToFirstHitMs)} ms`, `seen→1st hit${h.avgFirstHitToKillMs == null ? "" : ` · hit→kill ${Math.round(h.avgFirstHitToKillMs)} ms`}`));
      tiles.push(tile("Crosshair centre", h.avgCenterErrorDeg == null ? "–" : `±${num(h.avgCenterErrorDeg, 2)}°`, h.centerBiasHDeg == null ? "" : `bias ${signed(h.centerBiasHDeg, 2)}° H / ${signed(h.centerBiasVDeg ?? 0, 2)}° V`));
      tiles.push(tile("Acquisition", h.avgFirstSeenErrorDeg == null ? "–" : `${num(h.avgFirstSeenErrorDeg, 1)}° off at sight`, (Number(h.preAimHoldKills) > 0 && h.avgPreAimHoldMs != null ? `held ${Math.round(h.avgPreAimHoldMs)} ms before moving (${h.preAimHoldKills} kills)` : "pre-aim hold: none detected") + (Number(h.targetsSeen) > 0 ? ` · ${h.targetsUnhit ?? 0}/${h.targetsSeen} targets never hit` : "")));
      const comp = d.components?.click;
      if (comp && Number(comp.trials) > 0 && comp.weakest) {
        const short = { accuracy: "Acc", speed: "Speed", time: "Kill time", precision: "Precision", consistency: "Consistency" };
        const f0 = (v) => Number.isFinite(Number(v)) ? Math.round(Number(v)) : "–";
        tiles.push(tile("Score drivers", `${short[comp.weakest] || comp.weakest} ${f0(comp.weakestValue)}`, `Acc ${f0(comp.accuracy)} · Spd ${f0(comp.speed)} · Time ${f0(comp.time)} · Prec ${f0(comp.precision)} · Cons ${f0(comp.consistency)}`));
      }
    }
    if (hasTrack) {
      tiles.push(tile("Strafe tracking", h.trackingCoveragePct == null ? "–" : num(h.trackingCoveragePct, 0) + "% coverage", `${h.trackingSmoothnessPct == null ? "–" : num(h.trackingSmoothnessPct, 0) + "% smooth"} · ${h.trackingHeadSharePct == null ? "–" : num(h.trackingHeadSharePct, 0) + "% head"}`));
    }
    const advice = Array.isArray(d.advice) ? d.advice : [];
    return `<section class="sf-card sf-coach-card" data-sf-diagnostics>
      <div class="sf-card-head"><h2>Coaching diagnostics</h2><span>From ${r.countedTrials ?? 0} scored hipfire trials · shot noise shown separately from sensitivity</span></div>
      <div class="sf-diag-grid">${tiles.join("")}</div>
      <p class="sf-small sf-noise-note" data-sf-noise-note>Recoil/spread, moving-target and blinded misses are excluded from true-aim accuracy and listed above so mechanical noise never reads as a sensitivity error; trials with noisy shots also carry reduced fit weight (×0.50–1.00 clean-aim factor) so they cannot dominate the curve. Overshoot/undershoot and centre bias are coaching habits, not proof to change sensitivity on their own.</p>
      ${advice.length ? `<ul class="sf-advice-list">${advice.map((a) => `<li data-sf-advice>${esc(a)}</li>`).join("")}</ul>` : ""}
    </section>`;
  }

  function historyBlock(r) {
    const h = r.historyComparison;
    if (!h) return "";
    const rows = (h.rows || []).map((x) => `<span class="sf-hist-chip ${x.agrees ? "is-agree" : "is-diff"}">${fmtSens(x.recSens)} · ${x.choseCurrent ? "kept" : "test"} · ${esc(x.confidenceLabel)}</span>`).join("");
    const ctx = `${h.goal === "novice" ? "Novice" : "Experienced"} ${h.mode === "adsScope" ? "ADS & scope" : "hipfire"}`;
    const statusLabel = h.status === "agrees" ? "Agrees with history" : h.status === "differs" ? "Differs from history" : h.status === "mixed" ? "Mixed history" : "First session";
    return `<section class="sf-card sf-history-card" data-sf-history>
      <div class="sf-card-head"><h2>Session trend</h2><span>${h.sessions ? `Compared with ${h.sessions} previous ${esc(ctx)} session${h.sessions === 1 ? "" : "s"}` : `No previous ${esc(ctx)} session yet`}</span></div>
      <div class="sf-hist-grid">
        <div class="sf-hist-tile"><span>Status</span><b>${esc(statusLabel)}</b></div>
        <div class="sf-hist-tile"><span>Agreement</span><b>${h.sessions ? `${h.agreeCount}/${h.sessions} (${Number(h.agreePct ?? 0).toFixed(0)}%)` : "–"}</b></div>
        <div class="sf-hist-tile"><span>Latest prior</span><b>${h.latest ? `${fmtSens(h.latest.recSens)} · ${h.latest.choseCurrent ? "kept" : "test"} · ${esc(h.latest.confidenceLabel)}` : "–"}</b></div>
      </div>
      ${rows ? `<div class="sf-hist-chips">${rows}</div>` : ""}
      <p class="sf-small sf-hist-note" data-sf-history-note>${esc(h.note || "")}</p>
    </section>`;
  }

  function renderResults() {
    const r = ui.result; if (!r) return "";
    const live = ui.resultSource !== "history";
    const label = r.confidenceLabel || "Low";
    const imp = r.improvement || { points: 0, percent: 0, beforeScore: 0, afterScore: 0, measured: false };
    const st = ui.applyState || {};
    const applied = !!st.applied, kept = !!st.kept;
    const outcome = r.outcome === "applied" ? "Applied" : r.outcome === "kept" ? "Kept current" : null;
    const conf = r.confirmation;
    const noise = r.noise || {};
    const profilePct = Number(noise.profileUncertaintyPct ?? (Number(r.uncertainty?.seUi ?? r.uncertainty?.seLog ?? 0) * 100));
    const profileText = `profile ±${profilePct.toFixed(1)}%`;
    const driftText = noise.driftFlag && Number.isFinite(Number(noise.driftPoints)) ? `, session drift ${Number(noise.driftPoints) > 0 ? "+" : ""}${Number(noise.driftPoints).toFixed(1)} pts (warm-up/fatigue)` : "";
    const noiseText = `profile ±${profilePct.toFixed(1)}%${Number.isFinite(Number(noise.residualSigma)) ? `, residual σ ${Number(noise.residualSigma).toFixed(1)} pts across ${noise.scoredTrials ?? r.countedTrials} scored trials${noise.outlierCount ? `, ${noise.outlierCount} noisy trial(s)` : ""}${driftText}` : ""}`;
    const fittedPeak = conf?.recSens ?? r.recSens;
    const fitGap = r.currentSens > 0 ? Math.abs(Math.log(fittedPeak / r.currentSens)) : 0;
    let leadText;
    if (r.choseCurrent) {
      if (fitGap < 0.035) leadText = `The fitted peak sits within 3% of ${fmtSens(r.currentSens)} — keeping your current sensitivity is the right call.`;
      else if (conf && conf.delta < 0) leadText = `Your current ${fmtSens(r.currentSens)} beat the fitted peak (${fmtSens(fittedPeak)}) in the blind confirmation, and the curve did not separate them clearly — so we recommend keeping ${fmtSens(r.currentSens)}.`;
      else leadText = `The response curve was too flat or noisy to justify changing ${fmtSens(r.currentSens)} — so we recommend keeping your current sensitivity.`;
    } else if (label === "Low") {
      const range = `${fmtSens(r.uncertainty?.lowSens)}–${fmtSens(r.uncertainty?.highSens)}`;
      if (conf && conf.matchesRecommendation && conf.challengerIsCurrent && conf.delta >= 6) {
        leadText = `Blind confirmation favored ${fmtSens(r.recSens)} over ${fmtSens(r.currentSens)} by ${signed(conf.delta)} pts on ${(conf.tasks || []).map((t) => core.TASKS[t]?.label || t).join(" + ")}, but the peak is uncertain: confidence is Low (${r.confidence}%; ${noiseText}; 90% range ${range}). Try it with Undo available, or retest for a firmer read.`;
      } else {
        leadText = `The data did not pin down a reliable change from ${fmtSens(r.currentSens)} (Low confidence ${r.confidence}%; ${noiseText}; 90% range ${range}) — keeping your current sensitivity is the safer choice.`;
      }
    } else {
      leadText = `Best overall fit across ${r.countedTrials} scored hipfire trials: ${fmtSens(r.recSens)} instead of ${fmtSens(r.currentSens)}.`;
    }
    const headline = r.choseCurrent ? "Your current sensitivity holds up." : label === "Low" ? "Worth testing — low confidence." : "Your sensitivity is ready.";
    return `<div class="sf-screen sf-results">
      <header class="sf-res-head">
        <div class="sf-hero-copy">
          <div class="sf-eyebrow"><span class="sf-dot"></span> ${live ? "Calibration complete" : "Saved calibration"} · ${esc(goalLabel(r.goal))} · ${esc(modeLabel(r.mode))}</div>
          <h1 id="sf-title">${headline}</h1>
          <p class="sf-lead">${esc(leadText)}${!live ? ` Saved ${fmtDateTime(r.finishedAt || r.createdAt)}${outcome ? " · " + outcome : ""}.` : ""}</p>
        </div>
        <div class="sf-res-head-actions sf-clickable">
          <button type="button" class="sf-btn sf-btn-ghost" data-action="back-intro">← Setup &amp; history</button>
          <button type="button" class="sf-close" data-action="close" aria-label="Close results">✕</button>
        </div>
      </header>
      <section class="sf-card sf-res-hero ${r.choseCurrent ? "is-keep" : ""}">
        <div class="sf-rec-main">
          <span class="sf-label">${r.choseCurrent ? "Recommended: keep your current sensitivity" : "Recommended VALORANT hipfire sensitivity"}</span>
          <div class="sf-rec-number">${fmtSens(r.recSens)}</div>
          <div class="sf-rec-sub">
            <span class="sf-conf sf-conf-${esc(label.toLowerCase())}">${esc(label)} confidence · ${r.confidence}%</span>
            <span class="sf-chip">was ${fmtSens(r.currentSens)}</span>
            ${r.choseCurrent ? `<span class="sf-chip">current kept</span>` : ""}
            ${!r.choseCurrent && (r.recommendationSource === "confirmation" || r.confirmation?.matchesRecommendation) ? `<span class="sf-chip sf-chip-hot">blind-tested</span>` : ""}
            ${applied ? `<span class="sf-chip sf-chip-hot">Applied</span>` : kept ? `<span class="sf-chip">Kept current</span>` : ""}
          </div>
        </div>
        <div class="sf-stat-grid">
          <div><span>eDPI</span><b>${r.edpi}</b></div>
          <div><span>cm / 360°</span><b>${Number(r.cm360).toFixed(1)}</b></div>
          <div><span>counts / 360°</span><b>${r.counts360}</b></div>
          <div><span>90% range</span><b>${fmtSens(r.uncertainty?.lowSens)}–${fmtSens(r.uncertainty?.highSens)}</b></div>
        </div>
        <div class="sf-rec-actions sf-clickable">
          <button type="button" class="sf-btn${r.choseCurrent ? "" : " sf-btn-primary sf-btn-lg"}" data-action="apply" ${applied ? "disabled" : ""}>${applied ? "Applied ✓" : "Apply " + (r.mode === "adsScope" ? "hipfire + ADS/scope" : "sensitivity")}</button>
          <button type="button" class="sf-btn${r.choseCurrent ? " sf-btn-primary sf-btn-lg" : ""}" data-action="keep">${applied ? "Keep current (revert)" : "Keep current"}</button>
          ${applied ? `<button type="button" class="sf-btn sf-btn-ghost" data-action="undo-apply">Undo apply</button>` : ""}
          <button type="button" class="sf-btn" data-action="retest">Retest</button>
          <span class="sf-spacer"></span>
          <button type="button" class="sf-btn sf-btn-ghost" data-action="export">Export JSON</button>
          <button type="button" class="sf-btn sf-btn-ghost" data-action="copy-share">Copy summary</button>
        </div>
        <p class="sf-status sf-clickable" id="sf-result-status" role="status" aria-live="polite">${esc(resultStatusText())}</p>
      </section>
      <div class="sf-res-grid">
        <section class="sf-card sf-curve-card">
          <div class="sf-card-head"><h2>Performance curve</h2><span>Score 0–100 vs log sensitivity · dots are task-adjusted trials</span></div>
          ${renderCurveSvg(r)}
          <div class="sf-legend">
            <span><i style="background:#38bdf8"></i>Coarse</span><span><i style="background:#a78bfa"></i>Refine</span>
            <span><i style="background:#f472b6"></i>Fine-tune</span><span><i style="background:#fbbf24"></i>Confirm</span>
            <span><i class="sf-legend-line cur"></i>Current</span><span><i class="sf-legend-line rec"></i>Recommended</span>
          </div>
        </section>
        <aside class="sf-card sf-improve-card">
          <div class="sf-card-head"><h2>Expected improvement</h2><span>${imp.measured ? "Measured on blind confirmation" : "Model estimate"}</span></div>
          <div class="sf-beforeafter">
            <div class="sf-ba-row"><span>Current · ${fmtSens(r.currentSens)}</span><div class="sf-ba-track"><i style="width:${clamp(Number(imp.beforeScore) || 0, 0, 100)}%"></i></div><b>${fmtScore(imp.beforeScore)}</b></div>
            <div class="sf-ba-row is-rec"><span>Recommended · ${fmtSens(r.recSens)}</span><div class="sf-ba-track"><i style="width:${clamp(Number(imp.afterScore) || 0, 0, 100)}%"></i></div><b>${fmtScore(imp.afterScore)}</b></div>
          </div>
          <div class="sf-improve-big ${imp.points < 0 ? "is-negative" : ""}"><b>${signed(imp.points)} pts</b><span>${signed(imp.percent)}%</span></div>
          <p class="sf-small">${r.choseCurrent ? (fitGap < 0.035 ? "The blind confirmation compared the fitted peak with your current sensitivity; they are effectively the same." : "The blind confirmation and curve did not show a reliable enough gain to justify changing your sensitivity — keeping the current value avoids chasing noise.") : imp.measured ? "Before and after were both played blind on your two confirmation tasks." : "Model prediction on your goal tasks. The blind confirmation compared the recommended and challenger sensitivities directly."}</p>
          ${conf ? `<div class="sf-confirm-box"><b>Blind confirmation</b><div class="sf-confirm-cols"><span>${r.choseCurrent ? "Fitted peak" : "Recommended"} ${fmtSens(conf.recSens)}<strong>${fmtScore(conf.recScore)}</strong></span><span>${conf.challengerIsCurrent ? "Current" : "Challenger"} ${fmtSens(conf.challengerSens)}<strong>${fmtScore(conf.challengerScore)}</strong></span></div><small>Δ ${signed(conf.delta)} pts on ${esc((conf.tasks || []).map((t) => core.TASKS[t]?.label || t).join(" + "))} · 2 trials each, blind codes${Array.isArray(conf.taskDeltas) && conf.taskDeltas.length ? ` · Tasks: ${conf.taskDeltas.map((t) => `${esc(core.TASKS[t.taskId]?.short || t.taskId)} ${signed(t.delta)}`).join(" / ")}${conf.consistent === false ? " — split (treat as inconclusive)" : ""}` : ""}.</small></div>` : ""}
          <p class="sf-small sf-uncertainty">90% range ${fmtSens(r.uncertainty?.lowSens)}–${fmtSens(r.uncertainty?.highSens)} · profile uncertainty ±${(Number(r.uncertainty?.seUi ?? r.uncertainty?.seLog ?? 0) * 100).toFixed(1)}% · fit R² ${Number(r.fit?.r2 ?? 0).toFixed(2)}.</p>
          <p class="sf-small sf-noise-check" data-sf-noise>Noise check: ${profileText} · residual scatter σ ${Number(noise.residualSigma ?? r.fit?.sigma ?? 0).toFixed(2)} pts · R² ${Number(noise.r2 ?? r.fit?.r2 ?? 0).toFixed(2)} · ${noise.outlierCount ?? 0} noisy trial(s)${noise.outlierThreshold ? ` outside ${Number(noise.outlierThreshold).toFixed(1)} pts` : ""}${noise.driftFlag ? ` · session drift ${Number(noise.driftPoints) > 0 ? "+" : ""}${Number(noise.driftPoints).toFixed(1)} pts (warm-up/fatigue)` : ""} · ${r.countedTrials ?? 0}/${r.trialCount ?? 0} trials scored.${label === "Low" ? " Low confidence reflects wide peak uncertainty, noisy scatter and/or session drift — retest before trusting a small gain." : noise.driftFlag ? " Session drift lowered confidence — retest when fresh for a sharper curve." : " Lower uncertainty and scatter mean a sharper, more trustworthy curve."}</p>
        </aside>
      </div>
      ${zoomBlock(r)}
      <section class="sf-card sf-task-card">
        <div class="sf-card-head"><h2>Per-task breakdown</h2><span>Observed means across all trials · predicted at current vs recommended</span></div>
        ${taskTable(r)}
      </section>
      ${coachingBlock(r)}
      ${historyBlock(r)}
      ${detailsHtml(r)}
      <footer class="sf-footer">Your settings are only changed by Apply. Keep leaves hipfire, ADS and Scoped untouched. Data stays on this device; the app's Backups include Finder history and paused sessions.</footer>
    </div>`;
  }

  // ---------- events ----------
  function onInput(e) {
    const t = e.target;
    if (t.id === "sf-dpi" || t.id === "sf-sens") {
      ui.form[t.id === "sf-dpi" ? "dpi" : "sens"] = t.value;
      if (ui.form.errors[t.id === "sf-dpi" ? "dpi" : "sens"]) { delete ui.form.errors[t.id === "sf-dpi" ? "dpi" : "sens"]; }
      previewNumbers();
    }
  }
  function onChange(e) {
    const t = e.target;
    if (t.name === "sf-goal" || t.name === "sf-mode") {
      if (t.name === "sf-goal") ui.form.goal = t.value === "novice" ? "novice" : "experienced";
      else ui.form.mode = t.value === "adsScope" ? "adsScope" : "hipfire";
      render();
      const again = $(`input[name="${t.name}"][value="${t.value}"]`);
      if (again) again.focus({ preventScroll: true });
    }
  }
  function onSubmit(e) {
    if (e.target.id !== "sf-setup-form") return;
    e.preventDefault();
    if (loadActive()) return;
    const check = validateForm();
    if (!check.ok) {
      ui.lastError = "Fix the highlighted fields to start calibration.";
      previewNumbers();
      const first = $(`#sf-${Object.keys(check.errors)[0]}`);
      if (first) first.focus();
      const errEl = $("#sf-form-error"); if (errEl) errEl.textContent = ui.lastError;
      return;
    }
    ui.lastError = "";
    startSession({ currentSens: check.sens, dpi: check.dpi, goal: ui.form.goal, mode: ui.form.mode });
  }
  function onClick(e) {
    const btn = e.target.closest("[data-action]");
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    if (action !== "close" && action !== "back-intro" && action !== "open-confirm-abort") e.stopPropagation();
    switch (action) {
      case "close": closeFinder(); break;
      case "resume": resumeSession(); break;
      case "discard": ui.confirmDiscard = true; render(); break;
      case "confirm-discard": discardActive(); break;
      case "cancel-confirm": ui.confirmAbort = false; ui.confirmDiscard = false; ui.confirmClearHistory = false; render(); break;
      case "open-confirm-abort": ui.confirmAbort = true; render(); break;
      case "confirm-abort": void performAbort(); break;
      case "pause": pauseSession("user"); break;
      case "retry-trial": retryTrial(); break;
      case "apply": void applyCurrent(); break;
      case "keep": void keepCurrent(); break;
      case "undo-apply": void undoApply(null); break;
      case "retest": if (ui.result) retestFrom(ui.result); break;
      case "retest-ads": if (ui.result) retestFrom(ui.result, { mode: "adsScope" }); break;
      case "export": void exportCurrentResult(); break;
      case "copy-share": void copyShareSummary(); break;
      case "back-intro": {
        if (ui.screen === "results") {
          ui.screen = "intro"; ui.modal = true; ui.result = null; ui.applyState = null; ui.confirmAbort = false;
          ui.form = ui.form || defaultForm(); ui.lastError = ""; ui.shouldFocus = true; render();
        }
        break;
      }
      case "view-history": viewHistory(btn.dataset.id); break;
      case "retest-history": { const h = getHistory().find((x) => x.sessionId === btn.dataset.id); if (h) retestFrom(h); break; }
      case "clear-history": if (!getHistory().length) break; ui.confirmClearHistory = true; render(); break;
      case "confirm-clear-history": try { localStorage.removeItem(HISTORY_KEY); } catch {} ui.confirmClearHistory = false; render(); break;
      case "cancel-abort": ui.confirmAbort = false; render(); break;
      default: break;
    }
  }
  function onKeydown(e) {
    if (!ui.root || ui.root.hidden) return;
    if (ui.screen === "running") return;
    if (e.key === "Escape") {
      e.preventDefault(); e.stopPropagation();
      if (ui.confirmAbort) { ui.confirmAbort = false; render(); return; }
      if (ui.confirmDiscard) { ui.confirmDiscard = false; render(); return; }
      if (ui.confirmClearHistory) { ui.confirmClearHistory = false; render(); return; }
      closeFinder(); return;
    }
    if (e.key === "Tab") {
      const list = $$('button:not([disabled]), input:not([disabled]), select, textarea, a[href], summary, [tabindex]:not([tabindex="-1"])', ui.dialog)
        .filter((el) => el.offsetParent !== null && !el.hidden && getComputedStyle(el).visibility !== "hidden");
      if (!list.length) { e.preventDefault(); ui.dialog.focus(); return; }
      const first = list[0], last = list[list.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === ui.dialog || !ui.dialog.contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !ui.dialog.contains(active))) { e.preventDefault(); first.focus(); }
    }
  }
  function openFinder() {
    initDom();
    ui.prevFocus = document.activeElement;
    ui.form = defaultForm(); ui.lastError = ""; ui.confirmAbort = false; ui.confirmDiscard = false; ui.confirmClearHistory = false;
    ui.screen = "intro"; ui.modal = true; ui.shouldFocus = true;
    // If a session was left paused by a page reload, open straight on the paused screen so Resume is one click.
    const a = loadActive();
    ui.engine = null; ui.pendingTrial = null;
    if (a && a.active?.uiScreen === "paused") {
      ui.engine = a.engine; ui.screen = "paused"; ui.phase = "paused";
    }
    ui.form = defaultForm();
    render();
    return { screen: ui.screen, hasActive: !!a };
  }
  function closeFinder() {
    if (ui.screen === "running") {
      // Closing during a running session pauses it (does not lose progress).
      ui.closeAfterPause = true; pauseSession("closed"); return;
    }
    ui.engine = null; ui.pendingTrial = null;
    ui.screen = "closed"; ui.modal = false; ui.applyState = null; ui.confirmAbort = false; ui.confirmDiscard = false; ui.confirmClearHistory = false;
    const prev = ui.prevFocus; ui.prevFocus = null;
    render(); dispatchState();
    try { if (prev && prev.isConnected) prev.focus({ preventScroll: true }); } catch {}
  }
  function updateLobbyButton() {
    if (!ui.root) return;
    const has = !!loadActive();
    for (const btn of $$(".es-finder-launch, [data-finder-launch]")) {
      btn.classList.toggle("has-session", has);
      btn.classList.toggle("is-open", ui.screen !== "closed");
      const label = btn.querySelector(".es-finder-launch-label");
      if (label) label.textContent = has ? "Resume Finder" : "Sensitivity Finder";
      btn.title = has ? "Sensitivity Finder — session in progress" : "Sensitivity Finder — guided blind sensitivity calibration";
      btn.setAttribute("aria-label", has ? "Resume Sensitivity Finder session" : "Open Sensitivity Finder");
    }
  }

  // Restore the original sensitivity if a previous page life ended mid-session (crash/reload safeguard).
  async function restoreLeftoverSensitivity() {
    const a = loadActive();
    if (!a) return;
    const start = Number(a.engine?.state?.startSens);
    if (!Number.isFinite(start) || start <= 0) return;
    if (ui.screen === "running") return;
    if (!lobbyReady()) return;
    let did = false;
    if (Math.abs(getTrainerSens() - start) > 0.0008) {
      note("restoring leftover trial sensitivity " + start);
      await restoreTrainerSens(start); did = true;
    }
    const cur = readAimMultipliers();
    const st = a.engine.state;
    if (Math.abs(Number(st.currentAds ?? 1) - cur.ads) > 0.005 || Math.abs(Number(st.currentScoped ?? 1) - cur.scoped) > 0.005) {
      await restoreZoomForState(st); did = true;
      if (ui.engine) await restoreTrainerSens(start);
    }
    if (did) note("restored leftover session settings");
  }
  function handleStorageEvent() { dispatchState(); }

  // ---------- boot ----------
  initDom();
  ui.form = defaultForm();
  updateLobbyButton();
  dispatchState();
  window.addEventListener("storage", handleStorageEvent);
  // Poll from startup so the lobby button label stays current and any leftover blind-trial
  // sensitivity is restored as soon as the lobby mounts (and re-checked), rather than lingering
  // visibly in the lobby input until a fixed late timer fires.
  (function bootRestoreLoop() {
    let tries = 0;
    const tick = async () => {
      tries += 1;
      updateLobbyButton();
      if (ui.screen !== "running" && lobbyReady()) {
        try { await restoreLeftoverSensitivity(); } catch {}
      }
      if (tries < 90) setTimeout(tick, tries < 30 ? 60 : 250);
    };
    tick();
  })();

  window.__aimFinder = {
    open: openFinder, close: closeFinder, hasActiveSession: () => !!loadActive(), updateLobbyButton,
    start: startSession, resume: resumeSession, pause: pauseSession, abort: performAbort, retry: retryTrial,
    apply: applyCurrent, keep: keepCurrent, undo: () => undoApply(null), export: exportCurrentResult, copy: copyShareSummary,
    viewHistory, retest: () => ui.result && retestFrom(ui.result),
    getScreen: () => ui.screen, getPhase: () => ui.phase,
    currentTrial: () => ui.pendingTrial ? JSON.parse(JSON.stringify(ui.pendingTrial)) : null,
    engineState: () => ui.engine ? ui.engine.toJSON() : ui.finishedState,
    getResult: () => ui.result, getHistory: getHistory, lastExport: () => ui.lastExport, lastCopied: () => ui.lastCopied,
    debug: () => ({ screen: ui.screen, phase: ui.phase, awaitingResult: ui.awaitingResult, lastError: ui.lastError, notes: ui.debug.notes.slice(-20), testMode: TEST_MODE }),
  };
})();
