/* Sensitivity Finder core (pure, deterministic, no DOM).
 * Loaded by app/sensitivity-finder.js in the renderer and by Node tests via require().
 * VALORANT mapping: yaw per count = 0.07 deg * sensitivity; zoomed aim uses
 * (ADS or scoped multiplier) / zoomMultiplier on top of hipfire sensitivity.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.__aimFinderCore = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VERSION = 1;
  const YAW_PER_COUNT = 0.07; // VALORANT: degrees per mouse count at sensitivity 1
  const SENS_MIN = 0.05, SENS_MAX = 2.0;
  const DPI_MIN = 100, DPI_MAX = 32000, DPI_DEFAULT = 800;
  const TICK_SECONDS = 1 / 128;
  const BOUNDS = { lo: Math.log(SENS_MIN), hi: Math.log(SENS_MAX) };

  const SCENARIOS = Object.freeze({
    strafeTracking: { short: "Strafe Tracking", name: "Sensitivity Finder — Strafe Tracking", code: "9f35a927bdc4b2d8" },
    flick: { short: "Flick", name: "Sensitivity Finder — Flick", code: "ed634cf3296fb71b" },
    micro: { short: "Micro Precision", name: "Sensitivity Finder — Micro Precision", code: "fa0614f6bc2119c8" },
    switching: { short: "Target Switching", name: "Sensitivity Finder — Target Switching", code: "9b6cdce854398396" },
    ads: { short: "ADS Flick", name: "Sensitivity Finder — ADS Flick", code: "ffce02c420de486b" },
    scope: { short: "Scoped Precision", name: "Sensitivity Finder — Scoped Precision", code: "cfdd1245a951a156" },
  });

  const TASKS = Object.freeze({
    tracking: { id: "tracking", label: "Strafe tracking", short: "Tracking", kind: "tracking", scenario: "strafeTracking", duration: 7, hint: "Hold LEFT MOUSE. Keep the crosshair on the strafing bot.", zoom: false },
    flick: { id: "flick", label: "Flicking", short: "Flick", kind: "click", scenario: "flick", duration: 6, parRate: 1.35, parTime: 0.62, hint: "Flick to the target and click. One clean shot drops each bot." },
    micro: { id: "micro", label: "Micro precision", short: "Micro", kind: "click", scenario: "micro", duration: 6, parRate: 1.0, parTime: 0.85, hint: "Small targets near the middle. Make tiny, controlled adjustments." },
    switching: { id: "switching", label: "Target switching", short: "Switching", kind: "click", scenario: "switching", duration: 6, parRate: 1.6, parTime: 0.55, hint: "Several targets are up. Move from one to the next and click." },
    ads: { id: "ads", label: "ADS flicking", short: "ADS", kind: "click", scenario: "ads", duration: 6, parRate: 0.85, parTime: 0.9, zoom: true, zoomKind: "ads", zoomMultiplier: 1.5, weapon: "Guardian", hint: "Aim down the Guardian's 1.5x sight (switched on for you) and flick onto targets." },
    scope: { id: "scope", label: "Scoped precision", short: "Scope", kind: "click", scenario: "scope", duration: 8, parRate: 0.9, parTime: 0.95, zoom: true, zoomKind: "scope", zoomMultiplier: 2.5, weapon: "Operator", hint: "The Operator's 2.5x scope is on. Place the crosshair carefully, then click." },
  });
  const HIP_TASKS = Object.freeze(["tracking", "flick", "micro", "switching"]);
  const CODE_POOL = Object.freeze(["A", "B", "C", "D"]);
  const GOALS = Object.freeze({
    novice: { id: "novice", label: "New to sensitivity tuning", weights: { accuracy: 0.30, speed: 0.22, time: 0.14, precision: 0.22, consistency: 0.12 }, confirmTasks: ["flick", "tracking"], learningBonus: 0.5 },
    experienced: { id: "experienced", label: "Experienced aimer", weights: { accuracy: 0.26, speed: 0.28, time: 0.16, precision: 0.17, consistency: 0.13 }, confirmTasks: ["switching", "micro"], learningBonus: 0.32 },
  });
  const MODES = Object.freeze({ hipfire: { id: "hipfire", label: "Hipfire only" }, adsScope: { id: "adsScope", label: "Hipfire + ADS & scope" } });

  // ---------- VALORANT math ----------
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const clampSens = (v) => clamp(Number(v) || SENS_MIN, SENS_MIN, SENS_MAX);
  const round3 = (v) => Math.round(v * 1000) / 1000;
  function counts360(sens) { return 360 / (YAW_PER_COUNT * sens); }
  function cm360(sens, dpi) { return counts360(sens) / dpi * 2.54; }
  function edpi(sens, dpi) { return sens * dpi; }
  function effectiveSens(hipSens, multiplier, zoomMultiplier) { return hipSens * multiplier / zoomMultiplier; }
  function yawDegForCounts(counts, effective) { return counts * YAW_PER_COUNT * effective; }
  function validateDpi(value) { const n = Number(value); return Number.isFinite(n) && n >= DPI_MIN && n <= DPI_MAX; }
  function validateSens(value) { const n = Number(value); return Number.isFinite(n) && n >= SENS_MIN && n <= SENS_MAX; }
  function guidanceFor(hipSens, adsMultiplier, scopedMultiplier, dpi) {
    const ads = adsMultiplier ?? 1.0, scoped = scopedMultiplier ?? 1.0;
    const eff = (mult, zoom) => round3(effectiveSens(hipSens, mult, zoom));
    return {
      dpi, hipSens: round3(hipSens), edpi: Math.round(edpi(hipSens, dpi) * 10) / 10, cm360: Math.round(cm360(hipSens, dpi) * 100) / 100,
      adsMultiplier: ads, scopedMultiplier: scoped,
      ads: { multiplier: ads, effective: { vandalPhantom: eff(ads, 1.25), guardian: eff(ads, 1.5), spectreOdin: eff(ads, 1.15) }, note: ads === 1 ? "VALORANT default: zoomed aim scales with the weapon zoom (1.0 / zoom level)." : "Keep the ADS slider at this value; effective zoomed sens is hip x multiplier / zoom." },
      scoped: { multiplier: scoped, effective: { operatorFirst: eff(scoped, 2.5), operatorSecond: eff(scoped, 5.0), marshalOutlaw: eff(scoped, 3.5) }, note: scoped === 1 ? "VALORANT default: scoped aim scales with the scope zoom." : "Keep the Scoped slider at this value; effective zoomed sens is hip x multiplier / zoom." },
    };
  }

  // ---------- deterministic RNG ----------
  function nextRandom(state) {
    // Mulberry32, state is a uint32 in state.rng, so sessions resume deterministically.
    state.rng = (state.rng + 0x6d2b79f5) >>> 0;
    let t = state.rng;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function shuffle(list, rand) {
    const a = [...list];
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }
  function shuffledCodes(n, rand, pool = CODE_POOL) { return shuffle(pool, rand).slice(0, n); }

  // ---------- trial scoring (real engine round args -> 0..100 + components) ----------
  const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
  const std = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
  function unpackRoundArgs(input) {
    if (Array.isArray(input)) return { result: input[0] || {}, outcome: input[1] || {}, layout: input[2] || null, livesArg: input[4] || null };
    return { result: input?.result || input?.[0] || {}, outcome: input?.outcome || {}, layout: input?.layout || null, livesArg: input?.livesArg ?? input?.livesWrap ?? input?.[4] ?? null };
  }
  // Evidence weight for a valid trial: trials with more kills/shots (or tracking frames) carry more
  // information about the sensitivity curve than thin, noisy samples. Legacy/synthetic payloads without
  // metrics keep weight 1 so existing scores and tests are unchanged.
  // Worker-observed straight-aim evidence vs all aimed shots. Click trials where recoil/spread,
  // moving targets or blinding took shots out of true aim carry less fit weight (0.50-1.00 clean-aim
  // factor), so mechanical noise can never dominate the sensitivity curve. Legacy/synthetic payloads
  // without worker true-aim fields keep factor 1.
  function trialNoiseFactor(taskId, metrics) {
    const task = TASKS[taskId];
    if (!task || task.kind !== "click") return 1;
    const m = metrics || {};
    const clean = Number(m.trueAimShots);
    if (!Number.isFinite(clean) || m.trueAimShots === null || m.trueAimShots === "") return 1;
    const aimed = Number(m.effectiveShots ?? m.shots);
    if (!Number.isFinite(aimed) || aimed <= 0) return 1;
    return clamp(0.5 + 0.5 * clamp(clean / aimed, 0, 1), 0.5, 1);
  }
  function trialReliability(taskId, metrics) {
    const m = metrics || {};
    const task = TASKS[taskId];
    if (!task) return 1;
    if (task.kind === "tracking") {
      const frames = Number(m.frames);
      if (!Number.isFinite(frames) || frames <= 0) return 1;
      return clamp(0.7 + 0.3 * Math.min(1, frames / 600), 0.7, 1);
    }
    const noise = trialNoiseFactor(taskId, m);
    const kills = Number(m.kills), shots = Number(m.shots);
    if (Number.isFinite(kills) && kills > 0) return clamp(0.65 + 0.35 * Math.min(1, kills / 4), 0.65, 1) * noise;
    if (Number.isFinite(shots) && shots > 0) return clamp(0.55 + 0.25 * Math.min(1, shots / 8), 0.55, 0.8) * noise;
    return noise;
  }
  function scoreTrial(taskId, roundInput, goalId = "experienced") {
    const task = TASKS[taskId]; if (!task) throw new Error("Unknown Finder task: " + taskId);
    const goal = GOALS[goalId] || GOALS.experienced;
    const { result, outcome, livesArg } = unpackRoundArgs(roundInput);
    const duration = Number(result.duration) > 0 ? Number(result.duration) : task.duration;
    if (task.kind === "tracking") {
      const frames = Math.max(0, Number(result.frames) || 0);
      const covered = Math.max(0, Number(result.covered) || 0);
      const coveredHead = Math.max(0, Number(result.coveredHead) || 0);
      const coverage = frames > 0 ? clamp(covered / frames, 0, 1) : 0;
      const headShare = covered > 0 ? clamp(coveredHead / covered, 0, 1) : 0;
      const path = Math.max(0, Number(result.path) || 0), jerk = Math.max(0, Number(result.jerk) || 0);
      const smoothness = path + jerk > 0 ? clamp(path / (path + jerk), 0, 1) : 0;
      const w = goalId === "novice" ? { coverage: 0.64, smooth: 0.24, head: 0.12 } : { coverage: 0.58, smooth: 0.30, head: 0.12 };
      const score = 100 * clamp(w.coverage * coverage + w.smooth * smoothness + w.head * headShare, 0, 1);
      const components = { accuracy: round3(coverage * 100), speed: round3(coverage * 100), time: 0, precision: round3(smoothness * 100), consistency: round3(smoothness * 100), reliability: frames > 0 ? 1 : 0 };
      return {
        taskId, kind: "tracking", score: round3(score), valid: frames > 0,
        metrics: { duration, coveragePct: round3(coverage * 100), headSharePct: round3(headShare * 100), smoothnessPct: round3(smoothness * 100), coveredMs: Number(result.trackMs) || null, trackPct: Number(result.trackPct) || null, frames, hits: Number(result.hits) || 0, shots: Number(result.shots) || 0 },
        components,
      };
    }
    const shots = Math.max(0, Number(result.shots) || 0);
    const hits = clamp(Number(result.hits) || 0, 0, shots);
    const kills = Math.max(0, Array.isArray(outcome.kills) ? outcome.kills.length : (Number(outcome.targetsKilled) || 0));
    // Aim Analysis (linux-aim-analysis-v1): spare shots after a kill (and no-target shots)
    // are excluded from accuracy. Older payloads without shotAnalysis keep the raw ratio.
    const analysisShots = livesArg?.shotAnalysis?.summary?.shots || null;
    const spares = analysisShots && Number.isFinite(Number(analysisShots.spares)) ? Math.max(0, Math.min(shots, Number(analysisShots.spares))) : 0;
    const effectiveShots = analysisShots && Number.isFinite(Number(analysisShots.effectiveShots)) ? clamp(Number(analysisShots.effectiveShots), 0, shots) : shots;
    const effectiveHits = analysisShots && Number.isFinite(Number(analysisShots.hits)) ? clamp(Number(analysisShots.hits), 0, effectiveShots) : Math.min(hits, effectiveShots);
    const accuracy = effectiveShots > 0 ? clamp(effectiveHits / effectiveShots, 0, 1) : 0;
    const rawAccuracy = shots > 0 ? clamp(hits / shots, 0, 1) : 0;
    const lives = Array.isArray(livesArg?.lives) ? livesArg.lives : (Array.isArray(livesArg) ? livesArg : []);
    const killTimes = lives.filter((l) => l && l.killTick !== null && l.killTick !== undefined && l.killFromTick !== null && l.killFromTick !== undefined && l.killTick >= l.killFromTick).map((l) => (l.killTick - l.killFromTick) * TICK_SECONDS);
    const avgKillTime = killTimes.length ? mean(killTimes) : null;
    // First seen -> first hit -> kill timing and true-aim quality from the worker observer.
    // Legacy payloads without shotAnalysis keep null metrics; the score formula is unchanged.
    const analysis = livesArg?.shotAnalysis || null;
    const analysisShotsSummary = analysis?.summary?.shots || null;
    const analysisPrecision = analysis?.summary?.trueAimPrecision || null;
    const analysisKills = Array.isArray(analysis?.kills) ? analysis.kills : [];
    const firstHitTimes = analysisKills.map((k) => k && k.timeToFirstHitMs).filter((v) => Number.isFinite(v));
    const hitToKillTimes = analysisKills.map((k) => k && k.firstHitToKillMs).filter((v) => Number.isFinite(v));
    const avgTimeToFirstHitMs = firstHitTimes.length ? mean(firstHitTimes) : null;
    const avgFirstHitToKillMs = hitToKillTimes.length ? mean(hitToKillTimes) : null;
    const numOrNull = (v) => Number.isFinite(Number(v)) ? Number(v) : null;
    const hasNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
    const finiteNums = (list, fn) => list.map(fn).map((v) => (hasNum(v) ? Number(v) : NaN)).filter(Number.isFinite);
    const meanOrNull = (list, fn, digits = 3) => {
      const a = finiteNums(list, fn);
      if (!a.length) return null;
      const f = 10 ** digits;
      return Math.round((a.reduce((x, y) => x + y, 0) / a.length) * f) / f;
    };
    const killApproaches = analysisKills.map((k) => k && k.approach).filter((a) => a && a.valid !== false);
    const firstSeenErrors = finiteNums(analysisKills, (k) => k && k.firstSeenErrorDeg);
    const preAimHolds = finiteNums(analysisKills, (k) => k && k.preAimHoldMs).filter((v) => v > 0);
    const avgFirstSeenErrorDeg = firstSeenErrors.length ? meanOrNull(analysisKills, (k) => k && k.firstSeenErrorDeg, 3) : numOrNull(analysis?.summary?.kills?.avgFirstSeenErrorDeg);
    const avgPreAimHoldMs = preAimHolds.length ? meanOrNull(preAimHolds, (v) => v, 1) : numOrNull(analysis?.summary?.kills?.avgPreAimHoldMs);
    const preAimHoldKills = preAimHolds.length || (numOrNull(analysis?.summary?.kills?.preAimHoldKills) ?? 0);
    const avgSettleMs = meanOrNull(killApproaches, (a) => a.settleMs, 1);
    const avgCorrections = meanOrNull(killApproaches, (a) => a.corrections, 3);
    const avgPathDeg = meanOrNull(killApproaches, (a) => a.pathDeg, 3);
    const avgStraightnessPct = meanOrNull(killApproaches, (a) => a.straightnessPct, 1);
    const analysisTargets = Array.isArray(analysis?.targets) ? analysis.targets.filter((t) => t && t.firstSeenTick !== null && t.firstSeenTick !== undefined) : [];
    const targetsSeen = analysisTargets.length || null;
    const targetsHit = targetsSeen === null ? null : analysisTargets.filter((t) => t.firstHitTick !== null && t.firstHitTick !== undefined).length;
    const targetsKilled = targetsSeen === null ? null : analysisTargets.filter((t) => t.killTick !== null && t.killTick !== undefined).length;
    const targetsUnhit = targetsSeen === null ? null : targetsSeen - targetsHit;
    const approaches = lives.map((l) => l && l.approach).filter(Boolean);
    const nA = approaches.length;
    const countStop = (kind) => approaches.filter((a) => a.stop === kind).length;
    const overshoot = nA ? countStop("over") / nA : 0, undershoot = nA ? countStop("under") / nA : 0, onTarget = nA ? countStop("on") / nA : 0;
    const straightness = nA ? clamp(mean(approaches.map((a) => clamp(Number(a.straightness) || 0, 0, 1))), 0, 1) : 0;
    const ampCV = approaches.length >= 2 ? (() => { const m = mean(approaches.map((a) => Number(a.amplitudeDeg) || 0)); return m > 0 ? clamp(std(approaches.map((a) => Number(a.amplitudeDeg) || 0)) / m, 0, 2) : 0; })() : 0.35;
    const ktCV = killTimes.length >= 2 ? (() => { const m = mean(killTimes); return m > 0 ? clamp(std(killTimes) / m, 0, 2) : 0; })() : 0.35;
    const consistency = clamp(1 - 0.5 * (ampCV + ktCV), 0, 1);
    const killRate = kills / Math.max(0.1, duration);
    const speedNorm = clamp(killRate / task.parRate, 0, 1.15);
    const timeNorm = avgKillTime !== null && avgKillTime > 0 ? clamp(task.parTime / avgKillTime, 0, 1.15) : 0;
    const precisionNorm = nA ? clamp(onTarget - 0.45 * overshoot - 0.25 * undershoot, 0, 1) : clamp(accuracy * 0.45, 0, 1);
    const consistencyNorm = clamp(0.55 * straightness + 0.45 * consistency, 0, 1);
    const w = goal.weights;
    const raw = shots > 0
      ? w.accuracy * accuracy + w.speed * speedNorm + w.time * timeNorm + w.precision * precisionNorm + w.consistency * consistencyNorm
      : 0;
    const score = 100 * clamp(raw, 0, 1);
    const components = { accuracy: round3(accuracy * 100), speed: round3(speedNorm * 100), time: round3(timeNorm * 100), precision: round3(precisionNorm * 100), consistency: round3(consistencyNorm * 100), reliability: shots > 0 ? 1 : 0 };
    return {
      taskId, kind: "click", score: round3(score), valid: shots > 0,
      metrics: {
        duration, hits, shots, misses: numOrNull(analysisShotsSummary?.misses) ?? Math.max(0, effectiveShots - effectiveHits), kills,
        accuracyPct: round3(accuracy * 100), rawAccuracyPct: round3(rawAccuracy * 100),
        effectiveShots, spares: round3(spares), spareAfterKill: Number(analysisShots?.spareAfterKill) || 0, killRate: round3(killRate), avgKillTime: avgKillTime === null ? null : round3(avgKillTime),
        avgTimeToFirstHitMs: avgTimeToFirstHitMs === null ? null : round3(avgTimeToFirstHitMs), avgFirstHitToKillMs: avgFirstHitToKillMs === null ? null : round3(avgFirstHitToKillMs),
        trueAimAccuracyPct: numOrNull(analysisShotsSummary?.trueAimAccuracyPct), trueAimShots: numOrNull(analysisShotsSummary?.trueAimShots), trueAimHits: numOrNull(analysisShotsSummary?.trueAimHits), trueAimMisses: numOrNull(analysisShotsSummary?.trueAimMisses),
        trueAimCenterMeanTotalDeg: numOrNull(analysisPrecision?.meanTotalDeg), trueAimCenterBiasHDeg: numOrNull(analysisPrecision?.meanH), trueAimCenterBiasVDeg: numOrNull(analysisPrecision?.meanV),
        trueAimFirstShotCenterMeanTotalDeg: numOrNull(analysisPrecision?.firstShotMeanTotalDeg),
        recoilHeavyMisses: numOrNull(analysisShotsSummary?.recoilHeavyMisses), movingMisses: numOrNull(analysisShotsSummary?.movingMisses), blindedMisses: numOrNull(analysisShotsSummary?.blindedMisses),
        avgFirstSeenErrorDeg: avgFirstSeenErrorDeg === null ? null : round3(avgFirstSeenErrorDeg), preAimHoldKills, avgPreAimHoldMs: avgPreAimHoldMs === null ? null : round3(avgPreAimHoldMs),
        avgSettleMs, avgCorrections, avgPathDeg, avgStraightnessPct,
        targetsSeen, targetsHit, targetsKilled, targetsUnhit,
        overshootPct: round3(overshoot * 100), undershootPct: round3(undershoot * 100), onTargetPct: round3(onTarget * 100), approaches: nA,
        pathEfficiencyPct: round3(straightness * 100), consistencyPct: round3(consistency * 100), firstShotHits: lives.filter((l) => l && l.firstHit === true).length, firstShotMeasured: lives.filter((l) => l && l.firstHit !== null && l.firstHit !== undefined).length,
        headshots: Number(result.headshots) || 0, humanoidHits: Number(result.humanoidHits) || 0,
      },
      components,
    };
  }

  // ---------- weighted regression / robust quadratic performance model ----------
  function solveLinear(A, b) {
    const n = b.length; const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
      let piv = col; for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) { M[col][col] = 1e-12; piv = col; }
      if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
      const d = M[col][col]; for (let c = col; c <= n; c++) M[col][c] /= d;
      for (let r = 0; r < n; r++) if (r !== col) { const f = M[r][col]; if (!f) continue; for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c]; }
    }
    return M.map((row) => row[n]);
  }
  function invertMatrix(A) {
    const n = A.length; const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => i === j ? 1 : 0)]);
    for (let col = 0; col < n; col++) {
      let piv = col; for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
      if (Math.abs(M[piv][col]) < 1e-12) { M[col][col] += 1e-9; piv = col; }
      if (piv !== col) [M[col], M[piv]] = [M[piv], M[col]];
      const d = M[col][col]; for (let c = 0; c < 2 * n; c++) M[col][c] /= d;
      for (let r = 0; r < n; r++) if (r !== col) { const f = M[r][col]; if (!f) continue; for (let c = 0; c < 2 * n; c++) M[r][c] -= f * M[col][c]; }
    }
    return M.map((row) => row.slice(n));
  }
  function learningPenalty(seq, goalId) { return Math.min(4.5, (GOALS[goalId] || GOALS.experienced).learningBonus * Math.max(0, seq)); }

  function fitPerformanceModel(observations, goalId = "experienced") {
    const obs = observations.filter((o) => o && HIP_TASKS.includes(o.taskId) && Number.isFinite(o.sens) && Number.isFinite(o.score));
    const n = obs.length;
    if (n < 4) return null;
    const K = HIP_TASKS.length;
    const median = (a) => { const b = [...a].sort((x, y) => x - y); return b.length ? b[Math.floor(b.length / 2)] : 0; };
    const rows = obs.map((o) => {
      const seq = Number.isFinite(o.seq) ? o.seq : 0;
      const w0 = Math.max(0.05, Number(o.weight) || 1);
      return { x: Math.log(clampSens(o.sens)), y: clamp(Number(o.score), 0, 100) - learningPenalty(seq, goalId), t: HIP_TASKS.indexOf(o.taskId), w0, w: w0 };
    });
    // The response curve (task-adjusted score vs log-sensitivity) is modelled as an asymmetric
    // Gaussian: task_mean[t] + amplitude * exp(-0.5 * ((x - mu) / widthSide)^2), amplitude >= 0,
    // with separate widths left and right of mu (aiming performance is commonly skewed). For fixed
    // (mu, widthLeft, widthRight) the task means and amplitude have a closed-form weighted least
    // squares solution, so a deterministic grid search with Cauchy IRLS gives a robust peak estimate,
    // and a profile scan over mu gives its uncertainty.
    const MU_LO = BOUNDS.lo - 0.22, MU_HI = BOUNDS.hi + 0.22;
    const widths = [0.20, 0.26, 0.33, 0.42, 0.54, 0.69, 0.88, 1.12, 1.43, 1.83, 2.3];
    const RATIOS = [0.70, 0.79, 0.89, 1.0, 1.12, 1.26, 1.42]; // sigmaRight / sigmaLeft
    const MU_COUNT = 55;
    function buildCache() {
      const W = new Array(K).fill(0), Y = new Array(K).fill(0), Y2 = new Array(K).fill(0);
      for (const r of rows) { W[r.t] += r.w; Y[r.t] += r.w * r.y; Y2[r.t] += r.w * r.y * r.y; }
      let base = 0; for (let t = 0; t < K; t++) if (W[t] > 0) base += Y2[t] - Y[t] * Y[t] / W[t];
      return { W, Y, Y2, base: Math.max(0, base) };
    }
    function evalPoint(mu, sL, sR, cache) {
      const G = new Array(K).fill(0), G2 = new Array(K).fill(0); let YG = 0;
      const invL = 1 / (2 * sL * sL), invR = 1 / (2 * sR * sR);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]; const dx = r.x - mu; const g = Math.exp(-dx * dx * (dx < 0 ? invL : invR)); const w = r.w;
        G[r.t] += w * g; G2[r.t] += w * g * g; YG += w * r.y * g;
      }
      let gc2 = 0, cross = YG;
      for (let t = 0; t < K; t++) {
        if (cache.W[t] <= 0) continue;
        gc2 += G2[t] - G[t] * G[t] / cache.W[t];
        cross -= cache.Y[t] * G[t] / cache.W[t];
      }
      let A = 0; if (gc2 > 1e-9 && cross > 0) A = cross / gc2;
      const sse = Math.max(0, cache.base - (A > 0 ? A * cross : 0));
      return { sse, A };
    }
    function resolve(mu, sL, sR, cache) {
      const G = new Array(K).fill(0), G2 = new Array(K).fill(0); let YG = 0;
      const invL = 1 / (2 * sL * sL), invR = 1 / (2 * sR * sR);
      const gs = rows.map((r) => { const dx = r.x - mu; return Math.exp(-dx * dx * (dx < 0 ? invL : invR)); });
      rows.forEach((r, i) => { const g = gs[i], w = r.w; G[r.t] += w * g; G2[r.t] += w * g * g; YG += w * r.y * g; });
      let gc2 = 0, cross = YG;
      for (let t = 0; t < K; t++) { if (cache.W[t] <= 0) continue; gc2 += G2[t] - G[t] * G[t] / cache.W[t]; cross -= cache.Y[t] * G[t] / cache.W[t]; }
      let A = 0; if (gc2 > 1e-9 && cross > 0) A = cross / gc2;
      const taskMeans = new Array(K).fill(0); let seenW = 0, seenSum = 0;
      for (let t = 0; t < K; t++) {
        if (cache.W[t] > 0) { taskMeans[t] = (cache.Y[t] - A * G[t]) / cache.W[t]; seenW += cache.W[t]; seenSum += taskMeans[t] * cache.W[t]; }
      }
      const grand = seenW > 0 ? seenSum / seenW : 0;
      for (let t = 0; t < K; t++) if (cache.W[t] <= 0) taskMeans[t] = grand;
      const pred = rows.map((r, i) => taskMeans[r.t] + A * gs[i]);
      return { A, taskMeans, pred };
    }
    function searchLocal(mu, sL, sR, cache, muSpan, widthFactor) {
      let best = { mu, sL, sR, sse: evalPoint(mu, sL, sR, cache).sse };
      const muLo = Math.max(MU_LO, mu - muSpan), muHi = Math.min(MU_HI, mu + muSpan);
      const fLo = 1 / widthFactor, fHi = widthFactor;
      const muN = 14, wN = 6;
      for (let i = 0; i <= muN; i++) {
        const m = muLo + (muHi - muLo) * i / muN;
        for (let a = 0; a <= wN; a++) {
          const l = sL * Math.pow(fHi / fLo, a / wN);
          if (l < 0.14 || l > 3.2) continue;
          for (let b = 0; b <= wN; b++) {
            const r = sR * Math.pow(fHi / fLo, b / wN);
            if (r < 0.14 || r > 3.2) continue;
            const ratio = r / l;
            if (ratio < 0.66 || ratio > 1.5) continue;
            const e = evalPoint(m, l, r, cache).sse;
            if (e < best.sse) best = { mu: m, sL: l, sR: r, sse: e };
          }
        }
      }
      return best;
    }
    function fullSearch() {
      const cache = buildCache();
      let coarse = null;
      for (const w of widths) {
        for (const ratio of RATIOS) {
          const sL = w / Math.sqrt(ratio), sR = w * Math.sqrt(ratio);
          for (let mi = 0; mi < MU_COUNT; mi++) {
            const mu = MU_LO + (MU_HI - MU_LO) * mi / (MU_COUNT - 1);
            const e = evalPoint(mu, sL, sR, cache).sse;
            if (!coarse || e < coarse.sse) coarse = { mu, sL, sR, sse: e };
          }
        }
      }
      const fine = searchLocal(coarse.mu, coarse.sL, coarse.sR, cache, 0.09, 1.22);
      return { ...fine, cache };
    }
    function symSearch() {
      const cache = buildCache();
      let coarse = null;
      for (const s of widths) {
        for (let mi = 0; mi < MU_COUNT; mi++) {
          const mu = MU_LO + (MU_HI - MU_LO) * mi / (MU_COUNT - 1);
          const e = evalPoint(mu, s, s, cache).sse;
          if (!coarse || e < coarse.sse) coarse = { mu, sL: s, sR: s, sse: e };
        }
      }
      const fine = searchLocal(coarse.mu, coarse.sL, coarse.sR, cache, 0.09, 1.22);
      return { ...fine, cache };
    }
    function reweight(predicted) {
      const resid = rows.map((r, i) => Math.abs(r.y - predicted[i]));
      const scale = Math.max(0.6, 1.4826 * median(resid));
      const cutoff = 2.2 * scale;
      for (let i = 0; i < rows.length; i++) { const z = resid[i] / cutoff; rows[i].w = rows[i].w0 / (1 + z * z); }
    }
    // Stage 1: robust symmetric fit to identify outliers. The asymmetric model has enough freedom
    // to warp around a pair of low outliers, so it is only fitted after they are down-weighted.
    let init = symSearch();
    let initRes = resolve(init.mu, init.sL, init.sR, init.cache);
    for (let iter = 0; iter < 2; iter++) {
      reweight(initRes.pred);
      init = symSearch();
      initRes = resolve(init.mu, init.sL, init.sR, init.cache);
    }
    reweight(initRes.pred);
    let best = null, resolved = null;
    for (let iter = 0; iter < 3; iter++) {
      best = fullSearch();
      resolved = resolve(best.mu, best.sL, best.sR, best.cache);
      if (iter === 2) break;
      reweight(resolved.pred);
    }
    const cache = best.cache;
    const { A, taskMeans, pred } = resolved;
    const resid = rows.map((r, i) => r.y - pred[i]);
    const absRes = resid.map(Math.abs);
    const robustSigma = Math.max(0.5, 1.4826 * median(absRes));
    let sw = 0, sse = 0, swy = 0, swyy = 0;
    const meanT = mean(taskMeans);
    const taskBias = {}; HIP_TASKS.forEach((id, t) => { taskBias[id] = taskMeans[t] - meanT; });
    for (let i = 0; i < rows.length; i++) { const w = rows[i].w0; sw += w; sse += w * resid[i] * resid[i]; swy += w * rows[i].y; swyy += w * rows[i].y * rows[i].y; }
    const sst = Math.max(0, swyy - (sw > 0 ? swy * swy / sw : 0));
    const r2 = sst > 1e-9 ? clamp(1 - sse / sst, 0, 1) : 0;
    const sideWidth = (mu, sL, sR) => {
      // Effective width used for planning/curvature: keep it finite even if one side is unsampled.
      const nearL = rows.some((r) => r.x < mu - 0.03), nearR = rows.some((r) => r.x > mu + 0.03);
      if (!nearL) return sR; if (!nearR) return sL;
      return 0.5 * (sL + sR);
    };
    let optimumLog, seLog = null, width = sideWidth(best.mu, best.sL, best.sR), amplitude = A, muHat = best.mu;
    let sL = best.sL, sR = best.sR;
    const flat = !(A > Math.max(5, 1.0 * robustSigma)) || r2 < 0.15;
    if (!flat) {
      // Profile scan over the peak location, re-optimising the side widths locally.
      const profMu = [], profSse = [];
      for (let mi = 0; mi <= 60; mi++) {
        const mu = MU_LO + (MU_HI - MU_LO) * mi / 60;
        let bestS = Infinity;
        for (const fl of [0.75, 0.92, 1.1, 1.32]) {
          const l = clamp(best.sL * fl, 0.14, 3.2);
          for (const fr of [0.75, 0.92, 1.1, 1.32]) {
            const r = clamp(best.sR * fr, 0.14, 3.2);
            if (r / l < 0.66 || r / l > 1.5) continue;
            const e = evalPoint(mu, l, r, cache).sse;
            if (e < bestS) bestS = e;
          }
        }
        profMu.push(mu); profSse.push(bestS);
      }
      const sseMin = Math.min(...profSse);
      const s2 = Math.max(0.6, robustSigma * robustSigma);
      let pw = 0, pm = 0, pm2 = 0;
      for (let i = 0; i < profMu.length; i++) {
        const w = Math.exp(-0.5 * Math.max(0, profSse[i] - sseMin) / s2);
        pw += w; pm += w * profMu[i]; pm2 += w * profMu[i] * profMu[i];
      }
      const pmean = pw > 0 ? pm / pw : best.mu;
      const pvar = pw > 0 ? Math.max(0, pm2 / pw - pmean * pmean) : 0;
      seLog = Math.sqrt(pvar);
      if (!Number.isFinite(seLog) || seLog <= 1e-6) {
        // Very clean data can underflow the posterior weights; use the local curvature of the
        // profile SSE around its minimum instead.
        const bi = profSse.indexOf(sseMin);
        const h = (MU_HI - MU_LO) / 60;
        let second = 0;
        if (bi > 0 && bi < profSse.length - 1) second = profSse[bi - 1] + profSse[bi + 1] - 2 * sseMin;
        seLog = second > 1e-9 ? h * Math.sqrt(2 * s2 / second) : 0.25;
        seLog = clamp(seLog, 0.012, 0.5);
      }
      optimumLog = clamp(best.mu, BOUNDS.lo, BOUNDS.hi);
    } else {
      // No peak detected (flat/noisy response): centre on the best-scoring region.
      const maxY = Math.max(...rows.map((r) => r.y));
      const top = rows.filter((r) => r.y >= maxY - 5);
      const tw = top.reduce((s, r) => s + r.w0, 0);
      optimumLog = clamp(top.reduce((s, r) => s + r.w0 * r.x, 0) / (tw || 1), BOUNDS.lo, BOUNDS.hi);
      seLog = 0.35; muHat = optimumLog; amplitude = 0; width = 1.0;
    }
    const effA = flat ? 0 : A;
    const gaussAt = (l) => { const dx = l - muHat; return Math.exp(-dx * dx * (dx < 0 ? 1 / (2 * sL * sL) : 1 / (2 * sR * sR))); };
    const curvature = flat ? 0 : -A / (2 * width * width);
    const predict = (logSens, taskId = null) => {
      const l = Math.log(clampSens(Math.exp(logSens)));
      const base = taskId && taskId in taskBias ? meanT + taskBias[taskId] : meanT;
      return clamp(base + effA * gaussAt(l), 0, 100);
    };
    const predictAllTasks = (logSens) => mean(HIP_TASKS.map((t) => predict(logSens, t)));
    return {
      n, flat, taskMeans, taskBias, biasMean: meanT, amplitude: effA, mu: muHat, width, widthLeft: sL, widthRight: sR,
      curvature, a2: curvature, sigma: robustSigma, sigmaResidual: robustSigma,
      r2, sse, optimumLog, optimumSens: Math.exp(optimumLog), seLog,
      predict, predictAllTasks, convex: flat
    };
  }

  // ---------- blind candidate planning ----------
  function coarseBracket(currentSens) {
    const cur = clampSens(currentSens);
    const lo = clamp(Math.min(cur / 5, 0.12), SENS_MIN, SENS_MAX);
    const hi = clamp(Math.max(cur * 5, 1.3), SENS_MIN, SENS_MAX);
    return lo < hi ? [lo, hi] : [SENS_MIN, SENS_MAX];
  }
  function coarseSensList() {
    // Four blind candidates spanning the full VALORANT 0.05..2.0 range at even log-spacing.
    // The edges sit half a step inside the limits so a peak anywhere in range is bracketed.
    const span = BOUNDS.hi - BOUNDS.lo;
    return [0.125, 0.375, 0.625, 0.875].map((f) => round3(Math.exp(BOUNDS.lo + f * span)));
  }
  function logsAround(centerLog, delta) {
    // Three distinct log-sensitivities centred on centerLog, shifted inward near the range limits.
    const lo = BOUNDS.lo, hi = BOUNDS.hi;
    let c = clamp(centerLog, lo, hi);
    const xs = [];
    if (c - delta < lo) { xs.push(lo, lo + delta, lo + 2 * delta); }
    else if (c + delta > hi) { xs.push(hi - 2 * delta, hi - delta, hi); }
    else { xs.push(c - delta, c, c + delta); }
    const out = [];
    for (const raw of xs) {
      let x = clamp(raw, lo, hi);
      while (out.some((y) => Math.abs(y - x) < 0.025)) x = Math.min(hi, x + 0.03);
      if (x > hi) continue;
      if (!out.some((y) => Math.abs(y - x) < 0.025)) out.push(x);
    }
    while (out.length < 3) {
      const cand = clamp((out.length ? out[out.length - 1] : c) - 0.05, lo, hi);
      if (out.some((y) => Math.abs(y - cand) < 0.02)) break;
      out.push(cand);
    }
    return out.sort((a, b) => a - b).map((x) => round3(Math.exp(x)));
  }
  function refineSensList(fit, testedSens, observations = [], goalId = "experienced") {
    // Backwards-compatible helper: pick three local points around the fitted peak (or around the
    // best observation when no fit is supplied).
    let center = fit ? fit.optimumLog : null;
    if (!Number.isFinite(center)) {
      let best = null;
      for (const o of observations) {
        if (!o || !Number.isFinite(o.sens) || !Number.isFinite(o.score)) continue;
        const adj = o.score - (Number.isFinite(o.seq) ? learningPenalty(o.seq, goalId) : 0);
        if (!best || adj > best.adj) best = { adj, x: Math.log(clampSens(o.sens)) };
      }
      if (best) center = best.x;
      else if (testedSens && testedSens.length) center = Math.log(testedSens.slice().sort((a, b) => a - b)[Math.floor(testedSens.length / 2)]);
      else center = Math.log(0.4);
    }
    return logsAround(center, 0.18);
  }

  // Trial helpers ------------------------------------------------------------
  function makeTrial(state, spec) {
    const id = "t" + (state.nextTrialId++);
    return { id, ...spec };
  }
  function taskTrials(state, phase) { return state.trials.filter((t) => t.phase === phase && t.valid !== false); }
  function countedHipTrials(state) { return state.trials.filter((t) => t.counted && HIP_TASKS.includes(t.taskId) && t.valid !== false && Number.isFinite(t.score) && t.phase !== "warmup"); }

  class FinderEngine {
    constructor(options = {}) {
      if (options.state) {
        this.state = JSON.parse(JSON.stringify(options.state));
        this.state.rng = this.state.rng >>> 0;
        return;
      }
      const currentSens = Number(options.currentSens);
      if (!Number.isFinite(currentSens) || currentSens <= 0) throw new Error("Current sensitivity must be a positive number.");
      const dpi = Number(options.dpi);
      if (!validateDpi(dpi)) throw new Error("DPI must be between 100 and 32000.");
      const goal = options.goal === "novice" ? "novice" : "experienced";
      const mode = options.mode === "adsScope" ? "adsScope" : "hipfire";
      const seed = (Number.isFinite(Number(options.seed)) ? Number(options.seed) : ((Date.now() ^ Math.floor(Math.random() * 0x7fffffff)) >>> 0)) >>> 0;
      const currentAds = Number.isFinite(Number(options.currentAds)) && Number(options.currentAds) > 0 ? Number(options.currentAds) : 1.0;
      const currentScoped = Number.isFinite(Number(options.currentScoped)) && Number(options.currentScoped) > 0 ? Number(options.currentScoped) : 1.0;
      this.state = {
        version: VERSION, id: options.id || "finder-" + seed.toString(36) + "-" + Date.now().toString(36),
        createdAt: options.createdAt || new Date().toISOString(), rng: seed, seed,
        currentSens, startSens: currentSens, dpi, goal, mode, currentAds, currentScoped,
        trials: [], queue: [], nextTrialId: 1, finished: false, recommendation: null,
        plannedRefine: false, plannedFine: false, plannedConfirm: false, plannedAds: false, plannedScope: false,
        hipSens: null, updatedAt: new Date().toISOString(),
      };
      this._planInitial();
    }
    rand() { return nextRandom(this.state); }
    _planInitial() {
      const s = this.state;
      // Warm-up: one unscored flick trial at the current sensitivity (absorbs first-use learning).
      s.queue.push(makeTrial(s, { phase: "warmup", taskId: "flick", scenario: "flick", sens: s.currentSens, zoom: false, blindCode: "W", counted: false, warmup: true }));
      // Coarse scan: 4 blind candidates spanning the VALORANT range; every candidate runs the same
      // goal task pair so candidate comparisons are not confounded by task difficulty.
      const candidates = coarseSensList().map((sens, i) => ({ key: "c" + (i + 1), sens }));
      const codes = shuffledCodes(4, () => this.rand());
      const codeFor = new Map(candidates.map((c, i) => [c.key, codes[i]]));
      const tasks = GOALS[s.goal].confirmTasks;
      const specs = [];
      for (const cand of candidates) {
        for (const taskId of tasks) specs.push({ phase: "coarse", taskId, scenario: TASKS[taskId].scenario, sens: cand.sens, zoom: false, blindCode: codeFor.get(cand.key), candidateKey: cand.key, candidateRole: "coarse", counted: true });
      }
      s.queue.push(...shuffle(specs, () => this.rand()).map((spec) => makeTrial(s, spec)));
    }
    nextTrial() {
      const s = this.state;
      if (s.finished) return null;
      if (!s.queue.length) this._advancePlanning();
      return s.finished ? null : JSON.parse(JSON.stringify(s.queue[0]));
    }
    pendingTrial() { return this.state.queue[0] ? JSON.parse(JSON.stringify(this.state.queue[0])) : null; }
    submitTrial(payload, options = {}) {
      const s = this.state;
      if (s.finished || !s.queue.length) throw new Error("No Finder trial is waiting for a result.");
      const trial = s.queue[0];
      const seq = s.trials.length;
      let scored;
      if (options.synthetic && payload && Number.isFinite(payload.score)) {
        scored = { taskId: trial.taskId, kind: TASKS[trial.taskId].kind, score: round3(clamp(payload.score, 0, 100)), valid: true, metrics: payload.metrics || {}, components: payload.components || {} };
      } else {
        try { scored = scoreTrial(trial.taskId, payload, s.goal); }
        catch (err) {
          scored = { taskId: trial.taskId, kind: TASKS[trial.taskId].kind, score: 0, valid: false, metrics: {}, components: {}, error: String(err?.message || err) };
        }
      }
      // A blank/partial round (no shots for click tasks, no frames for tracking, or malformed args) is
      // not evidence about sensitivity. Never shift the queue or record it: the UI offers Retry and
      // resuming re-enters the same pending trial.
      if (!scored.valid && !options.allowInvalid) {
        return {
          ...JSON.parse(JSON.stringify(trial)), seq, score: null, valid: false, invalid: true, taskKind: scored.kind,
          metrics: scored.metrics || {}, components: scored.components || {}, reason: scored.error || "No valid shots or tracking frames were recorded.",
          at: options.at || new Date().toISOString(),
        };
      }
      s.queue.shift();
      const phaseWeight = trial.phase === "warmup" ? 0 : trial.phase === "confirm" ? 1.25 : trial.phase === "fine" ? 1.15 : trial.phase === "refine" ? 1.1 : 1;
      const reliabilityWeight = trial.phase === "warmup" ? 1 : trialReliability(trial.taskId, scored.metrics);
      const noiseFactor = trial.phase === "warmup" ? 1 : trialNoiseFactor(trial.taskId, scored.metrics);
      const result = {
        ...trial, seq, score: scored.score, valid: scored.valid, taskKind: scored.kind,
        metrics: scored.metrics || {}, components: scored.components || {},
        weight: phaseWeight * reliabilityWeight, reliabilityWeight: round3(reliabilityWeight), noiseFactor: round3(noiseFactor),
        at: options.at || new Date().toISOString(),
      };
      s.trials.push(result); s.updatedAt = new Date().toISOString();
      this._advancePlanning();
      return JSON.parse(JSON.stringify(result));
    }
    _advancePlanning() {
      const s = this.state;
      while (!s.queue.length && !s.finished) {
        if (!s.plannedRefine) { this._planRefine(); s.plannedRefine = true; continue; }
        if (!s.plannedFine) { this._planFine(); s.plannedFine = true; continue; }
        if (!s.plannedConfirm) { this._planConfirm(); s.plannedConfirm = true; continue; }
        if (s.mode === "adsScope" && !s.plannedAds) { this._planAds(); s.plannedAds = true; continue; }
        if (s.mode === "adsScope" && !s.plannedScope) { this._planScope(); s.plannedScope = true; continue; }
        s.recommendation = buildRecommendation(s);
        s.finished = true;
      }
    }
    _planRefine() {
      const s = this.state;
      const coarse = taskTrials(s, "coarse");
      const candKeys = [...new Set(coarse.map((t) => t.candidateKey))];
      let bestKey = candKeys[0], bestQ = -Infinity;
      for (const key of candKeys) {
        const group = coarse.filter((t) => t.candidateKey === key);
        const q = mean(group.map((t) => t.score - learningPenalty(t.seq, s.goal)));
        if (q > bestQ) { bestQ = q; bestKey = key; }
      }
      const bestSens = coarse.find((t) => t.candidateKey === bestKey).sens;
      const cands = logsAround(Math.log(bestSens), 0.26);
      const keys = ["r1", "r2", "r3"];
      const codes = shuffledCodes(cands.length, () => this.rand());
      // Refine on the complementary task pair (not used in coarse) so every hipfire task is covered;
      // all three candidates still share the same pair for clean comparisons.
      const otherTasks = HIP_TASKS.filter((t) => !GOALS[s.goal].confirmTasks.includes(t));
      const order = shuffle([0, 1, 2], () => this.rand());
      const specs = [];
      order.forEach((ci) => {
        for (const taskId of shuffle(otherTasks, () => this.rand())) specs.push(makeTrial(s, { phase: "refine", taskId, scenario: TASKS[taskId].scenario, sens: cands[ci], zoom: false, blindCode: codes[ci], candidateKey: keys[ci], candidateRole: "refine", counted: true }));
      });
      s.queue.push(...shuffle(specs, () => this.rand()));
    }
    _planFine() {
      const s = this.state;
      const fit = fitPerformanceModel(countedHipTrials(s), s.goal);
      const center = fit ? fit.optimumLog : Math.log(clampSens(s.currentSens));
      const delta = fit ? clamp(0.22 * (fit.width || 0.8), 0.11, 0.22) : 0.18;
      const cands = logsAround(center, delta);
      const keys = ["f1", "f2", "f3"];
      const codes = shuffledCodes(cands.length, () => this.rand());
      // Every fine-tune candidate runs the same two goal tasks, so local peak comparisons are clean.
      const tasks = GOALS[s.goal].confirmTasks;
      const order = shuffle([0, 1, 2], () => this.rand());
      const specs = [];
      order.forEach((ci) => {
        for (const taskId of shuffle(tasks, () => this.rand())) specs.push(makeTrial(s, { phase: "fine", taskId, scenario: TASKS[taskId].scenario, sens: cands[ci], zoom: false, blindCode: codes[ci], candidateKey: keys[ci], candidateRole: "fine", counted: true }));
      });
      s.queue.push(...shuffle(specs, () => this.rand()));
    }
    _planConfirm() {
      const s = this.state;
      const fit = fitPerformanceModel(countedHipTrials(s), s.goal);
      const xRec = fit ? clamp(fit.optimumLog, BOUNDS.lo, BOUNDS.hi) : Math.log(clampSens(s.currentSens));
      const recSens = clampSens(Math.exp(xRec));
      const tested = [...new Set(countedHipTrials(s).map((t) => round3(t.sens)))];
      let challenger;
      if (Math.abs(Math.log(s.currentSens) - xRec) >= 0.055) challenger = clampSens(s.currentSens);
      else {
        const others = tested.filter((v) => Math.abs(Math.log(v) - xRec) >= 0.06).sort((a, b) => Math.abs(Math.log(a) - xRec) - Math.abs(Math.log(b) - xRec));
        challenger = others.length ? others[0] : clampSens(Math.exp(clamp(xRec + (xRec > 0 ? -0.12 : 0.12), BOUNDS.lo, BOUNDS.hi)));
      }
      challenger = clampSens(round3(challenger));
      if (Math.abs(Math.log(challenger) - xRec) < 0.02) challenger = clampSens(round3(Math.exp(clamp(xRec + (xRec > Math.log(0.5) ? -0.12 : 0.12), BOUNDS.lo, BOUNDS.hi))));
      const roleCodes = shuffledCodes(2, () => this.rand(), ["A", "B"]);
      const roleCode = { rec: roleCodes[0], challenger: roleCodes[1] };
      s.confirmPlan = { recSens: round3(recSens), challengerSens: challenger, challengerIsCurrent: Math.abs(Math.log(challenger) - Math.log(s.currentSens)) < 0.025, tasks: GOALS[s.goal].confirmTasks, roleCode };
      const trials = [];
      for (const role of ["rec", "challenger"]) for (const taskId of s.confirmPlan.tasks) {
        trials.push({ phase: "confirm", taskId, scenario: TASKS[taskId].scenario, sens: role === "rec" ? s.confirmPlan.recSens : challenger, zoom: false, blindCode: roleCode[role], candidateKey: role, candidateRole: role, counted: true });
      }
      s.queue.push(...shuffle(trials, () => this.rand()).map((spec) => makeTrial(s, spec)));
    }
    _hipRecAtConfirm() {
      const s = this.state;
      const obs = countedHipTrials(s);
      const fit = fitPerformanceModel(obs, s.goal);
      let sens = clampSens(Math.exp(fit ? clamp(fit.optimumLog, BOUNDS.lo, BOUNDS.hi) : Math.log(s.currentSens)));
      // Anchor the blind ADS/scope multiplier checks on the same conservative hipfire
      // recommendation the results screen will show (not the raw peak when it is uncertain).
      const conf = s.trials.filter((t) => t.phase === "confirm");
      const recTrials = conf.filter((t) => t.candidateRole === "rec"), chalTrials = conf.filter((t) => t.candidateRole === "challenger");
      const recMean = recTrials.length ? meanOf(recTrials.map((t) => t.score)) : null;
      const chalMean = chalTrials.length ? meanOf(chalTrials.map((t) => t.score)) : null;
      const delta = recMean !== null && chalMean !== null ? recMean - chalMean : 0;
      const uncertain = !fit || fit.flat === true || (Number.isFinite(fit.seLog) && fit.seLog > 0.07);
      if (uncertain && delta < 6) sens = clampSens(s.currentSens);
      if (Math.abs(sens - s.currentSens) / s.currentSens < 0.03) sens = clampSens(s.currentSens);
      return round3(sens);
    }
    _planAds() {
      const s = this.state;
      const hipSens = s.hipSens || this._hipRecAtConfirm();
      s.hipSens = hipSens;
      const mults = [0.8, 1.0, 1.2];
      const codes = shuffledCodes(mults.length, () => this.rand());
      const specs = [];
      // Three blind trials per multiplier + median aggregation keep one bad trial from flipping close multipliers.
      for (let rep = 0; rep < 3; rep++) for (let mi = 0; mi < mults.length; mi++) {
        specs.push(makeTrial(s, { phase: "ads", taskId: "ads", scenario: "ads", sens: hipSens, zoom: true, zoomKind: "ads", zoomMultiplier: 1.5, multiplier: mults[mi], blindCode: codes[mi], candidateKey: "ads-" + mults[mi], candidateRole: "ads", counted: false }));
      }
      s.queue.push(...shuffle(specs, () => this.rand()));
    }
    _planScope() {
      const s = this.state;
      const hipSens = s.hipSens || this._hipRecAtConfirm();
      const mults = [0.8, 1.0, 1.2];
      const codes = shuffledCodes(mults.length, () => this.rand());
      const specs = [];
      for (let rep = 0; rep < 3; rep++) for (let mi = 0; mi < mults.length; mi++) {
        specs.push(makeTrial(s, { phase: "scope", taskId: "scope", scenario: "scope", sens: hipSens, zoom: true, zoomKind: "scope", zoomMultiplier: 2.5, multiplier: mults[mi], blindCode: codes[mi], candidateKey: "scope-" + mults[mi], candidateRole: "scope", counted: false }));
      }
      s.queue.push(...shuffle(specs, () => this.rand()));
    }
    progress() {
      const s = this.state;
      const total = { hipfire: 25, adsScope: 43 }[s.mode] || 25;
      const completed = s.trials.length;
      const next = s.queue[0] || null;
      const phase = s.finished ? "done" : next ? next.phase : "planning";
      const labels = { warmup: "Warm-up", coarse: "Coarse scan", refine: "Refine", fine: "Fine-tune", confirm: "Blind confirmation", ads: "ADS check", scope: "Scope check", done: "Results", planning: "Planning" };
      return { completed, total, index: Math.min(total, completed + (next ? 1 : 0)), phase, phaseLabel: labels[phase] || phase, percent: Math.round((completed / total) * 100), finished: s.finished };
    }
    isFinished() { return !!this.state.finished; }
    recommendation() { return this.state.recommendation; }
    toJSON() { return JSON.parse(JSON.stringify(this.state)); }
    static fromJSON(state) { return new FinderEngine({ state }); }
  }

  // ---------- final recommendation ----------
  function meanOf(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0; }
  function buildCurve(fit, obs, currentSens, recSens) {
    if (!fit) return [];
    const points = [];
    for (let i = 0; i <= 60; i++) {
      const l = BOUNDS.lo + (BOUNDS.hi - BOUNDS.lo) * (i / 60);
      points.push({ sens: round3(Math.exp(l)), predicted: round3(fit.predictAllTasks(l)) });
    }
    const adjusted = obs.map((o) => ({ sens: round3(o.sens), raw: o.score, adjusted: round3(clamp(o.score - (fit.taskBias[o.taskId] ?? 0) + fit.biasMean - learningPenalty(o.seq, o.goal || "experienced"), 0, 100)), taskId: o.taskId, phase: o.phase, blindCode: o.blindCode }));
    return { points, observations: adjusted, recSens: round3(recSens), currentSens: round3(currentSens) };
  }
  function multiplierChoice(trials, phase, fallback) {
    const rows = trials.filter((t) => t.phase === phase && Number.isFinite(t.multiplier) && Number.isFinite(t.score));
    const median = (a) => { const b = [...a].sort((x, y) => x - y); if (!b.length) return 0; const mid = Math.floor(b.length / 2); return b.length % 2 ? b[mid] : (b[mid - 1] + b[mid]) / 2; };
    // Median across repeated blind trials per multiplier, with scatter (MAD/min/max/range) so noisy
    // zoom trials never produce an over-confident multiplier verdict.
    const groups = new Map();
    for (const t of rows) {
      const key = round3(t.multiplier);
      const g = groups.get(key) || { multiplier: t.multiplier, scores: [], blindCode: t.blindCode };
      g.scores.push(t.score); groups.set(key, g);
    }
    const tested = [...groups.values()].map((g) => {
      const sorted = [...g.scores].sort((a, b) => a - b);
      const med = median(sorted);
      const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
      const mad = median(sorted.map((v) => Math.abs(v - med)));
      return {
        multiplier: g.multiplier, score: round3(med), mean: round3(mean), trials: sorted.length, blindCode: g.blindCode,
        mad: round3(mad), min: round3(sorted[0]), max: round3(sorted[sorted.length - 1]), range: round3(sorted[sorted.length - 1] - sorted[0]),
      };
    }).sort((a, b) => a.multiplier - b.multiplier);
    const base = tested.find((t) => Math.abs(t.multiplier - 1.0) < 1e-6);
    const alts = tested.filter((t) => Math.abs(t.multiplier - 1.0) >= 1e-6).sort((a, b) => b.score - a.score);
    const bestAlt = alts[0] || null;
    const baseScore = base ? base.score : null;
    const pooledNoise = median(tested.map((t) => t.mad));
    const noise = round3(Math.max(pooledNoise, bestAlt ? bestAlt.mad : 0, base ? base.mad : 0));
    const noisy = noise > 4.0;
    // Trial scatter raises the win threshold (4 -> up to 8 pts) and prevents "Medium" confidence.
    const minMargin = round3(4.0 + 0.5 * clamp(noise - 1, 0, 8));
    let chosen = 1.0, margin = 0, confidence = "Low", blockedByNoise = false;
    if (bestAlt && baseScore !== null) {
      margin = bestAlt.score - baseScore;
      if (margin >= minMargin) { chosen = bestAlt.multiplier; confidence = (margin >= 9.0 && !noisy) ? "Medium" : "Low"; }
      else if (noisy && margin >= 4.0) { chosen = 1.0; confidence = "Low"; blockedByNoise = true; }
      else confidence = (margin <= -3 && !noisy) ? "Medium" : "Low";
    } else if (!base && tested.length) { chosen = fallback ?? 1.0; }
    return {
      multiplier: chosen, defaulted: chosen === 1.0, tested, margin: round3(margin), confidence, baseScore,
      bestAlt: bestAlt ? bestAlt.multiplier : null, noise, noisy, minMargin, blockedByNoise,
    };
  }
  // Coaching diagnostics across the scored hipfire trials: shot-noise separation (true aim vs
  // recoil/spread, moving targets and blinding) plus aim habits (finish overshoot/undershoot, path
  // corrections/settle, timing, centre bias, first-seen error, pre-aim hold and tracking). These
  // describe what to practise; they never change the fit or the score.
  function buildCoachingDiagnostics(observations) {
    const obs = (Array.isArray(observations) ? observations : []).filter((o) => o && HIP_TASKS.includes(o.taskId));
    const clickObs = obs.filter((o) => TASKS[o.taskId]?.kind === "click");
    const trackObs = obs.filter((o) => TASKS[o.taskId]?.kind === "tracking");
    const metricsOf = (o) => o.metrics || {};
    const hasNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
    const r3 = (v) => Math.round(v * 1000) / 1000;
    const sumList = (list, fn) => finiteSum(list, fn);
    function finiteSum(list, fn) { let t = 0; for (const o of list) { const v = fn(o); if (hasNum(v)) t += Number(v); } return t; }
    function wMean(list, valueFn, weightFn, digits = 3) {
      let sw = 0, sv = 0;
      for (const o of list) {
        const v = valueFn(o); if (!hasNum(v)) continue;
        const rawW = weightFn(o); const w = hasNum(rawW) && Number(rawW) > 0 ? Number(rawW) : 1;
        sw += w; sv += Number(v) * w;
      }
      if (!sw) return null;
      const f = 10 ** digits; return Math.round((sv / sw) * f) / f;
    }
    const noiseObs = clickObs.filter((o) => { const m = metricsOf(o); return hasNum(m.trueAimAccuracyPct) || hasNum(m.trueAimMisses) || hasNum(m.recoilHeavyMisses) || hasNum(m.movingMisses); });
    let shots = 0, hits = 0, trueAimShots = 0, trueAimHits = 0, trueAimMisses = 0, recoilHeavyMisses = 0, movingMisses = 0, blindedMisses = 0, spares = 0;
    let trueAimHitsKnown = true;
    for (const o of noiseObs) {
      const m = metricsOf(o);
      shots += Number(m.effectiveShots ?? m.shots ?? 0) || 0;
      hits += Number(m.hits ?? 0) || 0;
      if (hasNum(m.trueAimShots)) trueAimShots += Number(m.trueAimShots);
      if (hasNum(m.trueAimHits)) trueAimHits += Number(m.trueAimHits);
      else if (hasNum(m.trueAimShots) && hasNum(m.trueAimMisses)) trueAimHits += Math.max(0, Number(m.trueAimShots) - Number(m.trueAimMisses));
      else if (hasNum(m.trueAimShots)) trueAimHitsKnown = false;
      if (hasNum(m.trueAimMisses)) trueAimMisses += Number(m.trueAimMisses);
      if (hasNum(m.recoilHeavyMisses)) recoilHeavyMisses += Number(m.recoilHeavyMisses);
      if (hasNum(m.movingMisses)) movingMisses += Number(m.movingMisses);
      if (hasNum(m.blindedMisses)) blindedMisses += Number(m.blindedMisses);
      if (hasNum(m.spares)) spares += Number(m.spares);
    }
    const trueAimAcc = trueAimShots > 0 ? r3(((trueAimHitsKnown ? trueAimHits : Math.max(0, trueAimShots - trueAimMisses)) / trueAimShots) * 100) : null;
    const noise = {
      trials: noiseObs.length, shots, hits,
      accuracyPct: shots > 0 ? r3((hits / shots) * 100) : null,
      trueAimShots, trueAimHits: trueAimShots > 0 ? (trueAimHitsKnown ? trueAimHits : Math.max(0, trueAimShots - trueAimMisses)) : null,
      trueAimMisses: trueAimShots > 0 ? trueAimMisses : null, trueAimAccuracyPct: trueAimAcc,
      recoilHeavyMisses: noiseObs.length ? recoilHeavyMisses : null,
      movingMisses: noiseObs.length ? movingMisses : null,
      blindedMisses: noiseObs.length ? blindedMisses : null,
      spares: noiseObs.length ? spares : null,
      affected: noiseObs.length > 0 && (recoilHeavyMisses + movingMisses + blindedMisses) > 0,
      downweightedTrials: obs.filter((o) => Number.isFinite(Number(o.noiseFactor)) && Number(o.noiseFactor) < 0.995).length,
    };
    const approachW = (o) => { const m = metricsOf(o); if (hasNum(m.approaches) && Number(m.approaches) > 0) return Number(m.approaches); return hasNum(m.kills) && Number(m.kills) > 0 ? Number(m.kills) : 0; };
    const killW = (o) => { const m = metricsOf(o); return hasNum(m.kills) && Number(m.kills) > 0 ? Number(m.kills) : 0; };
    const trueW = (o) => { const m = metricsOf(o); return hasNum(m.trueAimShots) && Number(m.trueAimShots) > 0 ? Number(m.trueAimShots) : 0; };
    const holdW = (o) => { const m = metricsOf(o); return hasNum(m.preAimHoldKills) && Number(m.preAimHoldKills) > 0 ? Number(m.preAimHoldKills) : 0; };
    const preAimHoldKills = Math.round(sumList(clickObs, (o) => metricsOf(o).preAimHoldKills));
    const compKeys = ["accuracy", "speed", "time", "precision", "consistency"];
    const compMeans = {};
    for (const k of compKeys) {
      const vals = clickObs.map((o) => (o.components && typeof o.components === "object" ? o.components[k] : null)).map((v) => (hasNum(v) ? Number(v) : NaN)).filter(Number.isFinite);
      compMeans[k] = vals.length ? r3(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
    }
    const compTrials = clickObs.filter((o) => o.components && typeof o.components === "object" && compKeys.some((k) => hasNum(o.components[k]))).length;
    let weakestComp = null, weakestCompValue = null, strongestComp = null, strongestCompValue = null;
    if (compTrials > 0) {
      let minV = Infinity, maxV = -Infinity;
      for (const k of compKeys) {
        const v = compMeans[k]; if (v === null) continue;
        if (v < minV) { minV = v; weakestComp = k; weakestCompValue = v; }
        if (v > maxV) { maxV = v; strongestComp = k; strongestCompValue = v; }
      }
    }
    const components = {
      click: {
        trials: compTrials, accuracy: compMeans.accuracy, speed: compMeans.speed, time: compMeans.time, precision: compMeans.precision, consistency: compMeans.consistency,
        weakest: weakestComp, weakestValue: weakestCompValue, strongest: strongestComp, strongestValue: strongestCompValue,
      },
    };
    const habits = {
      clickTrials: clickObs.length, trackingTrials: trackObs.length,
      kills: Math.round(sumList(clickObs, (o) => metricsOf(o).kills)),
      approaches: Math.round(sumList(clickObs, (o) => metricsOf(o).approaches)),
      overshootPct: wMean(clickObs, (o) => metricsOf(o).overshootPct, approachW, 1),
      undershootPct: wMean(clickObs, (o) => metricsOf(o).undershootPct, approachW, 1),
      onTargetPct: wMean(clickObs, (o) => metricsOf(o).onTargetPct, approachW, 1),
      pathEfficiencyPct: wMean(clickObs, (o) => metricsOf(o).pathEfficiencyPct, approachW, 1),
      avgStraightnessPct: wMean(clickObs, (o) => metricsOf(o).avgStraightnessPct, killW, 1),
      avgCorrections: wMean(clickObs, (o) => metricsOf(o).avgCorrections, killW, 3),
      avgSettleMs: wMean(clickObs, (o) => metricsOf(o).avgSettleMs, killW, 1),
      avgPathDeg: wMean(clickObs, (o) => metricsOf(o).avgPathDeg, killW, 3),
      avgKillTime: wMean(clickObs, (o) => metricsOf(o).avgKillTime, killW, 3),
      avgTimeToFirstHitMs: wMean(clickObs, (o) => metricsOf(o).avgTimeToFirstHitMs, killW, 1),
      avgFirstHitToKillMs: wMean(clickObs, (o) => metricsOf(o).avgFirstHitToKillMs, killW, 1),
      avgFirstSeenErrorDeg: wMean(clickObs, (o) => metricsOf(o).avgFirstSeenErrorDeg, killW, 3),
      preAimHoldKills,
      avgPreAimHoldMs: wMean(clickObs, (o) => metricsOf(o).avgPreAimHoldMs, holdW, 1),
      avgCenterErrorDeg: wMean(clickObs, (o) => metricsOf(o).trueAimCenterMeanTotalDeg, trueW, 3),
      centerBiasHDeg: wMean(clickObs, (o) => metricsOf(o).trueAimCenterBiasHDeg, trueW, 3),
      centerBiasVDeg: wMean(clickObs, (o) => metricsOf(o).trueAimCenterBiasVDeg, trueW, 3),
      targetsSeen: Math.round(sumList(clickObs, (o) => metricsOf(o).targetsSeen)),
      targetsHit: Math.round(sumList(clickObs, (o) => metricsOf(o).targetsHit)),
      targetsKilled: Math.round(sumList(clickObs, (o) => metricsOf(o).targetsKilled)),
      targetsUnhit: Math.round(sumList(clickObs, (o) => metricsOf(o).targetsUnhit)),
      trackingCoveragePct: wMean(trackObs, (o) => metricsOf(o).coveragePct, () => 1, 1),
      trackingSmoothnessPct: wMean(trackObs, (o) => metricsOf(o).smoothnessPct, () => 1, 1),
      trackingHeadSharePct: wMean(trackObs, (o) => metricsOf(o).headSharePct, () => 1, 1),
    };
    const advice = [];
    if (noise.affected) {
      const parts = [];
      if (recoilHeavyMisses > 0) parts.push(recoilHeavyMisses + " recoil/spread");
      if (movingMisses > 0) parts.push(movingMisses + " moving-target");
      if (blindedMisses > 0) parts.push(blindedMisses + " blinded");
      const acc = noise.trueAimAccuracyPct !== null && noise.accuracyPct !== null
        ? ` True-aim accuracy was ${noise.trueAimAccuracyPct.toFixed(1)}% vs ${noise.accuracyPct.toFixed(1)}% on all aimed shots.` : "";
      advice.push(`Shot noise: ${parts.join(", ")} miss(es) across the scored trials were not pure still-target aim.${acc} Those misses reflect spray, target motion or visibility, not sensitivity error.`);
    }
    if (noise.downweightedTrials > 0) {
      advice.push(`Fit weighting: ${noise.downweightedTrials} noisy trial(s) carried reduced weight (x0.50-1.00 clean-aim factor), so recoil/spread or moving-target noise cannot dominate the sensitivity curve.`);
    }
    if (habits.overshootPct !== null && habits.undershootPct !== null && (habits.overshootPct >= 15 || habits.undershootPct >= 15)) {
      if (habits.overshootPct >= habits.undershootPct + 8) advice.push(`Flick finish: ${habits.overshootPct.toFixed(0)}% of approaches overshot past the target vs ${habits.undershootPct.toFixed(0)}% stopping short. Overshoot is already penalised in the fit's precision term; practice stopping on target in Micro Precision / Flick drills.`);
      else if (habits.undershootPct >= habits.overshootPct + 8) advice.push(`Flick finish: ${habits.undershootPct.toFixed(0)}% of approaches stopped short vs ${habits.overshootPct.toFixed(0)}% overshooting. The fit's precision term already accounts for it; practice committing through the target.`);
    }
    if ((habits.centerBiasHDeg !== null && Math.abs(habits.centerBiasHDeg) >= 0.25) || (habits.centerBiasVDeg !== null && Math.abs(habits.centerBiasVDeg) >= 0.3)) {
      const bits = [];
      if (habits.centerBiasHDeg !== null && Math.abs(habits.centerBiasHDeg) >= 0.25) bits.push(`${Math.abs(habits.centerBiasHDeg).toFixed(2)}° ${habits.centerBiasHDeg > 0 ? "right" : "left"} horizontal`);
      if (habits.centerBiasVDeg !== null && Math.abs(habits.centerBiasVDeg) >= 0.3) bits.push(`${Math.abs(habits.centerBiasVDeg).toFixed(2)}° ${habits.centerBiasVDeg > 0 ? "above" : "below"} vertical`);
      advice.push(`Crosshair finish: true-aim centre bias was ${bits.join(", ")} of the enemy centre — a placement habit, not a sensitivity fix.`);
    }
    if (habits.targetsSeen > 0 && habits.targetsUnhit > 0) {
      const unhitPct = Math.round((habits.targetsUnhit / habits.targetsSeen) * 100);
      advice.push(`Targets: ${habits.targetsUnhit} of ${habits.targetsSeen} visible enemies (${unhitPct}%) were never hit — work on first-shot acquisition and crosshair placement; escaped targets are not a sensitivity verdict.`);
    }
    if (habits.avgFirstSeenErrorDeg !== null || (preAimHoldKills > 0 && habits.avgPreAimHoldMs !== null)) {
      const bits = [];
      if (habits.avgFirstSeenErrorDeg !== null) bits.push(`crosshair averaged ${habits.avgFirstSeenErrorDeg.toFixed(1)}° from the enemy at first sight`);
      if (preAimHoldKills > 0 && habits.avgPreAimHoldMs !== null) bits.push(`held ${Math.round(habits.avgPreAimHoldMs)} ms before moving on ${preAimHoldKills} kill(s)`);
      advice.push(`Acquisition: ${bits.join("; ")}.`);
    }
    const compLabels = { accuracy: ["accuracy", "Focus on hit rate and stopping on target — accuracy carries the largest goal weight, and misses pull the fit's accuracy term down."], speed: ["speed", "Work on faster target acquisition and pacing — your kill rate is below par, which costs the speed component."], time: ["kill time", "Work on decisive first shots — each kill is taking longer than the task par time."], precision: ["precision", "Work on stopping on target — approach overshoot/undershoot is costing the precision component."], consistency: ["consistency", "Work on repeating the same clean path — path straightness and kill-time variance are costing the consistency component."] };
    if (compTrials > 0 && weakestComp && weakestCompValue !== null && ((strongestCompValue - weakestCompValue) >= 8 || weakestCompValue < 60)) {
      const c = components.click;
      const f0 = (v) => (hasNum(v) ? Number(v).toFixed(0) : "–");
      advice.push(`Score mix: your weakest click component is ${compLabels[weakestComp][0]} (${weakestCompValue.toFixed(0)}/100; accuracy ${f0(c.accuracy)}, speed ${f0(c.speed)}, kill time ${f0(c.time)}, precision ${f0(c.precision)}, consistency ${f0(c.consistency)}). ${compLabels[weakestComp][1]}`);
    }
    return { noise, habits, components, advice };
  }
  function buildRecommendation(s) {
    const goalCfg = GOALS[s.goal]; const obs = countedHipTrials(s);
    const fit = fitPerformanceModel(obs, s.goal);
    let recSens = fit ? clampSens(Math.exp(fit.optimumLog)) : clampSens(s.currentSens);
    const confirmTrials = s.trials.filter((t) => t.phase === "confirm");
    const plan = s.confirmPlan || null;
    const recTrials = confirmTrials.filter((t) => t.candidateRole === "rec");
    const chalTrials = confirmTrials.filter((t) => t.candidateRole === "challenger");
    const recMean = recTrials.length ? meanOf(recTrials.map((t) => t.score)) : null;
    const chalMean = chalTrials.length ? meanOf(chalTrials.map((t) => t.score)) : null;
    const confirmDelta = recMean !== null && chalMean !== null ? recMean - chalMean : 0;
    // Per-task blind-confirmation deltas: a clear win must not be driven by one task while the other
    // contradicts it (one lucky trial would otherwise be enough to override a low-confidence fit).
    const confirmTaskIds = plan?.tasks || [...new Set(confirmTrials.map((t) => t.taskId))];
    const confirmTaskDeltas = confirmTaskIds.map((taskId) => {
      const r = recTrials.filter((t) => t.taskId === taskId).map((t) => t.score).filter((v) => Number.isFinite(v));
      const c = chalTrials.filter((t) => t.taskId === taskId).map((t) => t.score).filter((v) => Number.isFinite(v));
      if (!r.length || !c.length) return null;
      return { taskId, recScore: round3(meanOf(r)), challengerScore: round3(meanOf(c)), delta: round3(meanOf(r) - meanOf(c)) };
    }).filter(Boolean);
    const minTaskDelta = confirmTaskDeltas.length >= 2 ? Math.min(...confirmTaskDeltas.map((d) => d.delta)) : null;
    const confirmationConsistent = confirmTaskDeltas.length < 2 || minTaskDelta > -4;
    // The short blind confirmation cannot override the full 24-trial fit by itself, but when the challenger
    // is the current sensitivity it is the direct head-to-head evidence for whether changing is justified.
    const challengerIsCurrent = !!plan?.challengerIsCurrent;
    const strongConfirmation = !!plan && challengerIsCurrent && recMean !== null && chalMean !== null && confirmDelta >= 6 && confirmationConsistent;
    const plannedSens = plan && Number.isFinite(plan.recSens) ? clampSens(plan.recSens) : null;
    let choseCurrent = false;
    let recommendationSource = "fit";
    let shifted = false;
    // No usable peak or a very uncertain fit (flat response / large profile uncertainty): keep the
    // current sensitivity unless the blind confirmation clearly favors the fitted candidate by >= 6 pts.
    const uncertainFit = !fit || fit.flat === true || (Number.isFinite(fit.seLog) && fit.seLog > 0.07);
    if (uncertainFit && !strongConfirmation) { recSens = clampSens(s.currentSens); choseCurrent = true; recommendationSource = "current"; }
    // The final fit includes the confirmation trials, so its peak can drift away from the candidate that
    // was actually blind-tested. Never present an untested value as "measured on blind confirmation":
    // anchor the recommendation to the tested candidate when it won, or keep current when it did not.
    if (!choseCurrent && plannedSens !== null && Math.abs(Math.log(recSens / plannedSens)) > 0.10) {
      if (challengerIsCurrent && !strongConfirmation) { recSens = clampSens(s.currentSens); choseCurrent = true; recommendationSource = "current"; }
      else { recSens = plannedSens; recommendationSource = "confirmation"; }
    } else if (!choseCurrent && strongConfirmation && plannedSens !== null) {
      if (Math.abs(Math.log(recSens / plannedSens)) > 0.02) recSens = plannedSens;
      recommendationSource = "confirmation";
    }
    if (!choseCurrent && Math.abs(recSens - s.currentSens) / s.currentSens < 0.03) { recSens = clampSens(s.currentSens); choseCurrent = true; recommendationSource = "current"; }
    recSens = round3(recSens);

    // Uncertainty and confidence.
    let seLog = fit?.seLog ?? null;
    const sigma = fit?.sigma ?? 8;
    const curvature = fit?.curvature ?? 0;
    if (!Number.isFinite(seLog) || seLog === null) seLog = clamp(0.38 / Math.sqrt(Math.max(4, obs.length)) * (1 + sigma / 12), 0.05, 0.6);
    seLog = Math.max(0.028, Math.min(0.7, seLog));
    // Near the edges of the 0.05..2.0 range one flank of the peak cannot be sampled, so the fit can
    // look artificially precise; add an honest boundary term to the displayed uncertainty.
    const edgeDist = Math.min(Math.log(recSens) - BOUNDS.lo, BOUNDS.hi - Math.log(recSens));
    const boundaryProx = clamp(1 - (edgeDist - 0.12) / 0.40, 0, 1);
    // Wide residual noise makes model bias/tails more likely even when the local profile looks sharp.
    const seUi = Math.sqrt((1.15 * seLog) ** 2 + 0.035 ** 2 + (0.07 * boundaryProx) ** 2 + (0.01 * sigma) ** 2);
    const ciSpan = clamp(2.0 * seUi, 0.04, 1.3);
    // Residual/noise diagnostics: how far each counted trial sits from the fitted curve. Outlier
    // trials are reported (never hidden) so noise is visible in feedback and exports.
    const residualById = new Map();
    let outlierCount = 0, maxAbsResidual = 0;
    const outlierThreshold = 2.2 * Math.max(0.5, sigma);
    if (fit && obs.length) {
      for (const o of obs) {
        const predicted = fit.predict(Math.log(clampSens(o.sens)), o.taskId);
        const residual = Number(o.score) - predicted;
        residualById.set(o.id, { predicted: round3(predicted), residual: round3(residual) });
        maxAbsResidual = Math.max(maxAbsResidual, Math.abs(residual));
        if (Math.abs(residual) > outlierThreshold) outlierCount += 1;
      }
    }
    // Residual drift over trial order: positive = scores improved beyond the fixed learning correction
    // (warm-up/learning), negative = late-session drop (fatigue). Reported honestly when material,
    // and it lowers confidence so a drifting session is never presented as a precise optimum.
    let driftPoints = 0, driftFlag = false, driftThreshold = 0, driftFactor = 1;
    const driftObs = obs.map((o) => {
      const r = residualById.get(o.id);
      return r ? { seq: Number.isFinite(o.seq) ? Number(o.seq) : 0, res: r.residual } : null;
    }).filter(Boolean);
    if (driftObs.length >= 6) {
      const mx = mean(driftObs.map((d) => d.seq)), my = mean(driftObs.map((d) => d.res));
      let num = 0, den = 0;
      for (const d of driftObs) { const dx = d.seq - mx; num += dx * (d.res - my); den += dx * dx; }
      const seqs = driftObs.map((d) => d.seq);
      const span = Math.max(...seqs) - Math.min(...seqs);
      driftPoints = round3(den > 0 ? (num / den) * span : 0);
      driftThreshold = Math.max(4, sigma * 0.5);
      driftFlag = Math.abs(driftPoints) > driftThreshold;
    }
    if (driftFlag) {
      const excess = clamp((Math.abs(driftPoints) - driftThreshold) / Math.max(4, sigma), 0, 1);
      driftFactor = clamp(0.86 - 0.16 * excess, 0.70, 0.86);
    }
    // Confidence is calibrated against the expected peak-location error: high only when the profile
    // uncertainty is small enough that the recommendation is very likely within ~10% of the peak.
    const accuracyScore = clamp(1 - (seUi - 0.04) / 0.15, 0, 1);
    let confirmFactor = 1;
    if (plan && challengerIsCurrent && confirmDelta < -1.5) confirmFactor = 0.90;
    else if (plan && confirmDelta < -1.5) confirmFactor = 0.85;
    if (!confirmationConsistent) confirmFactor *= 0.85;
    const edgePenalty = (fit && (fit.optimumLog <= BOUNDS.lo + 0.03 || fit.optimumLog >= BOUNDS.hi - 0.03)) ? 0.88 : 1;
    const fitQuality = 0.82 + 0.18 * clamp(((fit?.r2 ?? 0) - 0.55) / 0.4, 0, 1);
    const sampleFactor = 0.92 + 0.08 * clamp((obs.length - 10) / 12, 0, 1);
    const rawConfidence = 100 * accuracyScore * fitQuality * confirmFactor * edgePenalty * sampleFactor * driftFactor;
    const confidence = Math.round(clamp(rawConfidence, 5, 97));
    const confidenceLabel = confidence >= 82 ? "High" : confidence >= 55 ? "Medium" : "Low";
    // Coaching gate: a Low-confidence result without a clearly winning head-to-head confirmation keeps current.
    if (!choseCurrent && confidenceLabel === "Low" && !strongConfirmation) {
      recSens = clampSens(s.currentSens); choseCurrent = true; recommendationSource = "current"; shifted = true;
      recSens = round3(recSens);
    }
    const recLog = Math.log(recSens), curLog = Math.log(clampSens(s.currentSens));
    const confirmationMatches = !!plan && plannedSens !== null && Math.abs(Math.log(recSens / plannedSens)) < 0.02;
    // Before/after: measured only when the displayed recommendation is the exact candidate that was
    // tested head-to-head against current; otherwise model estimates on the goal confirmation tasks.
    let beforeScore, afterScore, improvementPoints, improvementPct, measured;
    if (choseCurrent) {
      const curTasks = goalCfg.confirmTasks;
      beforeScore = plan && challengerIsCurrent && chalMean !== null ? chalMean : (fit ? meanOf(curTasks.map((t) => fit.predict(curLog, t))) : 0);
      afterScore = beforeScore; improvementPoints = 0; improvementPct = 0;
      measured = !!(plan && challengerIsCurrent && recMean !== null && chalMean !== null);
    } else if (plan && challengerIsCurrent && recMean !== null && chalMean !== null && confirmationMatches) {
      beforeScore = chalMean; afterScore = recMean; improvementPoints = confirmDelta; measured = true;
      improvementPct = chalMean > 0 ? (confirmDelta / Math.max(1, chalMean)) * 100 : 0;
    } else {
      const tasks = goalCfg.confirmTasks;
      beforeScore = fit ? meanOf(tasks.map((t) => fit.predict(curLog, t))) : 0;
      afterScore = fit ? meanOf(tasks.map((t) => fit.predict(recLog, t))) : 0;
      improvementPoints = afterScore - beforeScore; measured = false;
      improvementPct = beforeScore > 0 ? (improvementPoints / beforeScore) * 100 : 0;
    }
    // Expected improvement from the model as a second, regularized estimate.
    const predictedBefore = fit ? fit.predictAllTasks(curLog) : null;
    const predictedAfter = fit ? fit.predictAllTasks(recLog) : null;
    const predictedImprovement = predictedBefore !== null ? predictedAfter - predictedBefore : 0;
    // 90% range: the profile width is roughly a 1-sigma error in log-sensitivity.
    const ciLow = round3(clampSens(recSens * Math.exp(-ciSpan)));
    const ciHigh = round3(clampSens(recSens * Math.exp(ciSpan)));
    // Ads / scope multipliers.
    const adsChoice = s.mode === "adsScope" ? multiplierChoice(s.trials, "ads", 1.0) : { multiplier: s.currentAds, defaulted: true, tested: [], margin: 0, confidence: null };
    const scopeChoice = s.mode === "adsScope" ? multiplierChoice(s.trials, "scope", 1.0) : { multiplier: s.currentScoped, defaulted: true, tested: [], margin: 0, confidence: null };
    // Per-task breakdown.
    const perTask = HIP_TASKS.map((taskId) => {
      const trials = obs.filter((t) => t.taskId === taskId);
      const best = trials.slice().sort((a, b) => b.score - a.score)[0] || null;
      const metricRows = trials.map((t) => t.metrics || {});
      const avgMetric = (key) => { const a = metricRows.map((m) => m[key]).filter((v) => Number.isFinite(v)); return a.length ? round3(meanOf(a)) : null; };
      const sumMetric = (key) => { const a = metricRows.map((m) => m[key]).filter((v) => Number.isFinite(v)); return a.length ? round3(a.reduce((x, y) => x + y, 0)) : null; };
      return {
        taskId, label: TASKS[taskId].label, trials: trials.length,
        observedMean: trials.length ? round3(meanOf(trials.map((t) => t.score))) : null,
        best: best ? { sens: round3(best.sens), score: best.score, blindCode: best.blindCode } : null,
        predictedAtRec: fit ? round3(fit.predict(recLog, taskId)) : null, predictedAtCurrent: fit ? round3(fit.predict(curLog, taskId)) : null,
        accuracyPct: avgMetric("accuracyPct"), avgKillTime: avgMetric("avgKillTime"), avgTimeToFirstHitMs: avgMetric("avgTimeToFirstHitMs"), avgFirstHitToKillMs: avgMetric("avgFirstHitToKillMs"), trueAimAccuracyPct: avgMetric("trueAimAccuracyPct"), trueAimCenterMeanTotalDeg: avgMetric("trueAimCenterMeanTotalDeg"), trueAimCenterBiasHDeg: avgMetric("trueAimCenterBiasHDeg"), trueAimCenterBiasVDeg: avgMetric("trueAimCenterBiasVDeg"),
        avgFirstSeenErrorDeg: avgMetric("avgFirstSeenErrorDeg"), avgPreAimHoldMs: avgMetric("avgPreAimHoldMs"), preAimHoldKills: sumMetric("preAimHoldKills"),
        avgSettleMs: avgMetric("avgSettleMs"), avgCorrections: avgMetric("avgCorrections"), avgStraightnessPct: avgMetric("avgStraightnessPct"),
        targetsSeen: sumMetric("targetsSeen"), targetsUnhit: sumMetric("targetsUnhit"),
        recoilHeavyMisses: sumMetric("recoilHeavyMisses"), movingMisses: sumMetric("movingMisses"), blindedMisses: sumMetric("blindedMisses"),
        overshootPct: avgMetric("overshootPct"), undershootPct: avgMetric("undershootPct"), coveragePct: avgMetric("coveragePct"), smoothnessPct: avgMetric("smoothnessPct"),
      };
    });
    const diagnostics = buildCoachingDiagnostics(obs);
    const adsObs = s.trials.filter((t) => t.phase === "ads").map((t) => ({ multiplier: t.multiplier, score: t.score, blindCode: t.blindCode }));
    const scopeObs = s.trials.filter((t) => t.phase === "scope").map((t) => ({ multiplier: t.multiplier, score: t.score, blindCode: t.blindCode }));
    const guidance = guidanceFor(recSens, adsChoice.multiplier, scopeChoice.multiplier, s.dpi);
    if (s.mode === "adsScope") {
      const zoomNote = (kind, choice) => {
        const label = kind === "ADS" ? "ADS" : "Scoped";
        if (choice.blockedByNoise) return `Trial scatter was high (MAD ${choice.noise} pts): the x${choice.bestAlt} alternative's +${choice.margin} pts median edge was not trusted, so the safer 1.00 default was kept — retest when fresh.`;
        if (choice.defaulted) {
          const base = kind === "ADS" ? "1.00 held up best in the ADS check (or was within noise); VALORANT default keeps zoomed aim proportional to zoom." : "1.00 held up best in the scope check (or was within noise); VALORANT default scales the Operator scope with zoom.";
          return base + (choice.noisy ? ` Trial scatter was high (MAD ${choice.noise} pts).` : "");
        }
        return `This ${label} multiplier beat 1.00 in the blind check by ${choice.margin} pts; effective sens = hip x ${choice.multiplier} / zoom.` + (choice.noisy ? ` Trial scatter was high (MAD ${choice.noise} pts) — treat this as Low confidence and retest when fresh.` : "");
      };
      guidance.ads = { ...guidance.ads, ...adsChoice, tested: adsChoice.tested, observations: adsObs, hipSens: recSens, note: zoomNote("ADS", adsChoice) };
      guidance.scoped = { ...guidance.scoped, ...scopeChoice, tested: scopeChoice.tested, observations: scopeObs, hipSens: recSens, note: zoomNote("Scoped", scopeChoice) };
    } else {
      guidance.ads = { ...guidance.ads, ...adsChoice, tested: [] };
      guidance.scoped = { ...guidance.scoped, ...scopeChoice, tested: [] };
    }
    const blindGroups = new Map();
    for (const t of s.trials) {
      const key = [t.phase, t.blindCode, round3(t.sens), Number.isFinite(t.multiplier) ? t.multiplier : ""].join("|");
      const g = blindGroups.get(key) || { phase: t.phase, blindCode: t.blindCode, sens: round3(t.sens), multiplier: Number.isFinite(t.multiplier) ? t.multiplier : null, trials: 0, tasks: [], scoreSum: 0, scoreCount: 0 };
      g.trials++; if (!g.tasks.includes(t.taskId)) g.tasks.push(t.taskId);
      if (Number.isFinite(t.score)) { g.scoreSum += t.score; g.scoreCount++; }
      blindGroups.set(key, g);
    }
    const blindKey = [...blindGroups.values()].map((g) => ({ ...g, meanScore: g.scoreCount ? round3(g.scoreSum / g.scoreCount) : null, scoreSum: undefined, scoreCount: undefined }));
    const driftText = driftFlag ? `, session drift ${driftPoints > 0 ? "+" : ""}${driftPoints} pts (warm-up/fatigue)` : "";
    // Complete per-trial record for coaching/trends and export (blind code kept; no hidden interpretation).
    const trialMetricKeys = ["duration", "hits", "shots", "kills", "accuracyPct", "rawAccuracyPct", "effectiveShots", "spares", "spareAfterKill",
      "avgKillTime", "avgTimeToFirstHitMs", "avgFirstHitToKillMs", "trueAimAccuracyPct", "trueAimShots", "trueAimHits", "trueAimMisses", "recoilHeavyMisses", "movingMisses", "blindedMisses",
      "avgFirstSeenErrorDeg", "preAimHoldKills", "avgPreAimHoldMs", "avgSettleMs", "avgCorrections", "avgPathDeg", "avgStraightnessPct",
      "targetsSeen", "targetsHit", "targetsKilled", "targetsUnhit",
      "overshootPct", "undershootPct", "onTargetPct", "approaches", "pathEfficiencyPct", "consistencyPct", "firstShotHits", "firstShotMeasured",
      "headshots", "humanoidHits", "coveragePct", "headSharePct", "smoothnessPct", "coveredMs", "trackPct", "frames"];
    const compactTrialMetrics = (m) => {
      if (!m || typeof m !== "object") return null;
      const out = {};
      for (const k of trialMetricKeys) if (m[k] !== undefined) out[k] = typeof m[k] === "number" ? round3(m[k]) : m[k];
      return out;
    };
    const trials = s.trials.map((t) => {
      const residual = residualById.get(t.id) || null;
      return {
        id: t.id, phase: t.phase, taskId: t.taskId,
        sens: round3(t.sens), multiplier: Number.isFinite(t.multiplier) ? t.multiplier : null,
        weight: round3(Number.isFinite(Number(t.weight)) ? Number(t.weight) : 1), reliability: round3(Number.isFinite(Number(t.reliabilityWeight)) ? Number(t.reliabilityWeight) : 1),
        noiseFactor: round3(Number.isFinite(Number(t.noiseFactor)) ? Number(t.noiseFactor) : 1),
        zoom: t.zoom === true, zoomKind: t.zoomKind ?? null,
        blindCode: t.blindCode ?? null, candidateRole: t.candidateRole ?? null,
        counted: t.counted === true, valid: t.valid !== false,
        score: Number.isFinite(t.score) ? round3(t.score) : null,
        predicted: residual ? residual.predicted : null,
        residual: residual ? residual.residual : null,
        noisy: residual ? Math.abs(residual.residual) > outlierThreshold : false,
        components: t.components && typeof t.components === "object" ? Object.fromEntries(["accuracy", "speed", "time", "precision", "consistency", "reliability"].filter((k) => t.components[k] !== undefined).map((k) => [k, typeof t.components[k] === "number" ? round3(t.components[k]) : t.components[k]])) : null,
        metrics: compactTrialMetrics(t.metrics),
      };
    });
    const noiseSummary = {
      residualSigma: round3(sigma), r2: round3(fit?.r2 ?? 0), outlierCount,
      outlierThreshold: round3(outlierThreshold), maxAbsResidual: round3(maxAbsResidual),
      profileUncertaintyPct: round3(seUi * 100), rangeLowSens: ciLow, rangeHighSens: ciHigh,
      driftPoints, driftFlag, driftThreshold: round3(driftThreshold), driftFactor: round3(driftFactor),
      downweightedTrials: diagnostics.noise.downweightedTrials,
      scoredTrials: obs.length, totalTrials: s.trials.length, confidence, confidenceLabel,
    };
    return {
      version: VERSION, sessionId: s.id, createdAt: s.createdAt, finishedAt: new Date().toISOString(), goal: s.goal, mode: s.mode,
      dpi: s.dpi, seed: s.seed, startSens: round3(s.startSens), currentAds: s.currentAds, currentScoped: s.currentScoped,
      currentSens: round3(s.currentSens), recSens, choseCurrent, recommendationSource, hipSens: recSens,
      edpi: guidance.edpi, cm360: guidance.cm360, counts360: Math.round(counts360(recSens)),
      confidence, confidenceLabel, uncertainty: { lowSens: ciLow, highSens: ciHigh, seLog: round3(seLog), seUi: round3(seUi), sigma: round3(sigma), r2: round3(fit?.r2 ?? 0), trials: obs.length, curvature: round3(curvature) },
      improvement: { points: round3(improvementPoints), percent: Math.round(improvementPct * 10) / 10, measured, predictedPoints: round3(predictedImprovement), beforeScore: round3(beforeScore), afterScore: round3(afterScore), confirmDelta: round3(confirmDelta) },
      confirmation: plan ? { recSens: plan.recSens, challengerSens: plan.challengerSens, challengerIsCurrent, matchesRecommendation: confirmationMatches, recScore: recMean === null ? null : round3(recMean), challengerScore: chalMean === null ? null : round3(chalMean), delta: round3(confirmDelta), tasks: plan.tasks, taskDeltas: confirmTaskDeltas, consistent: confirmationConsistent } : null,
      coaching: {
        action: choseCurrent ? "keep" : confidenceLabel === "Low" ? "test" : "apply",
        strongConfirmation,
        plannedSens: plannedSens === null ? null : round3(plannedSens),
        note: (choseCurrent
          ? (confidenceLabel === "Low"
            ? `Kept current sensitivity: the peak is uncertain (profile ±${round3(seUi * 100)}%, 90% range ${ciLow}–${ciHigh}; residual σ ${round3(sigma)} pts, ${outlierCount} noisy trial(s)${driftText}) and confirmation did not show a clear, reliable gain.`
            : "Kept current sensitivity because the evidence did not justify changing it.")
          : confidenceLabel === "Low"
            ? `Low confidence: the blind confirmation favored the tested candidate over current, but the peak is uncertain (profile ±${round3(seUi * 100)}%, 90% range ${ciLow}–${ciHigh}; residual σ ${round3(sigma)} pts, R² ${round3(fit?.r2 ?? 0)}, ${outlierCount} noisy trial(s)${driftText}). Consider retesting or using Undo.`
            : "Apply only if the result feels right; Undo is always available." + (driftFlag ? " Session drift was detected — retest when fresh to confirm." : ""))
          + (!confirmationConsistent ? ` Confirmation tasks disagreed (${confirmTaskDeltas.map((d) => `${TASKS[d.taskId]?.short || d.taskId} ${d.delta >= 0 ? "+" : ""}${d.delta.toFixed(1)}`).join(", ")}) — treated as inconclusive.` : ""),
      },
      ads: guidance.ads, scoped: guidance.scoped, guidance,
      curve: buildCurve(fit, obs.map((o) => ({ ...o, goal: s.goal })), s.currentSens, recSens),
      perTask, fit: fit ? { n: fit.n, r2: round3(fit.r2), sigma: round3(fit.sigma), peakLog: round3(fit.optimumLog), curvature: round3(fit.a2), flat: !!fit.flat, amplitude: round3(fit.amplitude), taskBias: Object.fromEntries(Object.entries(fit.taskBias).map(([k, v]) => [k, round3(v)])) } : null,
      noise: noiseSummary,
      diagnostics,
      trialCount: s.trials.length, countedTrials: obs.length, blindKey, trials,
    };
  }

  // ---------- history comparison ----------
  // Compares a finished result with up to five earlier saved sessions of the same goal and mode:
  // repeated agreement (within 3%, the same threshold used to keep current) makes a recommendation
  // more trustworthy; disagreement is framed honestly as a test-and-retest signal.
  function buildHistoryComparison(result, history) {
    if (!result || !Number.isFinite(Number(result.recSens))) return null;
    const list = Array.isArray(history) ? history.filter((h) => h && h.sessionId !== result.sessionId && Number.isFinite(Number(h.recSens))) : [];
    const sameContext = list.filter((h) => h.goal === result.goal && h.mode === result.mode);
    const rows = sameContext
      .slice()
      .sort((a, b) => String(b.finishedAt || b.createdAt || "").localeCompare(String(a.finishedAt || a.createdAt || "")))
      .slice(0, 5)
      .map((h) => {
        const cur = Number(h.currentSens ?? h.startSens ?? h.recSens);
        const agrees = Math.abs(Math.log(clampSens(h.recSens) / clampSens(result.recSens))) < 0.03;
        return {
          sessionId: h.sessionId, finishedAt: h.finishedAt || h.createdAt || null,
          recSens: round3(h.recSens), currentSens: round3(Number.isFinite(cur) ? cur : h.recSens),
          choseCurrent: h.choseCurrent === true, recommendationSource: h.recommendationSource || "fit",
          confidenceLabel: h.confidenceLabel || "Low", confidence: Number(h.confidence) || 0, agrees,
        };
      });
    const sessions = rows.length;
    const agreeCount = rows.filter((r) => r.agrees).length;
    const disagreeCount = sessions - agreeCount;
    const previousKeptCount = rows.filter((r) => r.choseCurrent).length;
    const previousLowCount = rows.filter((r) => r.confidenceLabel === "Low").length;
    const latest = rows[0] || null;
    const consistent = sessions ? agreeCount * 2 >= sessions : null;
    const status = !sessions ? "first" : agreeCount === sessions ? "agrees" : agreeCount === 0 ? "differs" : "mixed";
    const ctx = `${result.goal === "novice" ? "Novice" : "Experienced"} ${result.mode === "adsScope" ? "ADS & scope" : "hipfire"}`;
    let note;
    if (!sessions) note = `First saved ${ctx} session — run Finder again later (same goal & mode) to see whether the recommendation repeats.`;
    else if (status === "agrees") note = `Agrees with ${agreeCount} of ${sessions} previous ${ctx} session${sessions === 1 ? "" : "s"} (same recommended sensitivity within 3%)${previousLowCount === sessions ? " — previous sessions were all Low confidence, so retest when fresh before trusting a small change" : ""}.`;
    else if (status === "differs") note = `Differs from ${disagreeCount === sessions ? "all" : disagreeCount + " of"} ${sessions} previous ${ctx} session${sessions === 1 ? "" : "s"} (latest: ${latest.choseCurrent ? "kept " + latest.currentSens.toFixed(3) : "recommended " + latest.recSens.toFixed(3)}, ${latest.confidenceLabel} confidence). Treat a single-session change as a test and retest before committing.`;
    else note = `Split with history: agrees with ${agreeCount} of ${sessions} previous ${ctx} session${sessions === 1 ? "" : "s"} (latest: ${latest.choseCurrent ? "kept " + latest.currentSens.toFixed(3) : "recommended " + latest.recSens.toFixed(3)}, ${latest.confidenceLabel} confidence). Retest when fresh to break the tie.`;
    return {
      goal: result.goal, mode: result.mode, sessions,
      agreeCount, disagreeCount, agreePct: sessions ? Math.round((agreeCount / sessions) * 1000) / 10 : null,
      consistent, status, previousKeptCount, previousLowCount, latest, rows, note,
    };
  }

  // ---------- sharing / formatting ----------
  function formatShareText(result) {
    if (!result) return "";
    const pad2 = (n) => String(n).padStart(2, "0"); const d = new Date(result.finishedAt || Date.now());
    const lines = [
      "openVaim Sensitivity Finder — " + d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()),
      "VALORANT sensitivity: " + Number(result.recSens).toFixed(3) + (result.choseCurrent ? " (current kept)" : result.recommendationSource === "confirmation" ? " (blind-confirmed candidate)" : "") + "  |  confidence " + result.confidenceLabel + " (" + result.confidence + "%)",
      "eDPI " + result.edpi + "  |  " + Number(result.cm360).toFixed(2) + " cm/360  |  DPI " + result.dpi + "  |  " + result.counts360 + " counts/360°",
      "Uncertainty: " + Number(result.uncertainty.lowSens).toFixed(3) + "–" + Number(result.uncertainty.highSens).toFixed(3) + " sens",
      "Before → after: " + Number(result.improvement.beforeScore).toFixed(1) + " → " + Number(result.improvement.afterScore).toFixed(1) + " pts (" + (result.improvement.points >= 0 ? "+" : "") + Number(result.improvement.points).toFixed(1) + ", " + (result.improvement.percent >= 0 ? "+" : "") + Number(result.improvement.percent).toFixed(1) + "%)" + (result.improvement.measured ? " on the blind confirmation tasks" : " model estimate"),
      "ADS: " + Number(result.ads.multiplier).toFixed(2) + " (" + result.ads.note + ")",
      "Scoped: " + Number(result.scoped.multiplier).toFixed(2) + " (" + result.scoped.note + ")",
      "Session " + result.sessionId + " · " + result.trialCount + " trials · goal " + result.goal + " · " + result.mode,
    ];
    if (result.confidenceLabel === "Low") {
      const n = result.noise || {};
      const parts = [];
      if (Number.isFinite(n.profileUncertaintyPct)) parts.push(`profile ±${Number(n.profileUncertaintyPct).toFixed(1)}%`);
      if (Number.isFinite(n.residualSigma)) parts.push(`residual σ ${Number(n.residualSigma).toFixed(1)} pts`);
      if (Number.isFinite(n.outlierCount)) parts.push(`${n.outlierCount} noisy trial(s)`);
      if (n.driftFlag && Number.isFinite(n.driftPoints)) parts.push(`session drift ${n.driftPoints > 0 ? "+" : ""}${Number(n.driftPoints).toFixed(1)} pts`);
      const detail = parts.length ? ` (${parts.join(", ")})` : "";
      lines.splice(lines.length - 1, 0, result.choseCurrent
        ? `Note: low confidence — the peak is uncertain${detail}; kept current instead of chasing noise.`
        : `Note: low confidence — the blind confirmation favored this tested value over current${detail}; retest or keep current if unsure.`);
    }
    if (result.diagnostics?.noise?.trials > 0) {
      const n = result.diagnostics.noise;
      const bits = [];
      if (Number.isFinite(n.trueAimAccuracyPct)) bits.push(`true-aim accuracy ${Number(n.trueAimAccuracyPct).toFixed(1)}%${Number.isFinite(n.accuracyPct) ? ` vs ${Number(n.accuracyPct).toFixed(1)}% all aimed shots` : ""}`);
      if (Number(n.recoilHeavyMisses) > 0 || Number(n.movingMisses) > 0 || Number(n.blindedMisses) > 0) bits.push(`${n.recoilHeavyMisses || 0} recoil/spread, ${n.movingMisses || 0} moving-target, ${n.blindedMisses || 0} blinded miss(es)`);
      if (n.downweightedTrials > 0) bits.push(`${n.downweightedTrials} noisy trial(s) down-weighted`);
      if (bits.length) lines.splice(lines.length - 1, 0, "Shot noise: " + bits.join(" · ") + (n.affected ? " (shown separately from sensitivity error)" : ""));
    }
    if (Array.isArray(result.confirmation?.taskDeltas) && result.confirmation.taskDeltas.length >= 2) {
      const td = result.confirmation.taskDeltas.map((t) => `${TASKS[t.taskId]?.short || t.taskId} ${t.delta >= 0 ? "+" : ""}${Number(t.delta).toFixed(1)}`).join(" · ");
      lines.splice(lines.length - 1, 0, "Blind tasks: " + td + (result.confirmation.consistent === false ? " (split across tasks — inconclusive)" : " (tasks agree)"));
    }
    const comp = result.diagnostics?.components?.click;
    if (comp && comp.trials > 0 && comp.weakest) {
      const f0 = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(0) : "–");
      lines.splice(lines.length - 1, 0, `Score mix (click): accuracy ${f0(comp.accuracy)} · speed ${f0(comp.speed)} · kill time ${f0(comp.time)} · precision ${f0(comp.precision)} · consistency ${f0(comp.consistency)} (weakest: ${comp.weakest})`);
    }
    if (result.historyComparison && result.historyComparison.sessions > 0) {
      lines.splice(lines.length - 1, 0, "Trend: " + result.historyComparison.note);
    }
    return lines.join("\n");
  }

  return {
    VERSION, YAW_PER_COUNT, SENS_MIN, SENS_MAX, DPI_MIN, DPI_MAX, DPI_DEFAULT, TICK_SECONDS, BOUNDS, SCENARIOS, TASKS, HIP_TASKS, GOALS, MODES,
    clamp, clampSens, round3, counts360, cm360, edpi, effectiveSens, yawDegForCounts, validateDpi, validateSens, guidanceFor,
    scoreTrial, trialReliability, trialNoiseFactor, fitPerformanceModel, coarseBracket, coarseSensList, refineSensList, logsAround, learningPenalty, multiplierChoice,
    FinderEngine, createEngine: (opts) => new FinderEngine(opts), buildRecommendation, buildCoachingDiagnostics, buildHistoryComparison, formatShareText,
  };
});
