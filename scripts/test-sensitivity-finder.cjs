// Deterministic unit + synthetic-player tests for the Sensitivity Finder core.
// Pure Node (no Electron/compositor); run via `npm test` (scripts/test-sensitivity-finder.cjs).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const core = require(path.join(__dirname, "..", "app", "sensitivity-finder-core.js"));

// ---------- synthetic player model (deterministic, seeded) ----------
function rngFrom(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r) { let u = 0, v = 0; while (u === 0) u = r(); while (v === 0) v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
const SHAPE = {
  tracking: { w: 0.95, bias: 4, asym: 1.05 }, flick: { w: 0.80, bias: 1, asym: 1.20 },
  micro: { w: 0.70, bias: -3, asym: 1.30 }, switching: { w: 0.78, bias: 3, asym: 1.20 },
};
function scoreFor(player, trial, seq, r) {
  const noise = player.noise ?? 2;
  if (trial.phase === "ads" || trial.phase === "scope") {
    const pref = trial.phase === "ads" ? (player.prefAds ?? 1) : (player.prefScope ?? 1);
    const slope = player.zoomSlope ?? 30;
    const v = 70 - slope * Math.abs(Math.log(trial.multiplier / pref)) + gauss(r) * noise;
    return Math.max(0, Math.min(100, v));
  }
  const sh = SHAPE[trial.taskId];
  const d = Math.log(trial.sens) - Math.log(player.opt);
  const w = sh.w * (player.widthScale ?? 1);
  const asym = d > 0 ? sh.asym : 0.85;
  const floor = player.floor ?? 6, peak = player.base ?? 66;
  let v = floor + (peak - floor) * Math.exp(-0.5 * (d * d / (w * w)) * asym) + sh.bias * (player.taskSpread ?? 1);
  v += (player.learn ?? 0) * (1 - Math.exp(-seq / (player.learnTau ?? 6)));
  v += gauss(r) * noise;
  if (r() < (player.outlier ?? 0.04)) v -= 10 + r() * 10;
  return Math.max(0, Math.min(100, v));
}
function simulate(player, { seed, goal = "experienced", mode = "hipfire", dpi = 800, current = 0.5, id, keepEngine = false } = {}) {
  const r = rngFrom(seed);
  const engine = new core.FinderEngine({ currentSens: current, dpi, goal, mode, seed, currentAds: 1, currentScoped: 1, id });
  const rows = [];
  let trial, seq = 0;
  while ((trial = engine.nextTrial())) {
    const score = scoreFor(player, trial, seq++, r);
    const saved = engine.submitTrial({ score }, { synthetic: true });
    rows.push(saved);
    if (seq > 80) throw new Error("Finder engine did not finish within 80 trials");
  }
  const rec = engine.recommendation();
  return keepEngine ? { rec, engine, rows } : rec;
}

test("VALORANT math: 0.07 deg/count yaw, eDPI, cm/360, ADS/scope zoom scaling and validation", () => {
  assert.equal(core.YAW_PER_COUNT, 0.07);
  assert.ok(Math.abs(core.yawDegForCounts(100, 0.5) - 3.5) < 1e-12);
  assert.ok(Math.abs(core.counts360(0.5) - 360 / 0.035) < 1e-9);
  assert.ok(Math.abs(core.cm360(0.5, 800) - 32.65714285714286) < 1e-9);
  assert.equal(core.edpi(0.5, 800), 400);
  assert.ok(Math.abs(core.effectiveSens(0.5, 1, 1.25) - 0.4) < 1e-12);
  assert.ok(Math.abs(core.effectiveSens(0.5, 0.8, 1.5) - 0.5 * 0.8 / 1.5) < 1e-12);
  assert.ok(Math.abs(core.effectiveSens(0.5, 1, 2.5) - 0.2) < 1e-12);
  const g = core.guidanceFor(0.5, 1.0, 1.0, 800);
  assert.equal(g.edpi, 400);
  assert.ok(Math.abs(g.ads.effective.vandalPhantom - 0.4) < 1e-3);
  assert.ok(Math.abs(g.ads.effective.guardian - 0.333) < 1e-3);
  assert.ok(Math.abs(g.scoped.effective.operatorFirst - 0.2) < 1e-3);
  assert.ok(Math.abs(g.scoped.effective.operatorSecond - 0.1) < 1e-3);
  assert.ok(Math.abs(g.scoped.effective.marshalOutlaw - 0.143) < 1e-3);
  // 10..100+ cm/360 across common DPIs maps inside the 0.05..2.0 VALORANT range (at 400 DPI the
  // VALORANT floor is ~16.3 cm/360, at 800 DPI ~8.2 cm/360, so 10 cm/360 starts at 800 DPI).
  const coverage = { 400: [17, 30, 60, 100], 800: [10, 25, 45, 80], 1600: [10, 30, 60, 100], 3200: [10, 30, 60, 80] };
  for (const dpi of [400, 800, 1600, 3200]) {
    const sensFor = (cm) => 360 * 2.54 / (0.07 * cm * dpi);
    for (const cm of coverage[dpi]) assert.ok(core.validateSens(sensFor(cm)), `${dpi} DPI ${cm} cm/360`);
    assert.ok(core.cm360(core.round3(sensFor(100 > 80 && dpi === 3200 ? 80 : 100 > 80 && dpi === 400 ? 100 : coverage[dpi].at(-1))), dpi) > 79);
  }
  assert.equal(core.validateDpi(99), false); assert.equal(core.validateDpi(100), true);
  assert.equal(core.validateDpi(32000), true); assert.equal(core.validateDpi(32001), false); assert.equal(core.validateDpi("x"), false);
  assert.equal(core.validateSens(0.049), false); assert.equal(core.validateSens(0.05), true);
  assert.equal(core.validateSens(2), true); assert.equal(core.validateSens(2.01), false); assert.equal(core.validateSens(NaN), false);
  assert.throws(() => new core.FinderEngine({ currentSens: 0, dpi: 800 }));
  assert.throws(() => new core.FinderEngine({ currentSens: 0.5, dpi: 99 }));
});

test("scoreTrial turns real engine round data into 0..100 with per-task metrics", () => {
  // Tracking round result shape (frames/covered/coveredHead/path/jerk).
  const track = core.scoreTrial("tracking", { result: { duration: 7, frames: 800, covered: 600, coveredHead: 300, path: 100, jerk: 10, trackMs: 5000, hits: 0, shots: 0 }, outcome: {}, layout: null, livesArg: null }, "experienced");
  assert.equal(track.valid, true); assert.equal(track.kind, "tracking");
  const expectedTrack = 100 * (0.58 * 0.75 + 0.30 * (100 / 110) + 0.12 * 0.5);
  assert.ok(Math.abs(track.score - expectedTrack) < 0.05, `${track.score} vs ${expectedTrack}`);
  assert.equal(track.metrics.coveragePct, 75);
  assert.ok(Math.abs(track.components.precision - (100 / 110) * 100) < 0.1);
  // Click round with the bridge's args array [result, outcome, layout, undefined, { lives }].
  const lives = { lives: [
    { killTick: 90, killFromTick: 26, firstHit: true, approach: { amplitudeDeg: 20, radiusDeg: 2, stop: "on", straightness: 0.9 } },
    { killTick: 250, killFromTick: 186, firstHit: true, approach: { amplitudeDeg: 24, radiusDeg: 2, stop: "over", straightness: 0.8 } },
    { killTick: 410, killFromTick: 346, firstHit: false, approach: { amplitudeDeg: 18, radiusDeg: 2, stop: "under", straightness: 0.7 } },
  ] };
  const args = [{ duration: 6, shots: 8, hits: 7, headshots: 2, humanoidHits: 7 }, { kills: [0, 1, 2, 3, 4, 5], targetsKilled: 6 }, null, undefined, lives];
  const flick = core.scoreTrial("flick", args, "experienced");
  assert.equal(flick.valid, true); assert.equal(flick.kind, "click");
  assert.ok(flick.score > 0 && flick.score <= 100);
  assert.equal(flick.metrics.kills, 6); assert.equal(flick.metrics.accuracyPct, 87.5);
  assert.ok(Math.abs(flick.metrics.avgKillTime - 64 / 128) < 1e-3);
  assert.ok(Math.abs(flick.metrics.overshootPct - 33.333) < 0.01);
  assert.ok(Math.abs(flick.metrics.undershootPct - 33.333) < 0.01);
  assert.equal(flick.metrics.approaches, 3);
  assert.ok(Math.abs(flick.metrics.pathEfficiencyPct - 80) < 1e-6);
  // Object-shaped input is accepted too, invalid/empty rounds are flagged and unknown tasks throw.
  const viaObject = core.scoreTrial("flick", { result: args[0], outcome: args[1], livesArg: lives }, "novice");
  assert.equal(viaObject.valid, true); assert.ok(viaObject.score > 0);
  const empty = core.scoreTrial("micro", { result: { duration: 6, shots: 0, hits: 0 }, outcome: { kills: [] }, livesArg: null }, "experienced");
  assert.equal(empty.valid, false); assert.equal(empty.score, 0);
  assert.throws(() => core.scoreTrial("nope", args, "experienced"));
  // Novice weights reward accuracy/precision more than experienced weights.
  const weakAcc = { duration: 6, shots: 10, hits: 3, headshots: 0, humanoidHits: 3 };
  const novice = core.scoreTrial("flick", { result: weakAcc, outcome: { kills: [] }, livesArg: null }, "novice");
  const expert = core.scoreTrial("flick", { result: weakAcc, outcome: { kills: [] }, livesArg: null }, "experienced");
  assert.ok(novice.components.accuracy === expert.components.accuracy);
  assert.ok(Math.abs(novice.score - expert.score) < 10);
});

test("fitPerformanceModel recovers an asymmetric task-biased peak and resists outliers", () => {
  const opt = 0.42, wL = 0.85, wR = 0.62;
  const obs = [];
  const xs = [0.06, 0.1, 0.16, 0.24, 0.32, 0.4, 0.46, 0.55, 0.68, 0.9, 1.2, 1.6];
  const bias = { tracking: 5, flick: 1, micro: -4, switching: 3 };
  let seq = 0;
  for (let i = 0; i < xs.length; i++) {
    for (const taskId of core.HIP_TASKS) {
      const x = Math.log(xs[i]), d = x - Math.log(opt);
      const w = d < 0 ? wL : wR;
      let y = 8 + 60 * Math.exp(-0.5 * ((d / w) ** 2)) + bias[taskId] + Math.sin(i * 1.7 + taskId.length) * 0.6;
      if (i === 5 && taskId === "micro") y -= 18; // outlier
      if (i === 6 && taskId === "switching") y -= 15;
      obs.push({ taskId, sens: xs[i], score: Math.max(0, Math.min(100, y)), seq: seq++, phase: "coarse", weight: 1 });
    }
  }
  const fit = core.fitPerformanceModel(obs, "experienced");
  assert.equal(fit.flat, false);
  assert.ok(Math.abs(fit.optimumSens / opt - 1) < 0.04, `peak ${fit.optimumSens} vs ${opt}`);
  assert.ok(fit.r2 > 0.9);
  assert.ok(fit.taskBias.tracking > fit.taskBias.flick && fit.taskBias.flick > fit.taskBias.micro, JSON.stringify(fit.taskBias));
  assert.ok(Math.abs(fit.taskBias.tracking - 5) < 1.5 && Math.abs(fit.taskBias.micro + 4) < 1.5);
  assert.ok(fit.seLog > 0 && fit.seLog < 0.2);
  assert.ok(fit.predictAllTasks(Math.log(opt)) > fit.predictAllTasks(Math.log(opt * 2.5)));
  const curve = [0.2, 0.42, 0.8, fit.predict(0, "flick")];
  assert.ok(curve.every(Number.isFinite));
  // Constant scores => no peak detected, still safe output.
  const flatObs = xs.flatMap((sens, i) => core.HIP_TASKS.map((taskId, j) => ({ taskId, sens, score: 55 + ((i + j) % 3) * 0.2, seq: i * 4 + j, weight: 1 })));
  const flat = core.fitPerformanceModel(flatObs, "experienced");
  assert.equal(flat.flat, true); assert.equal(flat.convex, true);
  assert.ok(Number.isFinite(flat.optimumLog) && flat.predictAllTasks(Math.log(0.5)) > 0);
  assert.equal(core.fitPerformanceModel(flatObs.slice(0, 2), "experienced"), null);
});

test("blind plan: deterministic per seed, balanced, shuffled, unique ids, 25 hipfire / 43 ads+scope trials", () => {
  const a = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 12345 });
  const b = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 12345 });
  const c = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 999 });
  assert.equal(a.state.seed, b.state.seed); assert.equal(a.state.rng, b.state.rng); assert.deepEqual(a.state.queue, b.state.queue);
  assert.notDeepEqual(a.state.queue, c.state.queue);
  const first = a.nextTrial();
  assert.equal(first.phase, "warmup"); assert.equal(first.sens, 0.5); assert.equal(first.blindCode, "W"); assert.equal(first.counted, false);
  assert.equal(a.progress().total, 25);
  const coarseTasks = core.GOALS.experienced.confirmTasks;
  for (let seed = 1; seed <= 6; seed++) {
    const eng = new core.FinderEngine({ currentSens: 0.7, dpi: 800, goal: seed % 2 ? "experienced" : "novice", mode: "hipfire", seed });
    eng.submitTrial({ score: 50 }, { synthetic: true }); // warm-up
    const coarse = eng.state.queue.filter((t) => t.phase === "coarse");
    assert.equal(coarse.length, 8);
    const cands = [...new Set(coarse.map((t) => t.candidateKey))];
    assert.equal(cands.length, 4);
    const sens = [...new Set(coarse.map((t) => t.sens))].sort((x, y) => x - y);
    assert.equal(sens.length, 4);
    assert.ok(sens[0] >= core.SENS_MIN && sens[3] <= core.SENS_MAX);
    assert.ok(sens[0] <= 0.08 && sens[3] >= 1.2, "coarse scan spans the VALORANT range: " + sens.join(","));
    const codes = new Set(coarse.map((t) => t.blindCode));
    assert.equal(codes.size, 4);
    const tasks = core.GOALS[seed % 2 ? "experienced" : "novice"].confirmTasks;
    for (const key of cands) {
      const rows = coarse.filter((t) => t.candidateKey === key);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows.map((t) => t.taskId).sort(), [...tasks].sort());
      assert.equal(new Set(rows.map((t) => t.blindCode)).size, 1);
    }
  }
  // Full run: every trial id unique, blind codes different per sens within each phase, counts as documented.
  const runA = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "novice", mode: "adsScope", seed: 77 });
  let t, n = 0;
  const seenIds = new Set(); const phases = {};
  while ((t = runA.nextTrial())) {
    assert.ok(!seenIds.has(t.id), "duplicate trial id " + t.id); seenIds.add(t.id);
    phases[t.phase] = (phases[t.phase] || 0) + 1;
    runA.submitTrial({ score: 50 + ((n * 7) % 23) }, { synthetic: true }); n++;
    assert.ok(n <= 45);
  }
  assert.equal(n, 43); assert.deepEqual(phases, { warmup: 1, coarse: 8, refine: 6, fine: 6, confirm: 4, ads: 9, scope: 9 });
  assert.equal(runA.isFinished(), true);
  assert.equal(runA.recommendation().trialCount, 43);
  assert.equal(runA.progress().percent, 100);
  // A fresh ads+scope engine reports the larger budget from the start.
  assert.equal(new core.FinderEngine({ currentSens: 0.5, dpi: 800, mode: "adsScope", seed: 1 }).progress().total, 43);
});

test("synthetic recovery: clean/low noise across 0.05..2.0, DPIs, goals and current sensitivities", () => {
  const opts = [0.07, 0.12, 0.2, 0.35, 0.55, 0.85, 1.3, 1.8];
  const currents = [0.2, 0.55, 1.4];
  const dpis = [400, 800, 1600, 3200];
  const errors = [];
  let idx = 0;
  for (const opt of opts) for (const current of currents) {
    const dpi = dpis[idx % dpis.length]; const goal = idx % 2 ? "experienced" : "novice";
    const seed = 1000 + idx * 37 + Math.round(opt * 1000) + Math.round(current * 100);
    const rec = simulate({ opt, noise: 1.0, outlier: 0, base: 66 }, { seed, goal, dpi, current });
    const err = Math.abs(rec.recSens / opt - 1);
    errors.push(err); idx++;
    assert.ok(err <= 0.12, `${opt} from ${current} (${goal}, ${dpi} DPI): rec ${rec.recSens} err ${(err * 100).toFixed(1)}%`);
    assert.equal(rec.dpi, dpi);
    assert.ok(Math.abs(rec.edpi - rec.recSens * dpi) < 0.11);
    assert.ok(Math.abs(rec.cm360 - core.cm360(rec.recSens, dpi)) < 0.011);
    assert.ok(rec.confidence >= 5 && rec.confidence <= 97);
    assert.equal(rec.confidenceLabel, rec.confidence >= 82 ? "High" : rec.confidence >= 55 ? "Medium" : "Low");
    if (err > 0.12) assert.notEqual(rec.confidenceLabel, "High");
    // uncertainty range brackets the recommendation
    assert.ok(rec.uncertainty.lowSens <= rec.recSens + 1e-6 && rec.uncertainty.highSens >= rec.recSens - 1e-6);
  }
  errors.sort((a, b) => a - b);
  assert.ok(errors[Math.floor(errors.length / 2)] <= 0.06, "median clean error too high: " + errors[Math.floor(errors.length / 2)]);
  assert.ok(errors[errors.length - 1] <= 0.12);
});

test("synthetic recovery: medium noise with outliers, task bias and learning", () => {
  const cases = [
    { opt: 0.1, current: 0.5 }, { opt: 0.22, current: 1.6 }, { opt: 0.4, current: 0.15 },
    { opt: 0.65, current: 0.3 }, { opt: 1.0, current: 0.5 }, { opt: 1.5, current: 0.5 },
    { opt: 0.15, current: 0.8 }, { opt: 0.3, current: 0.3 }, { opt: 0.8, current: 1.6 },
    { opt: 1.25, current: 0.8 }, { opt: 0.5, current: 0.9 }, { opt: 1.7, current: 0.6 },
  ];
  const errors = [];
  cases.forEach(({ opt, current }, i) => {
    const goal = i % 2 ? "novice" : "experienced";
    const learn = i % 3 === 0 ? 1.2 : 0; // some sessions include real learning drift
    const rec = simulate({ opt, noise: 2.0, outlier: 0.05, learn, learnTau: 5, base: 66 }, { seed: 500 + i * 53 + Math.round(opt * 100), goal, current, dpi: [800, 1600, 400, 3200][i % 4] });
    const err = Math.abs(rec.recSens / opt - 1);
    errors.push(err);
    assert.ok(err <= 0.22, `${opt} from ${current} (${goal}): rec ${rec.recSens} err ${(err * 100).toFixed(1)}%`);
    if (err > 0.15) assert.notEqual(rec.confidenceLabel, "High", `High confidence on ${(err * 100).toFixed(1)}% error (${opt} -> ${rec.recSens})`);
  });
  errors.sort((a, b) => a - b);
  assert.ok(errors[Math.floor(errors.length / 2)] <= 0.08, "median medium-noise error: " + errors.map((e) => (e * 100).toFixed(1)));
  assert.ok(errors.filter((e) => e <= 0.15).length >= 9, "too many >15% errors: " + errors.map((e) => (e * 100).toFixed(1)));
});

test("noise/outlier stress: calibrated confidence never says High on a large error", () => {
  const errors = [];
  let highBad = 0;
  for (let i = 0; i < 8; i++) {
    const opt = [0.12, 0.25, 0.45, 0.7, 1.05, 1.4, 0.3, 0.9][i];
    const current = [0.5, 0.9, 0.2, 1.7, 0.6, 0.3, 1.5, 0.4][i];
    const rec = simulate({ opt, noise: 4.5, outlier: 0.06, base: 66 }, { seed: 9000 + i * 71, goal: i % 2 ? "experienced" : "novice", current });
    const err = Math.abs(rec.recSens / opt - 1);
    if (rec.choseCurrent) {
      // With almost no usable signal the conservative behaviour is to keep the current
      // sensitivity, with low/medium confidence rather than a confident random change.
      assert.equal(rec.recSens, current);
      assert.notEqual(rec.confidenceLabel, "High");
      assert.equal(rec.improvement.points, 0);
    } else {
      errors.push(err);
      if (err > 0.18 && rec.confidenceLabel === "High") highBad++;
      assert.ok(err <= 0.32, `noisy ${opt} from ${current}: rec ${rec.recSens} err ${(err * 100).toFixed(1)}%`);
    }
    assert.ok(Number.isFinite(rec.uncertainty.seLog) && rec.uncertainty.seLog > 0);
  }
  errors.sort((a, b) => a - b);
  assert.equal(highBad, 0, "High confidence on large error");
  assert.ok(errors.length >= 4, "too many noisy runs fell back to current: " + errors.length);
  assert.ok(errors[Math.floor(errors.length / 2)] <= 0.14, "median noisy error: " + errors.map((e) => (e * 100).toFixed(1)));
  // Very low signal-to-noise should not be labelled High.
  const flat = simulate({ opt: 0.5, noise: 12, outlier: 0.1, base: 40 }, { seed: 4242, current: 0.5 });
  assert.notEqual(flat.confidenceLabel, "High");
});

test("uncertainty widens with residual noise and confidence does not overstate noisy fits", () => {
  const noisy = simulate({ opt: 0.7, noise: 5.0, outlier: 0.10, base: 66 }, { seed: 9001, current: 0.25, goal: "experienced" });
  // Regression guard from the real-engine noisy recovery session: a sharp local profile next to a
  // large residual sigma must still widen the displayed range and lower confidence.
  assert.ok(noisy.uncertainty.seUi >= 0.01 * noisy.uncertainty.sigma - 1e-6);
  assert.ok(noisy.uncertainty.lowSens <= 0.7 && 0.7 <= noisy.uncertainty.highSens);
  assert.ok(noisy.uncertainty.lowSens <= noisy.recSens && noisy.recSens <= noisy.uncertainty.highSens);
  assert.ok(Math.log(noisy.uncertainty.highSens / noisy.uncertainty.lowSens) >= 3.8 * noisy.uncertainty.seUi);
  assert.notEqual(noisy.confidenceLabel, "High");
});

test("blank or malformed trial payloads are rejected without consuming the queue or entering the fit", () => {
  const eng = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 4242 });
  const first = eng.nextTrial();
  assert.equal(first.id, "t1");
  const blank = eng.submitTrial({ result: { duration: 6, shots: 0, hits: 0 }, outcome: { kills: [] }, livesArg: null });
  assert.equal(blank.invalid, true);
  assert.equal(blank.valid, false);
  assert.equal(blank.score, null);
  assert.equal(blank.id, "t1");
  assert.equal(eng.state.trials.length, 0);
  assert.equal(eng.pendingTrial().id, "t1");
  assert.equal(eng.nextTrial().id, "t1");
  assert.equal(eng.progress().completed, 0);
  // Malformed payload (no args at all) is treated the same way.
  const malformed = eng.submitTrial(null);
  assert.equal(malformed.invalid, true);
  assert.equal(eng.state.trials.length, 0);
  assert.equal(eng.state.queue[0].id, "t1");
  // A valid real round is consumed normally and moves to trial 2.
  const good = eng.submitTrial({ result: { duration: 6, shots: 3, hits: 3, headshots: 1, humanoidHits: 3 }, outcome: { kills: [0, 1, 2] }, livesArg: null });
  assert.equal(good.valid, true);
  assert.equal(good.invalid, undefined);
  assert.equal(eng.state.trials.length, 1);
  assert.ok(Number.isFinite(good.score));
  assert.notEqual(eng.pendingTrial().id, "t1");
  // Legacy saved states carrying an invalid counted row never enter the model fit.
  const s = eng.toJSON();
  s.trials = [
    { id: "v1", phase: "coarse", taskId: "flick", sens: 0.3, score: 50, valid: true, counted: true, seq: 0, metrics: {}, components: {}, weight: 1 },
    { id: "v2", phase: "coarse", taskId: "flick", sens: 0.4, score: 55, valid: true, counted: true, seq: 1, metrics: {}, components: {}, weight: 1 },
    { id: "v3", phase: "coarse", taskId: "micro", sens: 0.5, score: 58, valid: true, counted: true, seq: 2, metrics: {}, components: {}, weight: 1 },
    { id: "v4", phase: "coarse", taskId: "micro", sens: 0.6, score: 52, valid: true, counted: true, seq: 3, metrics: {}, components: {}, weight: 1 },
    { id: "legacy-invalid", phase: "coarse", taskId: "switching", sens: 0.5, score: 0, valid: false, counted: true, seq: 99, metrics: {}, components: {}, weight: 1 },
  ];
  const rec = core.buildRecommendation(s);
  assert.equal(rec.trialCount, 5);
  assert.equal(rec.countedTrials, 4);
  assert.equal(rec.fit.n, 4);
  assert.ok(Number.isFinite(rec.recSens));
});

test("flat plateau and exact tie keep the current sensitivity", () => {
  const flatObs = [];
  let seq = 0;
  for (const sens of [0.08, 0.2, 0.5, 1.1, 1.8]) for (const taskId of core.HIP_TASKS) {
    flatObs.push({ taskId, sens, score: 52 + ((seq * 13) % 5) * 0.3, seq: seq++, phase: "coarse", weight: 1 });
  }
  const fit = core.fitPerformanceModel(flatObs, "novice");
  assert.equal(fit.flat, true);
  assert.ok(Math.abs(fit.predictAllTasks(Math.log(0.1)) - fit.predictAllTasks(Math.log(1.5))) < 1e-6);
  const tie = simulate({ opt: 0.5, noise: 0.7, outlier: 0, base: 66 }, { seed: 31337, current: 0.5, goal: "experienced" });
  assert.ok(Math.abs(tie.recSens - 0.5) < 0.015, "tie recommendation " + tie.recSens);
  assert.equal(tie.choseCurrent, true);
  assert.equal(tie.recSens, 0.5);
  assert.equal(tie.improvement.points, 0);
  assert.equal(tie.improvement.percent, 0);
  // A clearly better sensitivity far from current is not collapsed to current.
  const better = simulate({ opt: 0.3, noise: 1.0, outlier: 0, base: 66 }, { seed: 31338, current: 1.2, goal: "experienced" });
  assert.equal(better.choseCurrent, false);
  assert.ok(Math.abs(better.recSens / 0.3 - 1) < 0.12);
  assert.ok(better.improvement.points > 10);
  // A player with no sensitivity dependence (flat response) keeps the current sensitivity: with no
  // reliable peak and no positive confirmation edge, recommending a random change would be wrong.
  const rFlat = rngFrom(555); const eng = new core.FinderEngine({ currentSens: 0.4, dpi: 800, goal: "experienced", mode: "hipfire", seed: 556 });
  let tf;
  while ((tf = eng.nextTrial())) eng.submitTrial({ score: 60 + (tf.taskId === "micro" ? -2 : tf.taskId === "switching" ? 2 : 0) + gauss(rFlat) * 0.35 }, { synthetic: true });
  const flatRec = eng.recommendation();
  assert.equal(flatRec.fit.flat, true);
  assert.equal(flatRec.recSens, 0.4);
  assert.equal(flatRec.choseCurrent, true);
  assert.equal(flatRec.improvement.points, 0);
});

test("ADS & scope: 43-trial flow, blind multipliers, 0.8/1.0/1.2 ADS and 0.8/1.0/1.2 scope choices", () => {
  const scenarios = [
    { prefAds: 0.8, prefScope: 0.8 }, { prefAds: 1.0, prefScope: 1.0 },
    { prefAds: 1.2, prefScope: 0.8 }, { prefAds: 0.8, prefScope: 1.2 },
    { prefAds: 0.8, prefScope: 1.2 }, { prefAds: 1.2, prefScope: 1.0 },
  ];
  scenarios.forEach((sc, i) => {
    const opt = i % 2 ? 0.35 : 0.55;
    const rec = simulate({ opt, noise: 0.7, outlier: 0, zoomSlope: 32, prefAds: sc.prefAds, prefScope: sc.prefScope }, {
      seed: 800 + i * 29, goal: i % 2 ? "novice" : "experienced", mode: "adsScope", current: 0.5, dpi: 800,
    });
    assert.equal(rec.trialCount, 43);
    assert.equal(rec.mode, "adsScope");
    assert.equal(rec.ads.multiplier, sc.prefAds, `case ${i} ADS: ${JSON.stringify(rec.ads)}`);
    assert.equal(rec.scoped.multiplier, sc.prefScope, `case ${i} scope: ${JSON.stringify(rec.scoped)}`);
    assert.deepEqual(rec.ads.tested.map((t) => t.multiplier).sort((a, b) => a - b), [0.8, 1, 1.2]);
    assert.deepEqual(rec.scoped.tested.map((t) => t.multiplier).sort((a, b) => a - b), [0.8, 1, 1.2]);
    assert.ok(Math.abs(rec.recSens / opt - 1) < 0.12, `hipfire sens ${rec.recSens} vs ${opt}`);
    // Guidance reflects the chosen multipliers and VALORANT zoom formula.
    const expectedAds = core.round3(core.effectiveSens(rec.recSens, rec.ads.multiplier, 1.5));
    assert.ok(Math.abs(rec.ads.effective.guardian - expectedAds) < 1e-3);
    assert.ok(Math.abs(rec.scoped.effective.operatorFirst - core.round3(core.effectiveSens(rec.recSens, rec.scoped.multiplier, 2.5))) < 1e-3);
    assert.ok(rec.ads.note.length > 10 && rec.scoped.note.length > 10);
    assert.ok(Number.isFinite(rec.ads.noise) && typeof rec.ads.noisy === "boolean" && Number.isFinite(rec.ads.minMargin));
    assert.ok(Number.isFinite(rec.scoped.noise) && typeof rec.scoped.noisy === "boolean" && Number.isFinite(rec.scoped.minMargin));
    assert.ok(rec.ads.tested.every((t) => Number.isFinite(t.mad) && Number.isFinite(t.range)));
  });
  // Near-ties keep the VALORANT default multiplier 1.0 (explicit tie handling).
  const tie = core.multiplierChoice([
    { phase: "ads", multiplier: 1.0, score: 62, blindCode: "A" },
    { phase: "ads", multiplier: 0.8, score: 64.5, blindCode: "B" },
    { phase: "ads", multiplier: 1.2, score: 60, blindCode: "C" },
  ], "ads", 1.0);
  assert.equal(tie.multiplier, 1.0); assert.equal(tie.defaulted, true); assert.equal(tie.baseScore, 62); assert.equal(tie.bestAlt, 0.8);
  const clear = core.multiplierChoice([
    { phase: "ads", multiplier: 1.0, score: 60, blindCode: "A" },
    { phase: "ads", multiplier: 0.8, score: 68, blindCode: "B" },
    { phase: "ads", multiplier: 1.2, score: 55, blindCode: "C" },
  ], "ads", 1.0);
  assert.equal(clear.multiplier, 0.8); assert.equal(clear.defaulted, false); assert.equal(clear.margin, 8);
  // Repeated blind trials per multiplier are averaged before comparing.
  const averaged = core.multiplierChoice([
    { phase: "scope", multiplier: 1.0, score: 70, blindCode: "A" }, { phase: "scope", multiplier: 1.0, score: 60, blindCode: "A" },
    { phase: "scope", multiplier: 0.8, score: 72, blindCode: "B" }, { phase: "scope", multiplier: 0.8, score: 76, blindCode: "B" },
    { phase: "scope", multiplier: 1.2, score: 55, blindCode: "C" }, { phase: "scope", multiplier: 1.2, score: 57, blindCode: "C" },
  ], "scope", 1.0);
  assert.equal(averaged.multiplier, 0.8); assert.equal(averaged.margin, 9); assert.deepEqual(averaged.tested.map((t) => [t.multiplier, t.score, t.trials]), [[0.8, 74, 2], [1, 65, 2], [1.2, 56, 2]]);
  // A single low outlier among three tries is ignored by the median.
  const robust = core.multiplierChoice([
    { phase: "scope", multiplier: 0.8, score: 80, blindCode: "A" }, { phase: "scope", multiplier: 0.8, score: 82, blindCode: "A" }, { phase: "scope", multiplier: 0.8, score: 35, blindCode: "A" },
    { phase: "scope", multiplier: 1.0, score: 69, blindCode: "B" }, { phase: "scope", multiplier: 1.0, score: 71, blindCode: "B" }, { phase: "scope", multiplier: 1.0, score: 73, blindCode: "B" },
    { phase: "scope", multiplier: 1.2, score: 58, blindCode: "C" }, { phase: "scope", multiplier: 1.2, score: 60, blindCode: "C" }, { phase: "scope", multiplier: 1.2, score: 59, blindCode: "C" },
  ], "scope", 1.0);
  assert.equal(robust.multiplier, 0.8); assert.equal(robust.tested.find((t) => t.multiplier === 0.8).score, 80); assert.equal(robust.margin, 9);
  // Hipfire-only mode reports current ADS/scoped values but does not test multipliers.
  const hip = simulate({ opt: 0.4, noise: 1.0, outlier: 0 }, { seed: 4321, current: 0.5, mode: "hipfire" });
  assert.equal(hip.trialCount, 25);
  assert.equal(hip.ads.tested.length, 0); assert.equal(hip.ads.multiplier, 1);
  assert.equal(hip.scoped.multiplier, 1);
});

test("FinderEngine resumes exactly from serialized state and builds a complete shareable result", () => {
  const player = { opt: 0.38, noise: 1.1, outlier: 0.03, base: 66 };
  const seed = 2468, goal = "experienced", current = 0.9;
  const full = simulate(player, { seed, goal, current, keepEngine: true });
  // Replay and pause after 11 trials, serialize, resume, finish with the same deterministic player.
  const r1 = rngFrom(seed); const e1 = new core.FinderEngine({ currentSens: current, dpi: 1600, goal, mode: "hipfire", seed, currentAds: 1, currentScoped: 1 });
  let seq = 0, t;
  while (seq < 11 && (t = e1.nextTrial())) { e1.submitTrial({ score: scoreFor(player, t, seq++, r1) }, { synthetic: true }); }
  const saved = JSON.stringify(e1.toJSON());
  const e2 = core.FinderEngine.fromJSON(JSON.parse(saved));
  assert.deepEqual(e1.nextTrial(), e2.nextTrial());
  assert.deepEqual(e1.progress(), e2.progress());
  while ((t = e2.nextTrial())) e2.submitTrial({ score: scoreFor(player, t, seq++, r1) }, { synthetic: true });
  const recA = full.rec, recB = e2.recommendation();
  assert.equal(recB.recSens, recA.recSens);
  assert.equal(recB.confidence, recA.confidence);
  assert.equal(recB.improvement.points, recA.improvement.points);
  // Result structure used by UI / history / export.
  for (const key of ["version", "sessionId", "createdAt", "finishedAt", "goal", "mode", "dpi", "currentSens", "recSens", "edpi", "cm360", "counts360", "confidence", "confidenceLabel", "uncertainty", "improvement", "ads", "scoped", "guidance", "curve", "perTask", "fit", "trialCount"]) {
    assert.ok(key in recB, "missing result key " + key);
  }
  assert.equal(recB.perTask.length, 4);
  for (const taskId of core.HIP_TASKS) {
    const row = recB.perTask.find((p) => p.taskId === taskId);
    assert.ok(row && row.trials > 0 && row.predictedAtRec !== null && row.predictedAtCurrent !== null);
    assert.ok(Number.isFinite(row.observedMean));
  }
  assert.ok(recB.curve.points.length >= 41 && recB.curve.observations.length === 24);
  assert.ok(recB.curve.points.every((p) => p.sens >= 0.05 && p.sens <= 2 && p.predicted >= 0 && p.predicted <= 100));
  assert.ok(Number.isFinite(recB.uncertainty.lowSens) && Number.isFinite(recB.uncertainty.highSens));
  assert.ok(recB.uncertainty.lowSens <= recB.recSens && recB.recSens <= recB.uncertainty.highSens);
  assert.ok(Number.isFinite(recB.improvement.points) && Number.isFinite(recB.improvement.percent));
  assert.ok(Number.isFinite(recB.counts360) && recB.counts360 > 0);
  // Complete per-trial record for coaching/trends and export.
  assert.ok(Array.isArray(recB.trials) && recB.trials.length === recB.trialCount);
  const confirmRows = recB.trials.filter((t) => t.phase === "confirm");
  assert.equal(confirmRows.length, 4);
  assert.ok(confirmRows.every((t) => t.blindCode && t.taskId && Number.isFinite(t.score) && t.counted === true));
  // Synthetic submissions carry no metrics; real engine trials do (checked through scoreTrial tests).
  assert.ok(recB.trials.every((t) => "metrics" in t));
  assert.ok(recB.trials.every((t) => t.taskId && Number.isFinite(t.sens) && Number.isFinite(t.score)));
  // Noise diagnostics: residual scatter/outlier summary, drift flag and per-trial fit residual are exported.
  assert.ok(recB.noise && Number.isFinite(recB.noise.residualSigma) && Number.isFinite(recB.noise.r2));
  assert.equal(recB.noise.scoredTrials, recB.countedTrials);
  assert.equal(recB.noise.totalTrials, recB.trialCount);
  assert.ok(Number.isFinite(recB.noise.driftPoints) && typeof recB.noise.driftFlag === "boolean");
  assert.ok(recB.trials.every((t) => "predicted" in t && "residual" in t && "noisy" in t && "weight" in t && "reliability" in t && "noiseFactor" in t && "components" in t));
  assert.equal(recB.noise.downweightedTrials, 0);
  assert.ok(recB.trials.some((t) => Number.isFinite(t.predicted) && Number.isFinite(t.residual)));
  JSON.stringify(recB); // serializable for localStorage history
  const text = core.formatShareText(recB);
  assert.match(text, /openVaim Sensitivity Finder/);
  assert.ok(text.includes(recB.recSens.toFixed(3)));
  assert.ok(text.includes("eDPI " + recB.edpi));
  assert.ok(text.includes("confidence " + recB.confidenceLabel));
  assert.match(text, /ADS: \d\.\d\d/);
  assert.match(text, /Scoped: \d\.\d\d/);
  assert.throws(() => e2.submitTrial({ score: 1 }, { synthetic: true }));
  // Constructor/id generation are deterministic with a seed.
  assert.equal(new core.FinderEngine({ currentSens: 0.5, dpi: 800, seed: 5 }).state.id, new core.FinderEngine({ currentSens: 0.5, dpi: 800, seed: 5 }).state.id);
});

test("Aim Analysis spare shots are excluded from Finder trial accuracy", () => {
  const core = require("../app/sensitivity-finder-core.js");
  const base = {
    result: { duration: 6, shots: 5, hits: 2, headshots: 1, humanoidHits: 2 },
    outcome: { kills: [0, 1], targetsKilled: 2 },
    livesArg: { lives: [], shotAnalysis: { summary: { shots: { total: 5, hits: 2, misses: 3, spares: 1, spareAfterKill: 1, spareNoTarget: 0, effectiveShots: 4 } } } },
  };
  const withAnalysis = core.scoreTrial("flick", base, "experienced");
  const raw = core.scoreTrial("flick", { ...base, livesArg: null }, "experienced");
  assert.equal(withAnalysis.metrics.shots, 5);
  assert.equal(withAnalysis.metrics.hits, 2);
  assert.equal(withAnalysis.metrics.effectiveShots, 4);
  assert.equal(withAnalysis.metrics.spares, 1);
  assert.equal(withAnalysis.metrics.spareAfterKill, 1);
  assert.equal(withAnalysis.metrics.accuracyPct, 50); // 2 hits / 4 non-spare shots
  assert.equal(withAnalysis.metrics.rawAccuracyPct, 40); // 2 / 5 raw
  assert.equal(raw.metrics.accuracyPct, 40); // legacy payloads keep raw accuracy
  assert.ok(withAnalysis.score > raw.score);
  assert.equal(withAnalysis.components.accuracy, 50);
  // All shots spare: accuracy is 0, not NaN.
  const allSpare = core.scoreTrial("flick", { ...base, livesArg: { lives: [], shotAnalysis: { summary: { shots: { total: 5, hits: 0, misses: 0, spares: 5, effectiveShots: 0 } } } } }, "experienced");
  assert.equal(allSpare.metrics.accuracyPct, 0);
  assert.equal(allSpare.metrics.effectiveShots, 0);

  // First seen -> first hit -> kill timing and true-aim quality are carried into Finder trial metrics,
  // while legacy payloads keep null values and the score formula stays unchanged.
  const timed = core.scoreTrial("flick", { ...base, livesArg: { lives: [], shotAnalysis: {
    summary: { shots: { total: 5, hits: 2, misses: 2, spares: 1, spareAfterKill: 1, spareNoTarget: 0, effectiveShots: 4, trueAimAccuracyPct: 66.67, trueAimShots: 3, trueAimHits: 2, trueAimMisses: 1, recoilHeavyMisses: 2, movingMisses: 1, blindedMisses: 0 }, trueAimPrecision: { meanTotalDeg: 0.42, meanH: 0.12, meanV: -0.05, firstShotMeanTotalDeg: 0.5 } },
    kills: [
      { timeToFirstHitMs: 200, firstHitToKillMs: 50, firstSeenErrorDeg: 4.5, preAimHoldMs: 0, approach: { valid: true, settleMs: 120, corrections: 1, pathDeg: 10, straightnessPct: 80 } },
      { timeToFirstHitMs: 300, firstHitToKillMs: 150, firstSeenErrorDeg: 2.5, preAimHoldMs: 150, approach: { valid: true, settleMs: 80, corrections: 2, pathDeg: 14, straightnessPct: 70 } },
    ],
    targets: [
      { firstSeenTick: 1, firstHitTick: 10, killTick: 10 },
      { firstSeenTick: 12, firstHitTick: 40, killTick: 40 },
      { firstSeenTick: 50, firstHitTick: null, killTick: null },
    ],
  } } }, "experienced");
  assert.equal(timed.metrics.avgTimeToFirstHitMs, 250);
  assert.equal(timed.metrics.avgFirstHitToKillMs, 100);
  assert.equal(timed.metrics.trueAimAccuracyPct, 66.67);
  assert.equal(timed.metrics.trueAimShots, 3);
  assert.equal(timed.metrics.trueAimMisses, 1);
  assert.equal(timed.metrics.recoilHeavyMisses, 2);
  assert.equal(timed.metrics.movingMisses, 1);
  assert.equal(timed.metrics.trueAimCenterMeanTotalDeg, 0.42);
  assert.equal(timed.metrics.trueAimCenterBiasHDeg, 0.12);
  assert.equal(timed.metrics.trueAimCenterBiasVDeg, -0.05);
  assert.equal(timed.metrics.trueAimFirstShotCenterMeanTotalDeg, 0.5);
  // Extra coaching telemetry: noise split, first-seen error/pre-aim hold and worker kill-path habits.
  assert.equal(timed.metrics.misses, 2);
  assert.equal(timed.metrics.trueAimHits, 2);
  assert.equal(timed.metrics.blindedMisses, 0);
  assert.equal(timed.metrics.avgFirstSeenErrorDeg, 3.5);
  assert.equal(timed.metrics.preAimHoldKills, 1);
  assert.equal(timed.metrics.avgPreAimHoldMs, 150);
  assert.equal(timed.metrics.avgSettleMs, 100);
  assert.equal(timed.metrics.avgCorrections, 1.5);
  assert.equal(timed.metrics.avgPathDeg, 12);
  assert.equal(timed.metrics.avgStraightnessPct, 75);
  assert.equal(timed.metrics.targetsSeen, 3);
  assert.equal(timed.metrics.targetsHit, 2);
  assert.equal(timed.metrics.targetsKilled, 2);
  assert.equal(timed.metrics.targetsUnhit, 1);
  // Score components (why the trial scored what it did) are exported for coaching.
  assert.ok(["accuracy", "speed", "time", "precision", "consistency"].every((k) => Number.isFinite(timed.components[k])));
  assert.equal(timed.components.reliability, 1);
  assert.equal(timed.score, withAnalysis.score); // telemetry only; scoring unchanged
  assert.equal(withAnalysis.metrics.avgTimeToFirstHitMs, null);
  assert.equal(withAnalysis.metrics.trueAimAccuracyPct, null);
  assert.equal(withAnalysis.metrics.avgFirstSeenErrorDeg, null);
  assert.equal(withAnalysis.metrics.preAimHoldKills, 0);
  assert.equal(withAnalysis.metrics.avgPreAimHoldMs, null);
  assert.equal(withAnalysis.metrics.avgSettleMs, null);
  assert.equal(withAnalysis.metrics.targetsSeen, null);
  assert.equal(withAnalysis.metrics.targetsUnhit, null);
});

test("Finder recommendation stays coherent with the blind-tested candidate and coaching guidance", () => {
  const core = require("../app/sensitivity-finder-core.js");
  const sensList = [0.25, 0.32, 0.4, 0.5, 0.63, 0.8, 1.0, 1.25, 1.6];
  function stateFor(confirmRec, confirmChal) {
    const trials = []; let id = 1, i = 0;
    for (const sens of sensList) for (const taskId of core.HIP_TASKS) {
      const d = Math.log(sens) - Math.log(0.8);
      const base = { tracking: 58, flick: 62, micro: 64, switching: 60 }[taskId];
      const score = base + 22 * Math.exp(-0.5 * (d / 0.32) ** 2) + (((i++ * 13) % 5) - 2) * 0.6;
      const seq = id - 1; trials.push({ id: id++, seq, phase: "coarse", taskId, sens, score, valid: true, counted: true, blindCode: "A" });
    }
    trials.push({ id: 9001, seq: 40, phase: "confirm", taskId: "switching", sens: 0.6, score: confirmRec, valid: true, counted: true, blindCode: "A", candidateRole: "rec" });
    trials.push({ id: 9002, seq: 39, phase: "confirm", taskId: "micro", sens: 0.6, score: confirmRec, valid: true, counted: true, blindCode: "A", candidateRole: "rec" });
    trials.push({ id: 9003, seq: 38, phase: "confirm", taskId: "switching", sens: 0.4, score: confirmChal, valid: true, counted: true, blindCode: "B", candidateRole: "challenger" });
    trials.push({ id: 9004, seq: 37, phase: "confirm", taskId: "micro", sens: 0.4, score: confirmChal, valid: true, counted: true, blindCode: "B", candidateRole: "challenger" });
    return { version: 1, id: "finder-coherence", createdAt: "2026-12-24T00:00:00Z", goal: "experienced", mode: "hipfire", dpi: 800, seed: 1,
      startSens: 0.4, currentSens: 0.4, currentAds: 1, currentScoped: 1, trials,
      confirmPlan: { recSens: 0.6, challengerSens: 0.4, challengerIsCurrent: true, tasks: ["switching", "micro"], roleCode: { rec: "A", challenger: "B" } } };
  }
  // Final fit peak (~0.80) drifted far from the blind-tested candidate (0.60); the confirmation strongly
  // favored 0.60 over current 0.40, so the recommendation must be the tested 0.60 (never untested 0.80),
  // and the measured improvement must match exactly that comparison.
  const strong = core.buildRecommendation(stateFor(80, 50));
  assert.equal(strong.recSens, 0.6);
  assert.equal(strong.choseCurrent, false);
  assert.equal(strong.recommendationSource, "confirmation");
  assert.equal(strong.confirmation.matchesRecommendation, true);
  assert.equal(strong.improvement.measured, true);
  assert.equal(strong.improvement.points, 30);
  assert.equal(strong.improvement.beforeScore, 50);
  assert.equal(strong.improvement.afterScore, 80);
  assert.ok(strong.uncertainty.lowSens <= strong.recSens && strong.recSens <= strong.uncertainty.highSens);
  const share = core.formatShareText(strong);
  assert.match(share, /0\.600 \(blind-confirmed candidate\)/);
  if (strong.confidenceLabel === "Low") assert.match(share, /Note: low confidence/);
  // Per-task blind confirmation deltas are exported and agree in a clean strong confirmation.
  assert.equal(strong.confirmation.consistent, true);
  assert.equal(strong.confirmation.taskDeltas.length, 2);
  assert.ok(strong.confirmation.taskDeltas.every((d) => d.delta === 30 && Number.isFinite(d.recScore) && Number.isFinite(d.challengerScore)));
  assert.match(share, /Blind tasks: Switching \+30\.0 · Micro \+30\.0 \(tasks agree\)/);

  // Split confirmation (one task clearly favors the candidate, the other contradicts it) must not count
  // as strong evidence or override an uncertain/drifted fit, and lowers confidence.
  const splitState = stateFor(80, 50);
  for (const t of splitState.trials) {
    if (t.phase !== "confirm") continue;
    if (t.taskId === "switching") t.score = t.candidateRole === "rec" ? 80 : 60;
    else t.score = t.candidateRole === "rec" ? 55 : 60;
  }
  const split = core.buildRecommendation(splitState);
  assert.equal(split.confirmation.consistent, false);
  const tdSwitch = split.confirmation.taskDeltas.find((d) => d.taskId === "switching");
  const tdMicro = split.confirmation.taskDeltas.find((d) => d.taskId === "micro");
  assert.equal(tdSwitch.delta, 20); assert.equal(tdMicro.delta, -5);
  assert.ok(Math.abs(split.confirmation.delta - 7.5) < 0.01);
  assert.equal(split.coaching.strongConfirmation, false);
  assert.equal(split.choseCurrent, true);
  assert.equal(split.recSens, 0.4);
  assert.equal(split.recommendationSource, "current");
  assert.equal(split.confirmation.matchesRecommendation, false);
  assert.ok(split.confidence < strong.confidence, `split confidence ${split.confidence} < ${strong.confidence}`);
  assert.match(split.coaching.note, /Confirmation tasks disagreed/);
  assert.match(split.coaching.note, /Micro -5\.0/);
  assert.match(core.formatShareText(split), /Blind tasks: Switching \+20\.0 · Micro -5\.0 \(split across tasks — inconclusive\)/);

  // A blatant outlier trial is visible in the noise diagnostics (not hidden by the robust fit).
  const outlierState = stateFor(80, 50);
  outlierState.trials[4].score = Math.max(0, outlierState.trials[4].score - 45);
  const outlierRec = core.buildRecommendation(outlierState);
  assert.ok(outlierRec.noise.outlierCount >= 1, "outlier count " + outlierRec.noise.outlierCount);
  assert.ok(outlierRec.noise.maxAbsResidual > outlierRec.noise.outlierThreshold);
  assert.ok(outlierRec.trials.some((t) => t.noisy === true && Number.isFinite(t.residual)));

  // Evidence weighting: richer trials count more, thin/legacy payloads keep weight 1.
  assert.equal(core.trialReliability("flick", null), 1);
  assert.equal(core.trialReliability("flick", {}), 1);
  assert.ok(core.trialReliability("flick", { kills: 1, shots: 3 }) < core.trialReliability("flick", { kills: 6, shots: 8 }));
  assert.equal(core.trialReliability("flick", { kills: 8, shots: 8 }), 1);
  assert.ok(core.trialReliability("tracking", { frames: 200 }) < core.trialReliability("tracking", { frames: 900 }));
  assert.equal(core.trialReliability("tracking", { frames: 900 }), 1);
  // Noise-gated evidence: click trials where recoil/spread, moving targets or blinding took shots out
  // of true aim carry a reduced clean-aim factor (0.50-1.00); clean/legacy/tracking payloads keep 1.
  const cleanPayload = { kills: 4, shots: 4, effectiveShots: 4, trueAimShots: 4 };
  const halfNoisyPayload = { kills: 4, shots: 4, effectiveShots: 4, trueAimShots: 2 };
  const allNoisyPayload = { kills: 4, shots: 4, effectiveShots: 4, trueAimShots: 0 };
  assert.equal(core.trialNoiseFactor("flick", cleanPayload), 1);
  assert.equal(core.trialNoiseFactor("flick", halfNoisyPayload), 0.75);
  assert.equal(core.trialNoiseFactor("flick", allNoisyPayload), 0.5);
  assert.equal(core.trialNoiseFactor("flick", { effectiveShots: 4 }), 1);
  assert.equal(core.trialNoiseFactor("tracking", { frames: 900, trueAimShots: 0, effectiveShots: 10 }), 1);
  assert.equal(core.trialReliability("flick", cleanPayload), 1);
  assert.equal(core.trialReliability("flick", halfNoisyPayload), 0.75);
  assert.equal(core.trialReliability("flick", allNoisyPayload), 0.5);
  // Trial submission records noiseFactor and multiplies it into the fit weight.
  const eNoise = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 7 });
  eNoise.submitTrial({ score: 50 }, { synthetic: true });
  const noisyTrial = eNoise.submitTrial({ score: 60, metrics: halfNoisyPayload }, { synthetic: true });
  assert.equal(noisyTrial.noiseFactor, 0.75);
  assert.equal(noisyTrial.reliabilityWeight, 0.75);
  const eClean = new core.FinderEngine({ currentSens: 0.5, dpi: 800, goal: "experienced", mode: "hipfire", seed: 7 });
  eClean.submitTrial({ score: 50 }, { synthetic: true });
  const cleanTrial = eClean.submitTrial({ score: 60, metrics: cleanPayload }, { synthetic: true });
  assert.equal(cleanTrial.noiseFactor, 1);
  assert.equal(cleanTrial.reliabilityWeight, 1);
  assert.ok(noisyTrial.weight < cleanTrial.weight);

  // When the fit peak already equals the planned blind candidate, strong confirmation labels the
  // recommendation as confirmation-sourced (blind-tested chip) rather than generic fit.
  const matched = stateFor(80, 50);
  matched.confirmPlan.recSens = 0.8;
  for (const t of matched.trials) if (t.phase === "confirm" && t.candidateRole === "rec") t.sens = 0.8;
  const matchedRec = core.buildRecommendation(matched);
  assert.ok(Math.abs(matchedRec.recSens / 0.8 - 1) < 0.02, "matched rec " + matchedRec.recSens);
  assert.equal(matchedRec.recommendationSource, "confirmation");
  assert.equal(matchedRec.confirmation.matchesRecommendation, true);

  // Late-session upward drift beyond the fixed learning correction is reported (warm-up/learning signal).
  const driftState = stateFor(80, 50);
  const scored = driftState.trials.filter((t) => t.counted);
  for (const t of scored.slice(-8)) t.score = Math.min(100, t.score + 14);
  const driftRec = core.buildRecommendation(driftState);
  assert.ok(driftRec.noise.driftFlag === true, "drift flag " + driftRec.noise.driftPoints);
  assert.ok(driftRec.noise.driftPoints > 4, "drift points " + driftRec.noise.driftPoints);
  // Session drift lowers confidence through a bounded driftFactor and is exported for transparency.
  assert.ok(driftRec.noise.driftThreshold > 0);
  assert.ok(driftRec.noise.driftFactor < 1 && driftRec.noise.driftFactor >= 0.7, "drift factor " + driftRec.noise.driftFactor);
  assert.equal(strong.noise.driftFlag, false);
  assert.equal(strong.noise.driftFactor, 1);
  assert.ok(driftRec.confidence < strong.confidence, `drift confidence ${driftRec.confidence} should drop below ${strong.confidence}`);
  assert.equal(driftRec.noise.confidence, driftRec.confidence);

  // Legacy/synthetic trials without worker metrics keep diagnostics valid but empty of noise/habit claims.
  const baseDiag = core.buildCoachingDiagnostics(strong.trials);
  assert.equal(baseDiag.noise.trials, 0);
  assert.equal(baseDiag.noise.affected, false);
  assert.equal(baseDiag.noise.downweightedTrials, 0);
  assert.equal(baseDiag.components.click.trials, 0);
  assert.equal(baseDiag.components.click.weakest, null);
  assert.equal(baseDiag.advice.length, 0);
  assert.ok(baseDiag.habits.clickTrials > 0);

  // Worker metrics produce honest noise separation + aim-habit advice (telemetry only, fit unchanged).
  const diagState = stateFor(80, 50);
  for (const t of diagState.trials) {
    if (!t.counted) continue;
    if (t.taskId !== "tracking") { t.noiseFactor = 0.75; t.components = { accuracy: 80, speed: 40, time: 65, precision: 60, consistency: 75, reliability: 1 }; }
    else t.components = { accuracy: 70, speed: 70, time: 0, precision: 60, consistency: 60, reliability: 1 };
    t.metrics = {
      kills: 2, approaches: 4, effectiveShots: 6, hits: 2, misses: 4, spares: 1,
      trueAimShots: 3, trueAimHits: 2, trueAimMisses: 1, trueAimAccuracyPct: 66.67,
      recoilHeavyMisses: 1, movingMisses: 1, blindedMisses: 0,
      trueAimCenterMeanTotalDeg: 0.5, trueAimCenterBiasHDeg: 0.35, trueAimCenterBiasVDeg: -0.1,
      avgSettleMs: 120, avgCorrections: 1.5, avgPathDeg: 8, avgStraightnessPct: 70,
      avgKillTime: 0.9, avgTimeToFirstHitMs: 300, avgFirstHitToKillMs: 100,
      avgFirstSeenErrorDeg: 5, preAimHoldKills: 1, avgPreAimHoldMs: 180,
      overshootPct: 40, undershootPct: 10, onTargetPct: 50, pathEfficiencyPct: 72,
      targetsSeen: 3, targetsHit: 2, targetsKilled: 2, targetsUnhit: 1,
    };
  }
  const diagRec = core.buildRecommendation(diagState);
  const clickCount = diagRec.diagnostics.habits.clickTrials;
  assert.ok(clickCount > 0 && diagRec.diagnostics.habits.trackingTrials > 0 && clickCount + diagRec.diagnostics.habits.trackingTrials === diagRec.countedTrials);
  assert.equal(diagRec.diagnostics.noise.trials, clickCount);
  assert.equal(diagRec.diagnostics.noise.trueAimShots, clickCount * 3);
  assert.equal(diagRec.diagnostics.noise.trueAimHits, clickCount * 2);
  assert.equal(diagRec.diagnostics.noise.trueAimAccuracyPct, 66.667);
  assert.equal(diagRec.diagnostics.noise.accuracyPct, 33.333);
  assert.equal(diagRec.diagnostics.noise.recoilHeavyMisses, clickCount);
  assert.equal(diagRec.diagnostics.noise.movingMisses, clickCount);
  assert.equal(diagRec.diagnostics.noise.affected, true);
  assert.equal(diagRec.diagnostics.noise.downweightedTrials, clickCount);
  assert.equal(diagRec.diagnostics.habits.overshootPct, 40);
  assert.equal(diagRec.diagnostics.habits.undershootPct, 10);
  assert.equal(diagRec.diagnostics.habits.avgSettleMs, 120);
  assert.equal(diagRec.diagnostics.habits.avgCorrections, 1.5);
  assert.equal(diagRec.diagnostics.habits.avgFirstSeenErrorDeg, 5);
  assert.equal(diagRec.diagnostics.habits.preAimHoldKills, clickCount);
  assert.equal(diagRec.diagnostics.habits.avgPreAimHoldMs, 180);
  assert.equal(diagRec.diagnostics.habits.centerBiasHDeg, 0.35);
  assert.equal(diagRec.diagnostics.habits.centerBiasVDeg, -0.1);
  assert.equal(diagRec.diagnostics.habits.targetsSeen, clickCount * 3);
  assert.equal(diagRec.diagnostics.habits.targetsHit, clickCount * 2);
  assert.equal(diagRec.diagnostics.habits.targetsKilled, clickCount * 2);
  assert.equal(diagRec.diagnostics.habits.targetsUnhit, clickCount);
  assert.equal(diagRec.diagnostics.components.click.trials, clickCount);
  assert.equal(diagRec.diagnostics.components.click.accuracy, 80);
  assert.equal(diagRec.diagnostics.components.click.speed, 40);
  assert.equal(diagRec.diagnostics.components.click.time, 65);
  assert.equal(diagRec.diagnostics.components.click.precision, 60);
  assert.equal(diagRec.diagnostics.components.click.consistency, 75);
  assert.equal(diagRec.diagnostics.components.click.weakest, "speed");
  assert.equal(diagRec.diagnostics.components.click.weakestValue, 40);
  assert.equal(diagRec.diagnostics.components.click.strongest, "accuracy");
  assert.equal(diagRec.diagnostics.components.click.strongestValue, 80);
  assert.ok(diagRec.trials.filter((t) => t.counted).every((t) => t.components && Number.isFinite(t.components.accuracy)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Shot noise/.test(a) && /recoil\/spread/.test(a) && /moving-target/.test(a) && /True-aim accuracy was 66\.7% vs 33\.3%/.test(a) && /not sensitivity error/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Flick finish/.test(a) && /40% of approaches overshot/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Crosshair finish/.test(a) && /right horizontal/.test(a) && /not a sensitivity fix/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Acquisition/.test(a) && /first sight/.test(a) && /held 180 ms before moving/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Fit weighting/.test(a) && new RegExp(clickCount + " noisy trial\\(s\\) carried reduced weight").test(a) && /cannot dominate the sensitivity curve/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Targets:/.test(a) && new RegExp(clickCount + " of " + clickCount * 3 + " visible enemies").test(a) && /never hit/.test(a) && /not a sensitivity verdict/.test(a)));
  assert.ok(diagRec.diagnostics.advice.some((a) => /Score mix: your weakest click component is speed \(40\/100/.test(a) && /accuracy 80, speed 40, kill time 65, precision 60, consistency 75/.test(a) && /faster target acquisition/.test(a)));
  assert.match(core.formatShareText(diagRec), /Shot noise: true-aim accuracy 66\.7% vs 33\.3% all aimed shots/);
  assert.match(core.formatShareText(diagRec), /noisy trial\(s\) down-weighted/);
  assert.match(core.formatShareText(diagRec), /Score mix \(click\): accuracy 80 · speed 40 · kill time 65 · precision 60 · consistency 75 \(weakest: speed\)/);
  // Balanced components with no meaningful gap or low value do not add a misleading score-mix note.
  const balanced = core.buildCoachingDiagnostics([{ taskId: "flick", components: { accuracy: 72, speed: 72, time: 72, precision: 72, consistency: 72 }, metrics: {} }]);
  assert.equal(balanced.components.click.trials, 1);
  assert.equal(balanced.components.click.weakestValue, 72);
  assert.ok(!balanced.advice.some((a) => /Score mix/.test(a)));
  // Low weakest value (even with small gap) still coaches the weak component.
  const lowBalanced = core.buildCoachingDiagnostics([{ taskId: "flick", components: { accuracy: 55, speed: 50, time: 52, precision: 48, consistency: 53 }, metrics: {} }]);
  assert.ok(lowBalanced.advice.some((a) => /Score mix/.test(a) && /precision \(48\/100/.test(a)));
  assert.equal(core.buildCoachingDiagnostics([{ taskId: "tracking", components: { accuracy: 70, speed: 70, time: 0, precision: 60, consistency: 60 }, metrics: {} }]).components.click.trials, 0);
  assert.equal(diagRec.countedTrials, strong.countedTrials);

  // History comparison: same goal+mode sessions, within-3% agreement, honest change/mixed framing.
  const emptyCmp = core.buildHistoryComparison(strong, []);
  assert.equal(emptyCmp.sessions, 0); assert.equal(emptyCmp.status, "first"); assert.equal(emptyCmp.consistent, null);
  assert.equal(emptyCmp.agreePct, null); assert.equal(emptyCmp.latest, null);
  assert.match(emptyCmp.note, /First saved Experienced hipfire session/);
  const hist = [
    { sessionId: "other", goal: "experienced", mode: "hipfire", recSens: 0.6, currentSens: 0.4, choseCurrent: false, confidenceLabel: "Low", confidence: 20 },
    { sessionId: "other2", goal: "experienced", mode: "hipfire", recSens: 0.61, currentSens: 0.4, choseCurrent: false, confidenceLabel: "Medium", confidence: 60 },
    { sessionId: "ignored-mode", goal: "experienced", mode: "adsScope", recSens: 1.2, currentSens: 0.4, choseCurrent: false, confidenceLabel: "High", confidence: 90 },
    { sessionId: "ignored-goal", goal: "novice", mode: "hipfire", recSens: 1.2, currentSens: 0.4, choseCurrent: false, confidenceLabel: "High", confidence: 90 },
    { sessionId: strong.sessionId, goal: "experienced", mode: "hipfire", recSens: 0.6, currentSens: 0.4, choseCurrent: false, confidenceLabel: "High", confidence: 90 },
  ];
  const agreeCmp = core.buildHistoryComparison(strong, hist);
  assert.equal(agreeCmp.sessions, 2); assert.equal(agreeCmp.agreeCount, 2); assert.equal(agreeCmp.agreePct, 100);
  assert.equal(agreeCmp.status, "agrees"); assert.equal(agreeCmp.consistent, true);
  assert.match(agreeCmp.note, /Agrees with 2 of 2 previous Experienced hipfire sessions/);
  assert.ok(agreeCmp.rows.every((r) => r.agrees === true));
  const agreeLowCmp = core.buildHistoryComparison(strong, [
    { sessionId: "a", goal: "experienced", mode: "hipfire", recSens: 0.6, currentSens: 0.5, choseCurrent: true, confidenceLabel: "Low" },
  ]);
  assert.equal(agreeLowCmp.sessions, 1); assert.equal(agreeLowCmp.status, "agrees"); assert.equal(agreeLowCmp.previousKeptCount, 1);
  assert.match(agreeLowCmp.note, /previous sessions were all Low confidence/);
  const mixedCmp = core.buildHistoryComparison(strong, [
    { sessionId: "a", goal: "experienced", mode: "hipfire", recSens: 0.6 },
    { sessionId: "b", goal: "experienced", mode: "hipfire", recSens: 0.5, currentSens: 0.5, choseCurrent: true, confidenceLabel: "Low" },
  ]);
  assert.equal(mixedCmp.sessions, 2); assert.equal(mixedCmp.agreeCount, 1); assert.equal(mixedCmp.status, "mixed");
  assert.equal(mixedCmp.consistent, true); assert.equal(mixedCmp.previousKeptCount, 1);
  assert.match(mixedCmp.note, /Split with history: agrees with 1 of 2/);
  const diffCmp = core.buildHistoryComparison(strong, [
    { sessionId: "a", goal: "experienced", mode: "hipfire", recSens: 0.5, currentSens: 0.5, choseCurrent: true, confidenceLabel: "Low" },
    { sessionId: "b", goal: "experienced", mode: "hipfire", recSens: 0.52, currentSens: 0.5, choseCurrent: false, confidenceLabel: "Low" },
  ]);
  assert.equal(diffCmp.sessions, 2); assert.equal(diffCmp.agreeCount, 0); assert.equal(diffCmp.status, "differs"); assert.equal(diffCmp.consistent, false);
  assert.match(diffCmp.note, /Differs from all 2 previous Experienced hipfire sessions/);
  assert.match(diffCmp.note, /Treat a single-session change as a test and retest before committing/);
  assert.match(core.formatShareText({ ...strong, historyComparison: agreeCmp }), /Trend: Agrees with 2 of 2 previous Experienced hipfire sessions/);
  assert.doesNotMatch(core.formatShareText({ ...strong, historyComparison: emptyCmp }), /Trend:/);

  // Noise-aware ADS/scope multiplier choice: clean medians win normally; high trial scatter raises
  // the win threshold, blocks small noisy edges (keeping 1.00), and never yields Medium confidence.
  const zoomTrials = (phase, data) => Object.entries(data).flatMap(([m, scores]) => scores.map((score, i) => ({ phase, multiplier: Number(m), score, blindCode: ["A", "B", "C"][i % 3], valid: true })));
  const cleanZoom = core.multiplierChoice(zoomTrials("ads", { 0.8: [70, 72, 68], 1.0: [60, 58, 62], 1.2: [55, 57, 53] }), "ads", 1.0);
  assert.equal(cleanZoom.multiplier, 0.8); assert.equal(cleanZoom.defaulted, false); assert.equal(cleanZoom.noisy, false); assert.equal(cleanZoom.blockedByNoise, false);
  assert.equal(cleanZoom.confidence, "Medium"); assert.equal(cleanZoom.noise, 2); assert.equal(cleanZoom.minMargin, 4.5);
  assert.ok(cleanZoom.tested.every((t) => Number.isFinite(t.mad) && Number.isFinite(t.min) && Number.isFinite(t.max) && Number.isFinite(t.range)));
  const cleanKeep = core.multiplierChoice(zoomTrials("ads", { 0.8: [50, 52, 49], 1.0: [60, 58, 62], 1.2: [55, 57, 53] }), "ads", 1.0);
  assert.equal(cleanKeep.multiplier, 1.0); assert.equal(cleanKeep.defaulted, true); assert.equal(cleanKeep.noisy, false); assert.equal(cleanKeep.confidence, "Medium");
  const noisyBlocked = core.multiplierChoice(zoomTrials("ads", { 0.8: [80, 66, 50], 1.0: [60, 58, 62], 1.2: [55, 57, 53] }), "ads", 1.0);
  assert.equal(noisyBlocked.bestAlt, 0.8); assert.equal(noisyBlocked.margin, 6); assert.equal(noisyBlocked.noisy, true);
  assert.equal(noisyBlocked.noise, 14); assert.equal(noisyBlocked.minMargin, 8); assert.equal(noisyBlocked.blockedByNoise, true);
  assert.equal(noisyBlocked.multiplier, 1.0); assert.equal(noisyBlocked.defaulted, true); assert.equal(noisyBlocked.confidence, "Low");
  assert.equal(noisyBlocked.tested.find((t) => t.multiplier === 0.8).mad, 14);
  const noisyBigWin = core.multiplierChoice(zoomTrials("scope", { 0.8: [95, 88, 40], 1.0: [60, 58, 62], 1.2: [55, 57, 53] }), "scope", 1.0);
  assert.equal(noisyBigWin.multiplier, 0.8); assert.equal(noisyBigWin.noisy, true); assert.equal(noisyBigWin.blockedByNoise, false);
  assert.equal(noisyBigWin.confidence, "Low"); assert.equal(noisyBigWin.noise, 7); assert.equal(noisyBigWin.minMargin, 7);
  // Noisy zoom trials flow into the recommendation with honest notes and flags.
  const zoomState = stateFor(80, 50);
  zoomState.mode = "adsScope";
  const addZoom = (phase, data) => {
    let id = 20000;
    for (const [m, scores] of Object.entries(data)) for (const score of scores) zoomState.trials.push({ id: id++, phase, taskId: "ads", sens: 0.5, multiplier: Number(m), zoom: true, zoomKind: "ads", score, valid: true, counted: false, blindCode: "A" });
  };
  addZoom("ads", { 0.8: [80, 66, 50], 1.0: [60, 58, 62], 1.2: [55, 57, 53] });
  addZoom("scope", { 0.8: [70, 72, 68], 1.0: [60, 58, 62], 1.2: [55, 57, 53] });
  const zoomRec = core.buildRecommendation(zoomState);
  assert.equal(zoomRec.ads.blockedByNoise, true); assert.equal(zoomRec.ads.multiplier, 1); assert.equal(zoomRec.ads.noisy, true);
  assert.equal(zoomRec.ads.noise, 14); assert.equal(zoomRec.ads.confidence, "Low");
  assert.match(zoomRec.ads.note, /Trial scatter was high \(MAD 14 pts\)/);
  assert.match(zoomRec.ads.note, /safer 1\.00 default was kept/);
  assert.equal(zoomRec.scoped.blockedByNoise, false); assert.equal(zoomRec.scoped.multiplier, 0.8); assert.equal(zoomRec.scoped.noisy, false);
  assert.equal(zoomRec.scoped.confidence, "Medium"); assert.equal(zoomRec.scoped.noise, 2); assert.equal(zoomRec.scoped.minMargin, 4.5);

  // Weak confirmation cannot support a drifted fit: keep the current sensitivity and say so.
  const weak = core.buildRecommendation(stateFor(52, 50));
  assert.equal(weak.recSens, 0.4);
  assert.equal(weak.choseCurrent, true);
  assert.equal(weak.recommendationSource, "current");
  assert.equal(weak.improvement.points, 0);
  assert.equal(weak.coaching.action, "keep");
  assert.equal(weak.confirmation.matchesRecommendation, false);
  assert.match(core.formatShareText(weak), /0\.400 \(current kept\)/);
});
