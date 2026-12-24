// Aim Analysis page UI + persistence.
// Listens to aim-round-complete (worker shotAnalysis), saves every session in localStorage
// (`es-aim-analysis-v1`) and renders:
//   - Tools > Aim Analysis panel: session history, directional miss map (bullet vs crosshair),
//     spare-shot exclusion, noise context, per-kill aim paths (SVG) and a detailed shot table;
//   - a compact card on the results screen with the saved round summary.
// Persistence is trimmed oldest-first only when the browser storage quota would be exceeded.
(() => {
  if (window.__aimAnalysis) return;
  const core = window.__aimAnalysisCore;
  if (!core) { console.error("Aim Analysis: core script missing"); return; }

  const STORAGE_KEY = core.STORAGE_KEY;
  const MAX_SESSIONS = core.MAX_STORED_SESSIONS;
  const MAX_CHARS = core.MAX_STORE_CHARS;
  const DIRECTION_ORDER = core.DIRECTION_ORDER;
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const escAttr = esc;
  const num = (v, digits = 1) => Number.isFinite(Number(v)) ? Number(v).toFixed(digits).replace(/\.0+$/, "") : "–";
  const pct = (v, digits = 0) => Number.isFinite(Number(v)) ? `${Number(v).toFixed(digits)}%` : "–";
  const ms = (v) => Number.isFinite(Number(v)) ? `${Math.round(Number(v))} ms` : "–";
  const yes = (v, a = "Yes", b = "No") => v ? a : b;

  let store = loadStore();
  let selectedId = store.sessions[0]?.id ?? null;
  let panel = null;        // { root, sessions, detail, count, status }
  let dirMode = "bullet";  // "bullet" | "aim" | "trueAim"
  let shotFilter = "all";  // "all" | "misses" | "hits" | "spares"
  let saveState = { ok: true, bytes: 0, dropped: 0, error: null, at: 0 };
  try { saveState.bytes = (localStorage.getItem(core.STORAGE_KEY) || "").length; saveState.dropped = store.dropped || 0; } catch {}
  let lastExport = null;
  let resultCard = null;

  function loadStore() {
    try { return core.normalizeStore(localStorage.getItem(STORAGE_KEY)); }
    catch { return core.normalizeStore(null); }
  }

  function persistStore() {
    let dropped = 0, ok = false, bytes = 0, error = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        const raw = JSON.stringify(store);
        bytes = raw.length;
        localStorage.setItem(STORAGE_KEY, raw);
        ok = true;
        break;
      } catch (err) {
        error = String(err?.message || err);
        if (store.sessions.length > 1) {
          store.sessions.pop();
          dropped += 1;
          store.dropped = (store.dropped || 0) + 1;
        } else break;
      }
    }
    saveState = { ok, bytes, dropped, error, at: Date.now() };
    return saveState;
  }

  function emitUpdate(session) {
    try {
      window.dispatchEvent(new CustomEvent("aim-analysis-updated", { detail: { count: store.sessions.length, latestId: store.sessions[0]?.id ?? null, sessionId: session?.id ?? null, save: { ...saveState } } }));
    } catch {}
  }

  function selectedSession() {
    return store.sessions.find((s) => s.id === selectedId) || store.sessions[0] || null;
  }

  function shortDate(at) {
    const d = new Date(at);
    if (!Number.isFinite(d.getTime())) return "";
    const now = new Date();
    const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === now.toDateString()) return `Today ${time}`;
    return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
  }

  function directionBiasText(bias) {
    const h = Number(bias?.meanH) || 0, v = Number(bias?.meanV) || 0;
    if (!bias?.count) return "No misses yet";
    const hDir = h >= 0 ? "right" : "left", vDir = v >= 0 ? "above" : "below";
    return `${num(Math.abs(h), 2)}° ${hDir}, ${num(Math.abs(v), 2)}° ${vDir}`;
  }

  // ---------- ingestion ----------
  function ingestDetail(detail) {
    if (!detail) return null;
    const at = Number.isFinite(detail.at) ? detail.at : Date.now();
    // The same round-complete event can arrive twice; never store it twice.
    const duplicate = store.sessions.find((s) => s.at === at && s.source === "live");
    if (duplicate) return duplicate;
    let id = `sa-${at.toString(36)}`;
    let n = 2;
    while (store.sessions.some((s) => s.id === id)) id = `sa-${at.toString(36)}-${n++}`;
    let session;
    try { session = core.createSessionFromRound(detail, { id, at, source: "live" }); }
    catch (err) { console.warn("Aim Analysis: could not read round", err); return null; }
    const added = core.addSessionToStore(store, session, { maxSessions: MAX_SESSIONS, maxChars: MAX_CHARS, now: at });
    store = added.store;
    saveState = persistStore();
    selectedId = session.id;
    emitUpdate(session);
    if (panel?.root && !panel.root.hidden) renderPanel();
    checkResultCard(true);
    return session;
  }

  function removeSession(id) {
    const before = store.sessions.length;
    store.sessions = store.sessions.filter((s) => s.id !== id);
    if (!store.sessions.some((s) => s.id === selectedId)) selectedId = store.sessions[0]?.id ?? null;
    if (store.sessions.length !== before) { saveState = persistStore(); emitUpdate(null); if (panel?.root && !panel.root.hidden) renderPanel(); }
    return store.sessions.length !== before;
  }

  function clearSessions() {
    store = core.normalizeStore(null);
    selectedId = null;
    saveState = persistStore();
    emitUpdate(null);
    if (panel?.root && !panel.root.hidden) renderPanel();
    return true;
  }

  function exportText(session) {
    const payload = session
      ? { app: "openVaim", kind: "aim-analysis-session", version: core.VERSION, exportedAt: new Date().toISOString(), session }
      : { app: "openVaim", kind: "aim-analysis-history", version: core.VERSION, exportedAt: new Date().toISOString(), sessions: store.sessions };
    return JSON.stringify(payload, null, 2);
  }

  function downloadText(filename, text) {
    try {
      const blob = new Blob([text], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url; a.download = filename; a.style.display = "none";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      return { ok: true, path: null, download: true };
    } catch (err) { return { ok: false, error: String(err?.message || err) }; }
  }

  async function exportSelected(session = null) {
    const target = session || selectedSession();
    if (!target) return { ok: false, error: "No session to export." };
    const text = exportText(target);
    const safeName = String(target.name || "session").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "session";
    const filename = `openvaim-aim-${safeName}-${target.id}.json`;
    let result;
    try {
      if (window.__aimDesktop?.analysis?.export) result = await window.__aimDesktop.analysis.export(filename, text);
      else result = downloadText(filename, text);
    } catch (err) { result = { ok: false, error: String(err?.message || err) }; }
    lastExport = { ...result, filename, at: Date.now() };
    setStatus(result?.ok ? `Exported ${result.path || filename}` : `Export failed: ${result?.error || "cancelled"}`, !result?.ok);
    return lastExport;
  }

  async function copySelected(session = null) {
    const target = session || selectedSession();
    if (!target) return { ok: false, error: "No session to copy." };
    const text = exportText(target);
    let ok = false;
    try {
      if (window.__aimDesktop?.analysis?.copy) ok = await window.__aimDesktop.analysis.copy(text);
      else if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); ok = true; }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); ta.remove();
      } catch { ok = false; }
    }
    setStatus(ok ? "Copied session JSON to the clipboard." : "Could not copy to the clipboard.", !ok);
    return { ok, text };
  }

  function setStatus(text, bad = false) {
    if (!panel?.status) return;
    panel.status.textContent = text || "";
    panel.status.classList.toggle("is-bad", !!bad);
  }

  // ---------- panel ----------
  function ensurePanel() {
    if (panel?.root) return panel;
    const root = document.createElement("div");
    root.id = "es-aim-analysis-root";
    root.className = "es-aa-root";
    root.hidden = true;
    root.innerHTML = `<div class="es-aa-shade" data-aa-close></div>
      <section class="es-aa-dialog" role="dialog" aria-modal="true" aria-labelledby="es-aa-title">
        <header class="es-aa-head">
          <div><h2 id="es-aa-title">Aim Analysis</h2><p>Directional miss map, spare-shot exclusion and the aim path to every kill. Every round is saved automatically.</p></div>
          <button type="button" class="es-aa-x" data-aa-close aria-label="Close Aim Analysis">✕</button>
        </header>
        <div class="es-aa-body">
          <aside class="es-aa-side" aria-label="Saved sessions">
            <div class="es-aa-side-head"><span>Sessions</span><span class="es-aa-count" data-aa-count>0</span></div>
            <div class="es-aa-sessions" data-aa-sessions></div>
            <div class="es-aa-side-foot"><button type="button" data-aa-act="clear">Clear history</button><span class="es-aa-save" data-aa-save></span></div>
          </aside>
          <main class="es-aa-main"><div class="es-aa-detail" data-aa-detail></div></main>
        </div>
      </section>`;
    document.body.appendChild(root);
    panel = {
      root,
      sessions: root.querySelector("[data-aa-sessions]"),
      detail: root.querySelector("[data-aa-detail]"),
      count: root.querySelector("[data-aa-count]"),
      save: root.querySelector("[data-aa-save]"),
      status: null,
      confirmClear: false,
    };
    root.addEventListener("mousedown", (event) => { if (event.target.matches?.("[data-aa-close]")) closePanel(); });
    for (const type of ["keydown", "keyup", "keypress"]) {
      root.addEventListener(type, (event) => {
        if (type === "keydown" && event.key === "Escape") { event.preventDefault(); closePanel(); }
        event.stopPropagation();
      });
    }
    root.addEventListener("click", onClick);
    return panel;
  }

  function openPanel(sessionId) {
    const p = ensurePanel();
    if (sessionId && store.sessions.some((s) => s.id === sessionId)) selectedId = sessionId;
    if (!selectedId) selectedId = store.sessions[0]?.id ?? null;
    p.root.hidden = false;
    p.confirmClear = false;
    document.body.classList.add("es-aa-open");
    renderPanel();
    requestAnimationFrame(() => { try { p.root.querySelector(".es-aa-x")?.focus({ preventScroll: true }); } catch {} });
  }

  function closePanel() {
    if (!panel?.root) return;
    panel.root.hidden = true;
    panel.confirmClear = false;
    document.body.classList.remove("es-aa-open");
  }

  function renderPanel() {
    if (!panel) return;
    panel.count.textContent = String(store.sessions.length);
    panel.save.textContent = saveState.ok ? `${store.sessions.length} saved · ${(saveState.bytes / 1024).toFixed(0)} KB` : "Storage full";
    panel.save.classList.toggle("is-bad", !saveState.ok);
    renderSessionList();
    renderDetail();
  }

  function renderSessionList() {
    if (!panel) return;
    if (!store.sessions.length) {
      panel.sessions.innerHTML = `<p class="es-aa-empty-side">No rounds yet.</p>`;
      return;
    }
    panel.sessions.innerHTML = store.sessions.map((s) => {
      const sum = s.summary || {};
      const shots = sum.shots || {};
      const kills = sum.kills?.count ?? 0;
      return `<button type="button" class="es-aa-session${s.id === selectedSession()?.id ? " is-on" : ""}" data-aa-select="${escAttr(s.id)}">
        <span class="es-aa-session-top"><b>${esc(s.name || "Training round")}</b><time>${esc(shortDate(s.at))}</time></span>
        <span class="es-aa-session-meta">${esc(String(s.weapon || "—").toUpperCase())}${s.durationSec ? ` · ${num(s.durationSec, 1)}s` : ""}${s.scoring ? ` · ${esc(s.scoring)}` : ""}</span>
        <span class="es-aa-session-line"><b>${pct(shots.accuracyPct)}</b> hit · ${shots.misses ?? 0} miss · ${shots.spares ?? 0} spare · ${kills} kill${kills === 1 ? "" : "s"}</span>
      </button>`;
    }).join("");
  }

  function statTile(key, label, value, sub = "") {
    return `<div class="es-aa-stat" data-aa-stat="${escAttr(key)}"><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(sub)}</small></div>`;
  }

  function directionGridHtml(stats) {
    const counts = stats.counts || {}, byDir = stats.byDirection || {};
    let max = 1;
    for (const d of DIRECTION_ORDER) if (d !== "center") max = Math.max(max, counts[d] || 0);
    const cells = DIRECTION_ORDER.map((d) => {
      const c = counts[d] || 0;
      const isCenter = d === "center";
      const intensity = isCenter ? 0 : c / max;
      const face = core.directionLabel(d);
      return `<div class="es-aa-cell${isCenter ? " is-center" : ""}${c > 0 ? " has-misses" : ""}" data-aa-dir="${escAttr(d)}" data-aa-count="${c}" style="--aa-i:${intensity.toFixed(3)}">
        <b>${c}</b><span>${esc(isCenter ? "Misses" : face)}</span>${isCenter ? "" : `<small>${num(byDir[d]?.meanDeg, 2)}° avg</small>`}
      </div>`;
    }).join("");
    return `<div class="es-aa-grid" data-aa-grid role="group" aria-label="Miss directions">${cells}</div>`;
  }

  function directionBarsHtml(stats) {
    const counts = stats.counts || {}, byDir = stats.byDirection || {};
    return DIRECTION_ORDER.filter((d) => d !== "center").map((d) => {
      const c = counts[d] || 0;
      if (!c) return "";
      const share = stats.count ? (c / stats.count) * 100 : 0;
      return `<div class="es-aa-dirbar" data-aa-dirbar="${escAttr(d)}"><span class="es-aa-dirbar-name">${esc(core.directionLabel(d))}</span><span class="es-aa-dirbar-track"><i style="width:${share.toFixed(1)}%"></i></span><b>${c}</b><small>${num(byDir[d]?.meanDeg, 2)}° avg</small></div>`;
    }).join("");
  }

  function aimPathSvg(kill, sessionId) {
    const trail = Array.isArray(kill.trail) ? kill.trail.filter((p) => Array.isArray(p) && p.length >= 4 && Number.isFinite(p[1]) && Number.isFinite(p[2])) : [];
    const W = 240, H = 158, cx = W / 2, cy = H / 2 + 3;
    if (trail.length < 2) {
      return `<div class="es-aa-nopath" data-aa-svg="empty">No aim samples for this kill.</div>`;
    }
    const radius = Math.max(0.05, Number(kill.approach?.targetRadiusDeg) || Number(trail[trail.length - 1][3]) || 0.5);
    let extent = radius * 1.35;
    for (const p of trail) extent = Math.max(extent, Math.abs(p[1]) * 1.08, Math.abs(p[2]) * 1.08);
    extent = Math.max(extent, 0.5);
    const scale = Math.min((W / 2 - 12) / extent, (H / 2 - 12) / extent);
    const sx = (x) => cx + x * scale;
    const sy = (y) => cy - y * scale;
    const pts = trail.map((p) => [sx(p[1]), sy(p[2])]);
    const poly = pts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    const start = pts[0], end = pts[pts.length - 1];
    const gradId = `es-aa-grad-${String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "")}-${kill.id}`;
    const ringR = Math.max(3, radius * scale);
    // Accuracy rings at 1x and 2x target radius; path is coloured pale (start) -> red (kill).
    return `<svg class="es-aa-svg" data-aa-svg="aim-path" viewBox="0 0 ${W} ${H}" role="img" aria-label="Aim path from ${num(kill.approach?.startErrorDeg, 1)} degrees ${core.directionLabel(kill.approach?.entryDirection || 'center')} to the target; ${kill.approach?.corrections ?? 0} readjustments">
      <defs><linearGradient id="${gradId}" gradientUnits="userSpaceOnUse" x1="${start[0].toFixed(1)}" y1="${start[1].toFixed(1)}" x2="${end[0].toFixed(1)}" y2="${end[1].toFixed(1)}">
        <stop offset="0" stop-color="#7ed0f5"/><stop offset="0.6" stop-color="#ffd166"/><stop offset="1" stop-color="#ff4655"/>
      </linearGradient></defs>
      <rect class="es-aa-svg-bg" x="0" y="0" width="${W}" height="${H}" rx="4"/>
      <line class="es-aa-svg-axis" x1="${cx}" y1="8" x2="${cx}" y2="${H - 8}"/>
      <line class="es-aa-svg-axis" x1="8" y1="${cy}" x2="${W - 8}" y2="${cy}"/>
      <circle class="es-aa-svg-target" cx="${cx}" cy="${cy}" r="${ringR.toFixed(1)}"/>
      <circle class="es-aa-svg-ring2" cx="${cx}" cy="${cy}" r="${Math.min(W, H).toFixed(1)}" opacity="0"/>
      <polyline class="es-aa-svg-path" points="${poly}" fill="none" stroke="url(#${gradId})"/>
      ${pts.filter((_, i) => i > 0 && i < pts.length - 1 && i % Math.max(1, Math.floor(pts.length / 10)) === 0).map((p) => `<circle class="es-aa-svg-dot" cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="2"/>`).join("")}
      <circle class="es-aa-svg-start" cx="${start[0].toFixed(1)}" cy="${start[1].toFixed(1)}" r="4"/>
      <circle class="es-aa-svg-end" cx="${end[0].toFixed(1)}" cy="${end[1].toFixed(1)}" r="4.5"/>
      <text class="es-aa-svg-label" x="8" y="14">start ${num(kill.approach?.startErrorDeg, 1)}° ${esc(core.directionLabel(kill.approach?.entryDirection || "center"))}</text>
      <text class="es-aa-svg-label" x="${W - 8}" y="${H - 7}" text-anchor="end">${num(kill.approach?.durationMs, 0)} ms · ${kill.approach?.corrections ?? 0} corr.</text>
    </svg>`;
  }

  function killCardHtml(kill, index, sessionId) {
    const a = kill.approach || {};
    const badges = [];
    if (kill.firstShotKill) badges.push('<span class="es-aa-badge is-good">1-tap</span>');
    if (kill.headshot) badges.push('<span class="es-aa-badge is-head">Headshot</span>');
    else if (kill.hitPart) badges.push(`<span class="es-aa-badge">${esc(kill.hitPart)}</span>`);
    if (kill.targetMoving) badges.push(`<span class="es-aa-badge is-move">Moving ${num(kill.targetSpeedMps, 1)} m/s</span>`);
    if (kill.sprayAffected || Number(kill.recoilHeavyShots) > 0) badges.push(`<span class="es-aa-badge is-spray">Spray ${kill.recoilHeavyShots ?? 0}</span>`);
    if (kill.sparesAfter) badges.push(`<span class="es-aa-badge">${kill.sparesAfter} spare after</span>`);
    const stopLabel = a.stop === "over" ? "Overshot" : a.stop === "under" ? "Stopped short" : "On target";
    return `<article class="es-aa-kill" data-aa-kill="${escAttr(kill.id)}" data-aa-kill-index="${index}">
      <header class="es-aa-kill-head">
        <div><b class="es-aa-kill-title">Kill #${esc(kill.id)} · Target ${esc(kill.actorId ?? "?")}</b><span class="es-aa-kill-when">${num(kill.timeSec, 2)}s${kill.killTick != null ? ` · tick ${kill.killTick}` : ""}</span></div>
        <div class="es-aa-badges">${badges.join("")}</div>
      </header>
      <div class="es-aa-kill-body">
        <div class="es-aa-kill-chart">${aimPathSvg(kill, sessionId)}</div>
        <div class="es-aa-kill-info">
          <div class="es-aa-kill-metrics">
            <div><span>Shots → kill</span><b>${kill.shots ?? "–"}</b></div>
            <div><span>Shot → kill</span><b>${ms(kill.timeToKillMs)}</b></div>
            <div><span>Seen → 1st hit</span><b>${ms(kill.timeToFirstHitMs)}</b></div>
            <div><span>1st hit → kill</span><b>${ms(kill.firstHitToKillMs)}</b></div>
            <div><span>First-seen error</span><b>${kill.firstSeenErrorDeg == null ? "–" : `${num(kill.firstSeenErrorDeg, 2)}°`}</b></div>
            <div><span>Pre-aim hold</span><b>${kill.preAimHoldMs == null ? "–" : ms(kill.preAimHoldMs)}</b></div>
            <div><span>Aim duration</span><b>${ms(a.durationMs)}</b></div>
            <div><span>Path length</span><b>${num(a.pathDeg, 2)}°</b></div>
            <div><span>Path efficiency</span><b>${num(a.straightnessPct, 0)}%</b></div>
            <div><span>Readjustments</span><b>${a.corrections ?? 0}${a.corrections ? ` <small>(${a.xCorrections || 0}↔ ${a.yCorrections || 0}↕)</small>` : ""}</b></div>
            <div><span>Overshoot</span><b>${num(a.overshootDeg, 2)}° <small>(${num(a.overshootRatio, 2)}× radius)</small></b></div>
            <div><span>Stop</span><b>${esc(stopLabel)} <small>${a.stop === "under" ? `${num(a.undershootDeg, 2)}° short` : ""}</small></b></div>
            <div><span>Settle on target</span><b>${a.settleMs == null ? "not settled" : `${Math.round(a.settleMs)} ms before`}</b></div>
            <div><span>Peak speed</span><b>${num(a.peakSpeedDegPerSec, 0)}°/s <small>at -${num(a.peakSpeedBeforeEndMs, 0)} ms</small></b></div>
            <div><span>Final error (head)</span><b>${num(a.finalErrorDeg, 2)}°</b></div>
            <div><span>Enemy radius</span><b>${num(a.targetRadiusDeg, 2)}°</b></div>
          </div>
          <p class="es-aa-kill-line">Entered from <b>${esc(core.directionLabel(a.entryDirection || "center"))}</b> at ${num(a.startErrorDeg, 2)}°, peak ${num(a.peakSpeedDegPerSec, 0)}°/s, ${a.corrections ?? 0} readjustment${(a.corrections ?? 0) === 1 ? "" : "s"} · ${a.stop === "on" ? "settled inside enemy silhouette" : a.stop === "over" ? "overshot past the enemy" : "stopped before the enemy"}${kill.firstSeenSec != null ? ` · first seen ${num(kill.firstSeenSec, 2)}s${kill.firstSeenErrorDeg != null ? ` (${num(kill.firstSeenErrorDeg, 2)}° off target)` : ""}` : ""}${Number(kill.preAimHoldMs) > 0 ? ` · held ${Math.round(kill.preAimHoldMs)} ms before moving` : ""}${kill.timeToFirstHitMs != null ? ` · 1st hit ${Math.round(kill.timeToFirstHitMs)} ms after seen` : ""}${kill.firstHitToKillMs != null ? ` · kill ${Math.round(kill.firstHitToKillMs)} ms after 1st hit` : ""}${kill.trueAimEligible === false ? " · excluded from true-aim path aggregate" : ""}.</p>
        </div>
      </div>
    </article>`;
  }

  function shotRowHtml(s) {
    const resultLabel = s.kind === "hit" ? "Hit" : s.kind === "miss" ? "Miss" : s.kind === "spare" ? "Spare" : esc(s.kind);
    const firstHitTag = s.kind === "hit" && s.isFirstHit === true && !s.isFirstShot ? " · first hit" : "";
    const resultSub = (s.kind === "spare" ? (s.spareReason === "after-kill" ? `after kill${s.afterKillMs != null ? ` +${s.afterKillMs} ms` : ""}` : "no target") : (s.killShot ? "kill shot" : s.isFirstShot ? "first shot" : s.targetShotIndex != null ? `shot ${s.targetShotIndex + 1}` : "")) + firstHitTag;
    const direction = s.direction && s.direction !== "hit" ? core.directionLabel(s.direction) : "—";
    const aimDirection = s.aimDirection ? core.directionLabel(s.aimDirection) : "—";
    const aimNumbers = s.kind === "hit" && s.aimCenterH != null
      ? `center ${num(s.aimCenterH, 2)}° / ${num(s.aimCenterV, 2)}°`
      : `${num(s.aimH, 2)}° / ${num(s.aimV, 2)}°`;
    const notes = [];
    if (s.blinded) notes.push("blinded");
    if (s.playerMoving) notes.push("moving");
    if (s.targetMoving) notes.push("moving target");
    if (s.kind === "miss" && (Number(s.recoilSpreadDeg) || 0) > core.CLEAN_RECOIL_DEG) notes.push("recoil/spread");
    if (s.motionClass && s.motionClass !== "inline" && Number.isFinite(Number(s.leadLagDeg))) notes.push(`${s.motionClass} ${Math.abs(Number(s.leadLagDeg)).toFixed(1)}°`);
    else if (s.motionClass === "inline") notes.push("in line with motion");
    return `<tr class="es-aa-shot is-${escAttr(s.kind)}" data-aa-shot data-index="${escAttr(s.index)}" data-kind="${escAttr(s.kind)}" data-direction="${escAttr(s.direction || "")}" data-spare="${escAttr(s.spareReason || "")}">
      <td>${esc(s.index)}</td><td>${num(s.timeSec, 2)}s</td>
      <td><b class="es-aa-kind is-${escAttr(s.kind)}">${resultLabel}</b>${resultSub ? `<small>${esc(resultSub)}</small>` : ""}</td>
      <td>${s.targetId != null ? `#${esc(s.targetId)}` : "—"}<small>${esc(s.part || s.hitPart || "")}</small></td>
      <td><b>${esc(direction)}</b>${s.kind === "miss" ? `<small>${num(s.h, 2)}° / ${num(s.v, 2)}° · ${num(s.total, 2)}°</small>` : ""}</td>
      <td>${esc(aimDirection)}<small>${esc(aimNumbers)}</small></td>
      <td>${s.gapDeg != null ? `${num(s.gapDeg, 2)}°` : "—"}</td>
      <td>${num(s.recoilSpreadDeg, 2)}°<small>spread ${num(s.spreadDeg, 2)}°</small></td>
      <td>${s.targetMoving == null ? "—" : (s.targetMoving ? `moving ${num(s.targetSpeedMps, 1)}` : "still")}</td>
      <td>${esc(notes.join(", ") || "—")}</td>
    </tr>`;
  }

  function renderDetail() {
    if (!panel) return;
    const session = selectedSession();
    if (!session) {
      panel.detail.innerHTML = `<div class="es-aa-empty" data-aa-empty><h3>No rounds recorded yet</h3><p>Finish any drill and its directional misses, spare shots and per-kill aim paths are saved here automatically. You can also open this panel from Tools after a round.</p></div>`;
      panel.status = null;
      return;
    }
    const sum = session.summary || core.summarizeRound({ shots: [], kills: [] });
    const shots = sum.shots || {};
    const kills = sum.kills || {};
    const dirStats = dirMode === "trueAim" ? (sum.trueAimDirections || core.directionStats([], {})) : dirMode === "aim" ? sum.aimDirections : sum.directions;
    const clean = sum.cleanAimDirections || core.directionStats([], {});
    const analysisShots = Array.isArray(session.analysis?.shots) ? session.analysis.shots : [];
    const analysisKills = Array.isArray(session.analysis?.kills) ? session.analysis.kills : [];
    const filteredShots = analysisShots.filter((s) => {
      if (shotFilter === "all") return true;
      if (shotFilter === "misses") return s.kind === "miss";
      if (shotFilter === "hits") return s.kind === "hit";
      if (shotFilter === "spares") return s.kind === "spare";
      return true;
    });
    const biases = sum.bias || {};
    const noise = sum.noise || {};
    const moving = sum.moving || {};
    const precision = sum.trueAimPrecision || {};
    const engagements = sum.engagements || {};
    const biasInfo = dirMode === "trueAim"
      ? { label: "True-aim bias", value: biases.trueAim, note: "crosshair aim only; moving targets, spray/recoil and blinded shots excluded" }
      : dirMode === "aim"
      ? { label: "Crosshair bias", value: biases.aim, note: "crosshair direction at the shot; all misses" }
      : { label: "Bullet bias", value: biases.bullet, note: "actual bullet path" };
    const killCards = analysisKills.length
      ? analysisKills.map((k, i) => killCardHtml(k, i + 1, session.id)).join("")
      : `<p class="es-aa-note">No kills in this round. Kill paths appear as soon as an enemy dies.</p>`;
    const shotRows = filteredShots.length
      ? filteredShots.map(shotRowHtml).join("")
      : `<tr><td colspan="10" class="es-aa-table-empty">No shots match this filter.</td></tr>`;
    const filterBtn = (id, label, count) => `<button type="button" class="es-aa-chip${shotFilter === id ? " is-on" : ""}" data-aa-shotfilter="${id}">${label} <b>${count}</b></button>`;
    const dirBtn = (id, label) => `<button type="button" class="es-aa-chip${dirMode === id ? " is-on" : ""}" data-aa-dirmode="${id}">${label}</button>`;

    panel.detail.innerHTML = `
      <div class="es-aa-top">
        <div class="es-aa-title-wrap"><h3 data-aa-session-title>${esc(session.name || "Training round")}</h3>
          <p class="es-aa-meta">${esc(shortDate(session.at))} · ${esc(String(session.weapon || "—").toUpperCase())} · ${esc(session.scoring || "—")} · ${session.durationSec ? `${num(session.durationSec, 1)}s` : "—"}${session.map ? ` · ${esc(session.map)}` : ""}</p></div>
        <div class="es-aa-actions"><button type="button" data-aa-act="export">Export JSON</button><button type="button" data-aa-act="copy">Copy JSON</button><button type="button" data-aa-act="delete">Delete</button></div>
      </div>
      <p class="es-aa-status" role="status" data-aa-status></p>
      <div class="es-aa-stats">
        ${statTile("accuracy", "Hit rate (spares excluded)", pct(shots.accuracyPct, 1), `${shots.hits ?? 0} hits / ${shots.effectiveShots ?? 0} aimed shots`)}
        ${statTile("rawAccuracy", "Raw hit rate", pct(shots.rawAccuracyPct, 1), `${shots.hits ?? 0} / ${shots.total ?? 0} raw shots`)}
        ${statTile("spares", "Spare shots", String(shots.spares ?? 0), `${shots.spareAfterKill ?? 0} after kill · ${shots.spareNoTarget ?? 0} no target`)}
        ${statTile("misses", "Real misses", String(shots.misses ?? 0), `${shots.movingMisses ?? 0} on moving · ${shots.stillMisses ?? 0} on still targets`)}
        ${statTile("kills", "Kills", String(kills.count ?? 0), `${pct(kills.firstShotKillPct)} first-shot · ${pct(kills.headshotPct)} headshot`)}
        ${statTile("killTime", "Avg shot → kill", kills.avgTimeToKillMs != null ? `${num(kills.avgTimeToKillMs, 0)} ms` : "–", kills.avgShotsToKill != null ? `${num(kills.avgShotsToKill, 2)} shots / kill` : "")}
        ${statTile("firstHit", "Avg seen → 1st hit", kills.avgTimeToFirstHitMs != null ? `${num(kills.avgTimeToFirstHitMs, 0)} ms` : "–", kills.avgSeenToFirstShotMs != null ? `seen→shot ${num(kills.avgSeenToFirstShotMs, 0)} · shot→hit ${num(kills.avgFirstShotToFirstHitMs, 0)} ms` : "from first seen to first hit")}
        ${statTile("firstHitToKill", "Avg 1st hit → kill", kills.avgFirstHitToKillMs != null ? `${num(kills.avgFirstHitToKillMs, 0)} ms` : "–", `${kills.count ?? 0} kills · after first hit`)}
        ${statTile("efficiency", "Avg path efficiency", kills.avgStraightnessPct != null ? pct(kills.avgStraightnessPct, 1) : "–", kills.avgPathDeg != null ? `${num(kills.avgPathDeg, 1)}° avg path` : "")}
        ${statTile("readjust", "Avg readjustments", kills.avgCorrections != null ? num(kills.avgCorrections, 2) : "–", `${kills.totalCorrections ?? 0} total · settle ${kills.avgSettleMs != null ? Math.round(kills.avgSettleMs) + " ms" : "–"}`)}
        ${statTile("trueAim", "True aim (still, clean)", pct(shots.trueAimAccuracyPct, 1), `${shots.trueAimHits ?? 0}/${shots.trueAimShots ?? 0} shots · ${shots.trueAimMisses ?? 0} misses${precision.meanTotalDeg != null ? ` · ±${num(precision.meanTotalDeg, 2)}° center` : ""}`)}
        ${statTile("trueAimKills", "True-aim kills", String(kills.trueAim?.count ?? 0), `${pct(kills.trueAim?.avgStraightnessPct, 1)} path · ${num(kills.trueAim?.avgCorrections, 2)} corr`)}
      </div>
      ${engagements.seen ? `<p class="es-aa-note es-aa-engagements" data-aa-engagements>Targets seen: ${engagements.seen} · killed ${engagements.killed} (${pct(engagements.killPct, 1)}) · hit ${engagements.hit} · never hit ${engagements.unhit}${engagements.avgTimeToFirstShotMs != null ? ` · avg seen→shot ${num(engagements.avgTimeToFirstShotMs, 0)} ms` : ""}${engagements.avgTimeToFirstHitMs != null ? ` · avg seen→1st hit ${num(engagements.avgTimeToFirstHitMs, 0)} ms` : ""}${engagements.avgFirstSeenErrorDeg != null ? ` · ${num(engagements.avgFirstSeenErrorDeg, 1)}° off target at first sight` : ""}.</p>` : ""}

      <section class="es-aa-section" aria-label="Miss directions">
        <div class="es-aa-section-head"><h4>Miss directions</h4><div class="es-aa-toggle" role="group" aria-label="Miss direction source">${dirBtn("bullet", "Bullet path")}${dirBtn("aim", "Crosshair aim")}${dirBtn("trueAim", "True aim")}</div></div>
        <div class="es-aa-dir-wrap">
          ${directionGridHtml(dirStats)}
          <div class="es-aa-dir-side">
            <p class="es-aa-bias"><b>${esc(biasInfo.label)}:</b> ${esc(directionBiasText(biasInfo.value))} <small>(positive = right / above target; ${esc(biasInfo.note)})</small></p>
            <p class="es-aa-bias"><b>Clean first shots:</b> ${pct(shots.cleanAccuracyPct, 1)} hit (${shots.cleanShots ?? 0} shots, low recoil) · ${shots.cleanMisses ?? 0} clean misses${clean.dominant ? `, mostly ${esc(core.directionLabel(clean.dominant))}` : ""}.</p>
            <div class="es-aa-dirbars">${directionBarsHtml(dirStats) || '<p class="es-aa-note">No misses in this view.</p>'}</div>
            <p class="es-aa-note">Miss angles are measured to the nearest enemy body part: <b>+</b> horizontal = right of it, <b>+</b> vertical = above it. "True aim" uses the crosshair view direction and excludes moving targets, blinded shots and shots with recoil/spread above ${num(core.CLEAN_RECOIL_DEG, 2)}°; "Crosshair aim" shows every miss's crosshair direction; "Bullet path" uses the actual bullet ray. Spare shots are never counted as misses.</p>
          </div>
        </div>
      </section>

      <section class="es-aa-section" aria-label="Noise separation">
        <div class="es-aa-section-head"><h4>Noise separation</h4></div>
        <div class="es-aa-context">
          <div><span>First-shot accuracy</span><b>${pct(shots.firstShotAccuracyPct, 1)}</b><small>${shots.firstHits ?? 0}/${shots.firstShots ?? 0} first shots</small></div>
          <div><span>Follow-up hit rate</span><b>${pct(shots.followUpHitPct, 1)}</b><small>${shots.followUpShots ?? 0} follow-up shots</small></div>
          <div><span>True-aim accuracy</span><b>${pct(shots.trueAimAccuracyPct, 1)}</b><small>${shots.trueAimHits ?? 0}/${shots.trueAimShots ?? 0} still, low-recoil${precision.meanTotalDeg != null ? ` · ±${num(precision.meanTotalDeg, 2)}° center` : ""}</small></div>
          <div><span>True-aim misses</span><b>${shots.trueAimMisses ?? 0}</b><small>still, low recoil · of ${shots.misses ?? 0} misses</small></div>
          <div><span>Moving-target misses</span><b>${shots.movingMisses ?? 0}</b><small>${moving.shots ? `${moving.behind ?? 0} behind · ${moving.ahead ?? 0} ahead · ${moving.crossing ?? 0} cross-track` : `${shots.movingShots ?? 0} shots at moving targets`}</small></div>
          <div><span>Recoil-heavy misses</span><b>${shots.recoilHeavyMisses ?? 0}</b><small>${num(noise.missRecoilSpreadDeg, 2)}° avg recoil+spread on misses</small></div>
          <div><span>Still-target misses</span><b>${shots.stillMisses ?? 0}</b><small>${shots.stillShots ?? 0} shots at still targets</small></div>
          <div><span>Blinded misses</span><b>${shots.blindedMisses ?? 0}</b><small>${shots.blindedShots ?? 0} shots while blinded</small></div>
        </div>
        ${precision.shots ? `<p class="es-aa-note">True-aim precision across ${precision.shots} still, low-recoil shots: mean centre error ${num(precision.meanTotalDeg, 2)}° (median ${num(precision.medianTotalDeg, 2)}°), bias ${num(precision.meanH, 2)}° horizontal / ${num(precision.meanV, 2)}° vertical; first shots ${num(precision.firstShotMeanTotalDeg, 2)}°. Hitting the edge still counts as a hit — this shows how centred your aim was.</p>` : ""}
        ${moving.shots ? `<p class="es-aa-note">Moving-target aim: ${moving.shots} tracked shots · misses ${moving.behind ?? 0} behind, ${moving.ahead ?? 0} ahead, ${moving.crossing ?? 0} cross-track${moving.meanLeadLagDeg != null ? ` · mean ${num(moving.meanLeadLagDeg, 2)}° lead/lag` : ""}${moving.meanAbsLeadLagDeg != null ? ` (abs ${num(moving.meanAbsLeadLagDeg, 2)}°)` : ""}. Positive lead/lag = crosshair ahead of the target's motion; negative = behind it.</p>` : ""}
      </section>

      <section class="es-aa-section" aria-label="Aim path to each kill">
        <div class="es-aa-section-head"><h4>Aim path to each kill</h4><span class="es-aa-section-meta">${kills.count ?? 0} kills · ${kills.withPath ?? 0} with path · ${num(kills.avgPathDeg, 1)}° avg · ${kills.overshootCount ?? 0} over / ${kills.undershootCount ?? 0} under</span></div>
        <p class="es-aa-note">Trails show crosshair error relative to the target head centre (+right / +above, degrees) from the start of the approach to the kill shot; the shaded circle is the whole enemy silhouette. Readjustments count real direction reversals after light smoothing. First-seen error is the crosshair-to-target angle when the enemy first became visible; pre-aim hold is the quiet time before the approach moved.</p>
        <div class="es-aa-kills" data-aa-kills>${killCards}</div>
      </section>

      <section class="es-aa-section" aria-label="Shot log">
        <div class="es-aa-section-head"><h4>Shot log</h4><div class="es-aa-toggle" role="group" aria-label="Shot filter">${filterBtn("all", "All", analysisShots.length)}${filterBtn("misses", "Misses", shots.misses ?? 0)}${filterBtn("hits", "Hits", shots.hits ?? 0)}${filterBtn("spares", "Spares", shots.spares ?? 0)}</div></div>
        <div class="es-aa-table-wrap"><table class="es-aa-table" data-aa-shots>
          <thead><tr><th>#</th><th>Time</th><th>Result</th><th>Target</th><th>Bullet direction / h,v,total</th><th>Crosshair aim / h,v</th><th>Edge gap</th><th>Recoil + spread</th><th>Target</th><th>Notes</th></tr></thead>
          <tbody>${shotRows}</tbody>
        </table></div>
      </section>`;
    panel.status = panel.detail.querySelector("[data-aa-status]");
  }

  function onClick(event) {
    const select = event.target.closest?.("[data-aa-select]");
    if (select) { selectedId = select.dataset.aaSelect; shotFilter = "all"; renderPanel(); return; }
    const dir = event.target.closest?.("[data-aa-dirmode]");
    if (dir) { dirMode = dir.dataset.aaDirmode === "aim" ? "aim" : "bullet"; renderDetail(); return; }
    const filter = event.target.closest?.("[data-aa-shotfilter]");
    if (filter) { shotFilter = filter.dataset.aaShotfilter || "all"; renderDetail(); return; }
    const act = event.target.closest?.("[data-aa-act]");
    if (!act) return;
    const action = act.dataset.aaAct;
    if (action === "export") { void exportSelected(); return; }
    if (action === "copy") { void copySelected(); return; }
    if (action === "delete") {
      const s = selectedSession();
      if (s) { removeSession(s.id); setStatus("Session deleted."); }
      return;
    }
    if (action === "clear") {
      if (!panel.confirmClear) {
        panel.confirmClear = true;
        act.textContent = "Click again to clear all";
        setTimeout(() => { if (panel && panel.confirmClear) { panel.confirmClear = false; const b = panel.root.querySelector('[data-aa-act="clear"]'); if (b) b.textContent = "Clear history"; } }, 3500);
        return;
      }
      panel.confirmClear = false;
      act.textContent = "Clear history";
      clearSessions();
      return;
    }
  }

  // ---------- compact results card ----------
  function ensureResultCard() {
    if (resultCard) return resultCard;
    resultCard = document.createElement("div");
    resultCard.className = "es-aa-result-card";
    resultCard.hidden = true;
    resultCard.setAttribute("role", "complementary");
    resultCard.setAttribute("aria-label", "Aim Analysis round summary");
    resultCard.addEventListener("click", (event) => {
      if (event.target.closest?.("[data-aa-open]")) { event.preventDefault(); event.stopPropagation(); openPanel(store.sessions[0]?.id); }
    });
    document.body.appendChild(resultCard);
    return resultCard;
  }

  function checkResultCard(force = false) {
    const overlayVisible = !!document.querySelector(".al-result-overlay");
    const latest = store.sessions[0] || null;
    const fresh = latest && Number.isFinite(latest.at) && Date.now() - latest.at < 5 * 60 * 1000;
    if (!overlayVisible || !latest || (!fresh && !force)) {
      if (resultCard && !resultCard.hidden) resultCard.hidden = true;
      return;
    }
    const card = ensureResultCard();
    const sum = latest.summary || {};
    const shots = sum.shots || {};
    const dirs = sum.directions || {};
    const kills = sum.kills || {};
    const top = dirs.dominant ? core.directionLabel(dirs.dominant) : "—";
    card.dataset.sessionId = latest.id;
    card.innerHTML = `<div class="es-aa-rc-head"><span>Aim Analysis · round saved</span><button type="button" data-aa-open>Open</button></div>
      <b class="es-aa-rc-name">${esc(latest.name || "Training round")}</b>
      <div class="es-aa-rc-grid">
        <div><span>Hit rate</span><b>${pct(shots.accuracyPct, 0)}</b></div>
        <div><span>Real misses</span><b>${shots.misses ?? 0}</b></div>
        <div><span>Spares</span><b>${shots.spares ?? 0}</b></div>
        <div><span>Kills</span><b>${kills.count ?? 0}</b></div>
      </div>
      <div class="es-aa-rc-foot">Top miss: <b>${esc(top)}</b>${dirs.count ? ` (${dirs.count})` : ""} · spares excluded from hit rate</div>`;
    card.hidden = false;
  }

  // ---------- lifecycle ----------
  window.addEventListener("aim-round-complete", (event) => {
    try { ingestDetail(event.detail); } catch (err) { console.warn("Aim Analysis:", err); }
  });
  // Keep multiple open windows / tabs in sync (unlikely in Electron, cheap anyway).
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY) return;
    store = loadStore();
    if (!store.sessions.some((s) => s.id === selectedId)) selectedId = store.sessions[0]?.id ?? null;
    if (panel?.root && !panel.root.hidden) renderPanel();
    emitUpdate(null);
  });
  setInterval(() => { try { checkResultCard(); } catch {} }, 700);

  window.__aimAnalysis = {
    storageKey: STORAGE_KEY,
    open: openPanel,
    close: closePanel,
    isOpen: () => !!panel?.root && !panel.root.hidden,
    getSessions: () => store.sessions,
    getSession: (id) => store.sessions.find((s) => s.id === id) || null,
    latest: () => store.sessions[0] || null,
    selected: selectedSession,
    select: (id) => { if (store.sessions.some((s) => s.id === id)) { selectedId = id; if (panel?.root && !panel.root.hidden) renderPanel(); } },
    ingestDetail,
    ingestEvent: (detail) => ingestDetail(detail),
    removeSession,
    clearSessions,
    exportSelected,
    copySelected,
    exportText,
    lastExport: () => lastExport,
    getSaveState: () => ({ ...saveState }),
    core,
  };
})();
