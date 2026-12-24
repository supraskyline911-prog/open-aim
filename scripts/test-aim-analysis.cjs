// Unit tests for Aim Analysis (pure core + worker tracker adapter).
// Run: node --test scripts/test-aim-analysis.cjs (also part of `npm test`).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const root = path.resolve(__dirname, "..");
const core = require(path.join(root, "app/site/local/aim-analysis-core.js"));
const TS = 1 / 128;
const RAD = 180 / Math.PI;
const close = (a, b, eps = 0.02) => assert.ok(Math.abs(a - b) <= eps, `${a} !~ ${b} (eps ${eps})`);

test("core: directional miss angles use right/above positive signs", () => {
  const origin = { x: 0, y: 1.6, z: 0 };
  const target = { x: 0, y: 1.6, z: -10 };
  const right = core.offsetToPoint(origin, target, core.directionFromYawPitch(-5 * Math.PI / 180, 0));
  close(right.h, 5, 0.01); close(right.v, 0, 0.01); close(right.total, 5, 0.01);
  assert.equal(core.classifyDirection(right.h, right.v), "right");
  const left = core.offsetToPoint(origin, target, core.directionFromYawPitch(3 * Math.PI / 180, 0));
  close(left.h, -3, 0.01);
  assert.equal(core.classifyDirection(left.h, left.v), "left");
  const above = core.offsetToPoint(origin, target, core.directionFromYawPitch(0, 4 * Math.PI / 180));
  close(above.v, 4, 0.01);
  assert.equal(core.classifyDirection(above.h, above.v), "above");
  const below = core.offsetToPoint(origin, target, core.directionFromYawPitch(0, -2.5 * Math.PI / 180));
  close(below.v, -2.5, 0.01);
  assert.equal(core.classifyDirection(below.h, below.v), "below");
  // Diagonals
  assert.equal(core.classifyDirection(1, 1), "above-right");
  assert.equal(core.classifyDirection(-1, 1), "above-left");
  assert.equal(core.classifyDirection(1, -1), "below-right");
  assert.equal(core.classifyDirection(-1, -1), "below-left");
  assert.equal(core.classifyDirection(0, 0), "center");
  // Sector boundary is 22.5 deg: 0.42 of the major component is a diagonal, 0.38 is pure axis.
  assert.equal(core.classifyDirection(1, 0.42), "above-right");
  assert.equal(core.classifyDirection(1, -0.38), "right");
  assert.equal(core.classifyDirection(0.38, 1), "above");
  // Ray/capsule-axis distance helper (used for exact hitbox clearance).
  const ray = { x: 1, y: 0, z: 0 }, ro = { x: 0, y: 0, z: 0 };
  close(core.distanceRaySegment(ro, ray, { x: 2, y: -1, z: 0 }, { x: 2, y: 1, z: 0 }), 0, 1e-6);
  close(core.distanceRaySegment(ro, ray, { x: 2, y: 1, z: 0 }, { x: 2, y: 3, z: 0 }), 1, 1e-6);
  close(core.distancePointRay({ x: 2, y: 1, z: 0 }, ro, ray), 1, 1e-6);
});

test("core: spare-shot classification (after kill vs no-target vs real miss)", () => {
  assert.ok(core.spareWindowSeconds(9.75) > 0.4 && core.spareWindowSeconds(9.75) < 0.5); // Vandal double-tap window
  assert.equal(core.spareWindowSeconds(0.6), 1.2); // slow weapons cap at 1.2 s
  const kill = { headRadiusDeg: 0.5 };
  const base = { liveAvailable: false, liveAimDeg: Infinity, recentKill: kill, sinceKillSec: 0.1, deadAimDeg: 0.2, windowSec: 0.46 };
  assert.deepEqual(core.classifyMissOutcome(base), { kind: "spare", spareReason: "after-kill", target: "dead" });
  // Live target exists far away but the crosshair is still on the dead target -> spare.
  assert.equal(core.classifyMissOutcome({ ...base, liveAvailable: true, liveAimDeg: 20 }).spareReason, "after-kill");
  // Live target is closer to the crosshair than the dead target -> real miss.
  assert.equal(core.classifyMissOutcome({ ...base, liveAvailable: true, liveAimDeg: 1.2, deadAimDeg: 8 }).kind, "miss");
  // Window expired and aiming at a live target -> real miss.
  assert.equal(core.classifyMissOutcome({ ...base, sinceKillSec: 2, liveAvailable: true, liveAimDeg: 1.2 }).kind, "miss");
  // No live targets and no recent kill -> no-target spare.
  assert.deepEqual(core.classifyMissOutcome({ liveAvailable: false, liveAimDeg: Infinity, recentKill: null, sinceKillSec: Infinity, deadAimDeg: Infinity, windowSec: 0.5 }), { kind: "spare", spareReason: "no-target", target: null });
  // Live target within attribution limit, no recent kill -> real miss.
  assert.equal(core.classifyMissOutcome({ liveAvailable: true, liveAimDeg: 1.2, recentKill: null, sinceKillSec: Infinity, deadAimDeg: Infinity, windowSec: 0.5 }).kind, "miss");
  // Live targets exist but the shot is 40 deg away from all of them -> no-target, not a miss.
  assert.equal(core.classifyMissOutcome({ liveAvailable: true, liveAimDeg: 40, recentKill: null, sinceKillSec: Infinity, deadAimDeg: Infinity, windowSec: 0.5 }).spareReason, "no-target");
});

test("core: aim path metrics (efficiency, settle, overshoot, undershoot, readjustments)", () => {
  // Straight clean flick from (-4, +2) deg to target centre over 20 ticks.
  const straight = [];
  for (let i = 0; i <= 20; i++) straight.push({ tick: i, x: -4 * (1 - i / 20), y: 2 * (1 - i / 20), radiusDeg: 0.5 });
  const s = core.analyzeAimPath(straight, { tickSeconds: TS, killTick: 20 });
  assert.equal(s.valid, true);
  close(s.straightness, 1, 0.001);
  close(s.startErrorDeg, Math.hypot(4, 2), 0.01);
  close(s.finalErrorDeg, 0, 0.01);
  assert.equal(s.stop, "on");
  assert.equal(s.overshootDeg, 0);
  assert.equal(s.corrections, 0);
  close(s.durationMs, 20 * TS * 1000, 0.06);
  // Enters the 0.5 deg target at tick 18: -0.4,+0.2 = 0.447 -> settle = 2 ticks before kill (rounded to 0.1 ms).
  close(s.settleMs, 2 * TS * 1000, 0.06);
  assert.equal(s.entryDirection, "above-left"); // error is left (-4) and above (+2): aim came from above-left
  close(s.peakSpeedDegPerSec, Math.hypot(0.2, 0.1) / TS, 0.5);

  // Overshoot past the centre then correct back inside the target.
  const overThenBack = [[-4, 0], [-3.5, 0], [-3, 0], [-2, 0], [-1, 0], [0, 0], [0.8, 0], [1.5, 0], [1.2, 0], [0.9, 0], [0.6, 0], [0.4, 0], [0.25, 0], [0.15, 0], [0.1, 0]].map(([x, y], tick) => ({ tick, x, y, radiusDeg: 0.5 }));
  const o = core.analyzeAimPath(overThenBack, { tickSeconds: TS, killTick: 14 });
  close(o.overshootDeg, 1.5, 0.01);
  close(o.overshootRatio, 3, 0.05);
  assert.equal(o.stop, "on");
  assert.ok(o.xCorrections >= 1, "overshoot + correction must count a horizontal readjustment");
  assert.equal(o.correctionAxis, "horizontal");
  assert.ok(o.settleMs !== null && o.settleMs > 0);

  // Ends beyond the target radius -> overshoot stop.
  const overStop = [[-4, 0], [-3, 0], [-2, 0], [-1, 0], [0.5, 0], [1.0, 0]].map(([x, y], tick) => ({ tick, x, y, radiusDeg: 0.5 }));
  const os = core.analyzeAimPath(overStop, { tickSeconds: TS, killTick: 5 });
  assert.equal(os.stop, "over");
  assert.ok(os.overshootDeg >= 1.0);

  // Stops short of the target radius -> undershoot.
  const under = [[-4, 0], [-3.5, 0], [-3, 0], [-2.5, 0], [-2, 0], [-1.5, 0], [-1.2, 0], [-1.0, 0]].map(([x, y], tick) => ({ tick, x, y, radiusDeg: 0.5 }));
  const u = core.analyzeAimPath(under, { tickSeconds: TS, killTick: 7 });
  assert.equal(u.stop, "under");
  close(u.undershootDeg, 1.0, 0.01);
  close(u.stopProjectionDeg, -1.0, 0.01);
  assert.equal(u.settleMs, null);
  assert.equal(u.entryDirection, "left");

  // Vertical corrections are counted on the y axis; noise below the speed floor is ignored.
  const wobble = [[0, -3], [0, -2.5], [0, -1.5], [0, -0.5], [0, 0.4], [0, 0.8], [0, 0.1], [0, -0.3], [0, -0.35], [0, -0.2], [0, 0.0]].map(([x, y], tick) => ({ tick, x, y, radiusDeg: 0.6 }));
  const w = core.analyzeAimPath(wobble, { tickSeconds: TS, killTick: 10 });
  assert.ok(w.yCorrections >= 1);
  assert.equal(w.xCorrections, 0);
  assert.equal(core.analyzeAimPath([], {}).valid, false);
  assert.equal(core.analyzeAimPath([{ tick: 0, x: 1, y: 0, radiusDeg: 0.5 }], {}).valid, true);
});

test("core: trail downsampling keeps endpoints and millisecond timing relative to kill", () => {
  const samples = [];
  for (let tick = 100; tick <= 200; tick++) samples.push({ tick, x: 10 - tick * 0.1, y: Math.sin(tick / 10), radiusDeg: 0.5 });
  const trail = core.downsampleTrail(samples, { tickSeconds: TS, killTick: 200, startTick: 150, maxPoints: 12 });
  assert.ok(trail.length <= 12 && trail.length >= 2);
  assert.equal(trail[trail.length - 1][0], 0);
  assert.ok(trail[0][0] < -300 && trail[0][0] > -400);
  for (let i = 1; i < trail.length; i++) assert.ok(trail[i][0] > trail[i - 1][0]);
  assert.equal(core.downsampleTrail([], {}).length, 0);
});

test("core: round summary separates spares, miss directions, noise and kill paths", () => {
  const shots = [
    { kind: "hit", tick: 10, h: 0.1, v: 0.1, total: 0.14, aimH: 0.1, aimV: 0.1, aimTotal: 0.14, aimCenterH: 0.2, aimCenterV: -0.1, aimCenterTotal: 0.2236, shotCenterH: 0.1, shotCenterV: 0.1, shotCenterTotal: 0.14, direction: "hit", aimDirection: "above-right", targetId: 1, targetBorn: 1, isFirstShot: true, isFirstHit: true, targetSeenTick: 0, targetMoving: false, recoilSpreadDeg: 0.2, spreadDeg: 0.25, hitPart: "body", killShot: true },
    { kind: "miss", tick: 20, h: 1.2, v: 0.1, total: 1.204, direction: "right", aimH: 1.3, aimV: 0.0, aimTotal: 1.3, aimCenterH: 1.4, aimCenterV: 0.1, aimCenterTotal: 1.4036, shotCenterH: 1.3, shotCenterV: 0.1, shotCenterTotal: 1.304, aimDirection: "right", targetId: 2, targetBorn: 2, isFirstShot: true, targetSeenTick: 12, targetMoving: false, recoilSpreadDeg: 0.1, spreadDeg: 0.25 },
    { kind: "miss", tick: 25, h: 0.1, v: 2.0, total: 2.002, direction: "above", aimH: 0.0, aimV: 1.9, aimTotal: 1.9, aimDirection: "above", targetId: 2, targetBorn: 2, isFirstShot: false, targetSeenTick: 12, targetMoving: true, targetSpeedMps: 3.2, targetAngularSpeedDegPerSec: 12, leadLagDeg: 0.4, crossTrackDeg: 1.9, motionClass: "crossing", recoilSpreadDeg: 2.4, spreadDeg: 1.0 },
    { kind: "miss", tick: 30, h: -1.0, v: -1.0, total: 1.414, direction: "below-left", aimH: -0.9, aimV: -0.8, aimTotal: 1.2, aimDirection: "below-left", targetId: 2, targetBorn: 2, isFirstShot: false, targetSeenTick: 12, targetMoving: true, targetSpeedMps: 3.1, targetAngularSpeedDegPerSec: 11, leadLagDeg: -1.2, crossTrackDeg: -0.8, motionClass: "behind", recoilSpreadDeg: 0.4, spreadDeg: 0.25 },
    { kind: "hit", tick: 40, h: 0.2, v: -0.1, total: 0.22, aimH: 0.2, aimV: -0.1, aimTotal: 0.22, direction: "hit", aimDirection: "below-right", targetId: 2, targetBorn: 2, isFirstShot: false, isFirstHit: true, targetSeenTick: 12, targetMoving: true, targetSpeedMps: 3.0, targetAngularSpeedDegPerSec: 10, leadLagDeg: 0.3, crossTrackDeg: 0.1, motionClass: "ahead", recoilSpreadDeg: 1.5, spreadDeg: 1.0, hitPart: "head", killShot: true },
    { kind: "spare", tick: 50, spareReason: "after-kill", h: 0.1, v: 0.1, total: 0.14, aimH: 0.1, aimV: 0.1, aimTotal: 0.14, direction: "above-right", aimDirection: "above-right", targetId: 1, targetBorn: 1, isFirstShot: false, targetMoving: false },
    { kind: "spare", tick: 60, spareReason: "no-target", targetId: null, isFirstShot: false, targetMoving: null },
  ];
  const approach = { valid: true, durationMs: 400, pathDeg: 12, straightnessPct: 85, corrections: 2, xCorrections: 1, yCorrections: 1, overshootDeg: 0.8, undershootDeg: 0, stop: "on", finalErrorDeg: 0.2, settleMs: 90, peakSpeedDegPerSec: 600, meanSpeedDegPerSec: 30, targetRadiusDeg: 5, entryDirection: "left", startErrorDeg: 12 };
  const kills = [
    { shots: 1, timeToKillMs: 0, acquisitionMs: 500, timeToFirstHitMs: 180, firstShotToFirstHitMs: 0, firstHitToKillMs: 0, seenToFirstShotMs: 180, firstSeenErrorDeg: 2.5, preAimHoldMs: 150, recoilHeavyShots: 0, blindedShots: 0, firstShotKill: true, headshot: false, targetMoving: false, targetSpeedMps: 0, approach },
    { shots: 3, timeToKillMs: 420, acquisitionMs: 800, timeToFirstHitMs: 520, firstShotToFirstHitMs: 320, firstHitToKillMs: 200, seenToFirstShotMs: 200, firstSeenErrorDeg: 0.5, preAimHoldMs: 0, recoilHeavyShots: 1, blindedShots: 0, firstShotKill: false, headshot: true, targetMoving: true, targetSpeedMps: 3.0, approach: { ...approach, stop: "over", corrections: 1, straightnessPct: 70, settleMs: null } },
  ];
  const targets = [
    { firstSeenTick: 0, firstShotTick: 10, firstHitTick: 10, killTick: 10, seenToFirstShotMs: 78.1, timeToFirstHitMs: 78.1, firstSeenErrorDeg: 2.0 },
    { firstSeenTick: 12, firstShotTick: 20, firstHitTick: 40, killTick: 40, seenToFirstShotMs: 62.5, timeToFirstHitMs: 218.8, firstSeenErrorDeg: 4.0 },
    { firstSeenTick: 50, firstShotTick: null, firstHitTick: null, killTick: null, seenToFirstShotMs: null, timeToFirstHitMs: null, firstSeenErrorDeg: 6.0 },
  ];
  const sum = core.summarizeRound({ shots, kills, targets });
  assert.equal(sum.shots.total, 7);
  assert.equal(sum.shots.hits, 2);
  assert.equal(sum.shots.misses, 3);
  assert.equal(sum.shots.spares, 2);
  assert.equal(sum.shots.spareAfterKill, 1);
  assert.equal(sum.shots.spareNoTarget, 1);
  assert.equal(sum.shots.effectiveShots, 5);
  assert.equal(sum.shots.accuracyPct, 40); // 2 hits / (2 hits + 3 misses); spares excluded
  assert.equal(sum.rawAccuracyPct, 28.57); // 2 / 7
  assert.equal(sum.shots.headshots, 1);
  close(sum.shots.headshotPct, 50, 0.1);
  assert.equal(sum.directions.count, 3);
  assert.deepEqual({ right: sum.directions.counts.right, above: sum.directions.counts.above, "below-left": sum.directions.counts["below-left"] }, { right: 1, above: 1, "below-left": 1 });
  assert.equal(sum.directions.axes.diagonals, 1);
  assert.equal(sum.directions.axes.below, 1);
  assert.equal(sum.aimDirections.count, 3);
  close(sum.bias.bullet.meanH, (1.2 + 0.1 - 1.0) / 3, 0.01);
  assert.equal(sum.shots.firstShots, 2);
  assert.equal(sum.shots.firstHits, 1);
  assert.equal(sum.firstShotDirections.counts.right, 1);
  assert.equal(sum.cleanAimDirections.count, 1); // the low-recoil first-shot right miss
  assert.equal(sum.cleanAimDirections.counts.right, 1);
  // True aim excludes moving-target misses and recoil-heavy shots; crosshair aim is used, not bullet ray.
  assert.equal(sum.shots.trueAimShots, 2);
  assert.equal(sum.shots.trueAimHits, 1);
  assert.equal(sum.shots.trueAimMisses, 1);
  assert.equal(sum.shots.trueAimAccuracyPct, 50);
  assert.equal(sum.shots.recoilHeavyShots, 2);
  assert.equal(sum.shots.recoilHeavyMisses, 1);
  assert.equal(sum.trueAimDirections.count, 1);
  assert.equal(sum.trueAimDirections.counts.right, 1);
  close(sum.bias.trueAim.meanH, 1.3, 0.001);
  assert.equal(sum.noise.trueAimMisses, 1);
  assert.equal(sum.noise.recoilHeavyMisses, 1);
  assert.equal(sum.noise.movingTargetMisses, 2);
  // Moving-target lead/lag decomposition: behind/ahead/cross-track instead of static aim error.
  assert.equal(sum.moving.shots, 3);
  assert.equal(sum.moving.hits, 1);
  assert.equal(sum.moving.misses, 2);
  assert.equal(sum.moving.behind, 1);
  assert.equal(sum.moving.ahead, 0);
  assert.equal(sum.moving.crossing, 1);
  close(sum.moving.meanLeadLagDeg, -0.4, 0.001);
  close(sum.moving.meanAbsLeadLagDeg, 0.8, 0.001);
  close(sum.moving.meanCrossTrackDeg, 0.55, 0.001);
  close(sum.moving.meanAbsCrossTrackDeg, 1.35, 0.001);
  close(sum.moving.hitMeanAbsLeadLagDeg, 0.3, 0.001);
  close(sum.moving.meanTargetAngularSpeedDegPerSec, 11, 0.001);
  // Centre-relative aim precision works on hits too (not only surface misses) for true-aim shots.
  assert.equal(sum.trueAimPrecision.shots, 2);
  assert.equal(sum.trueAimPrecision.hits, 1);
  assert.equal(sum.trueAimPrecision.misses, 1);
  close(sum.trueAimPrecision.meanTotalDeg, 0.814, 0.002);
  close(sum.trueAimPrecision.medianTotalDeg, 0.814, 0.002);
  close(sum.trueAimPrecision.meanAbsH, 0.8, 0.001);
  close(sum.trueAimPrecision.meanAbsV, 0.1, 0.001);
  close(sum.trueAimPrecision.meanH, 0.8, 0.001);
  close(sum.trueAimPrecision.meanV, 0, 0.001);
  assert.equal(sum.trueAimPrecision.firstShotShots, 2);
  close(sum.trueAimPrecision.firstShotMeanTotalDeg, 0.814, 0.002);
  close(sum.shots.trueAimCenterMeanTotal, 0.814, 0.002);
  close(sum.shots.trueAimCenterBiasH, 0.8, 0.001);
  assert.equal(sum.shots.movingMisses, 2);
  assert.equal(sum.shots.stillMisses, 1);
  assert.equal(sum.byTarget.length, 2);
  const t2 = sum.byTarget.find((t) => t.targetId === 2);
  assert.equal(t2.shots, 4); assert.equal(t2.hits, 1); assert.equal(t2.misses, 3); assert.equal(t2.headshots, 1);
  assert.equal(t2.seenTick, 12); assert.equal(t2.firstShotTick, 20); assert.equal(t2.firstHitTick, 40);
  close(t2.seenToFirstShotMs, 62.5, 0.1);
  close(t2.timeToFirstHitMs, 218.8, 0.1);
  close(t2.firstShotToFirstHitMs, 156.3, 0.1);
  const t1 = sum.byTarget.find((t) => t.targetId === 1);
  assert.equal(t1.spares, 1);
  assert.equal(t1.seenTick, 0); assert.equal(t1.firstHitTick, 10);
  close(t1.timeToFirstHitMs, 78.1, 0.1);
  assert.equal(sum.kills.count, 2);
  assert.equal(sum.kills.firstShotKills, 1);
  assert.equal(sum.kills.overshootCount, 1);
  assert.equal(sum.kills.onTargetCount, 1);
  assert.equal(sum.kills.totalCorrections, 3);
  assert.equal(sum.kills.avgShotsToKill, 2);
  assert.equal(sum.kills.avgStraightnessPct, 77.5);
  assert.equal(sum.kills.movingTargetKills, 1);
  // Timing aggregates: seen -> first hit -> kill, separate from spray/moving kills.
  close(sum.kills.avgTimeToFirstHitMs, 350, 0.1);
  close(sum.kills.avgFirstHitToKillMs, 100, 0.1);
  close(sum.kills.avgFirstShotToFirstHitMs, 160, 0.1);
  close(sum.kills.avgSeenToFirstShotMs, 190, 0.1);
  // First-seen error (crosshair-to-target angle at sight) and pre-aim hold (quiet time before moving).
  close(sum.kills.avgFirstSeenErrorDeg, 1.5, 0.001);
  assert.equal(sum.kills.preAimHoldKills, 1);
  close(sum.kills.avgPreAimHoldMs, 150, 0.1);
  assert.equal(sum.kills.trueAim.count, 1);
  close(sum.kills.trueAim.avgTimeToFirstHitMs, 180, 0.1);
  close(sum.kills.trueAim.avgFirstHitToKillMs, 0, 0.1);
  close(sum.kills.trueAim.avgFirstSeenErrorDeg, 2.5, 0.001);
  assert.equal(sum.kills.trueAim.preAimHoldKills, 1);
  close(sum.kills.trueAim.avgPreAimHoldMs, 150, 0.1);
  assert.equal(sum.kills.trueAim.avgStraightnessPct, 85);
  assert.equal(sum.kills.trueAim.totalCorrections, 2);
  assert.equal(sum.kills.excludedMoving, 1);
  assert.equal(sum.kills.excludedRecoilHeavy, 1);
  // Engagement coverage includes visible enemies that were never hit or killed.
  assert.equal(sum.engagements.seen, 3);
  assert.equal(sum.engagements.hit, 2);
  assert.equal(sum.engagements.killed, 2);
  assert.equal(sum.engagements.unhit, 1);
  assert.equal(sum.engagements.unkilled, 1);
  close(sum.engagements.hitPct, 66.67, 0.01);
  close(sum.engagements.killPct, 66.67, 0.01);
  close(sum.engagements.avgTimeToFirstShotMs, 70.3, 0.1);
  close(sum.engagements.avgTimeToFirstHitMs, 148.5, 0.1);
  close(sum.engagements.avgFirstSeenErrorDeg, 4.0, 0.001);
  assert.equal(sum.engagements.firstSeenErrorSamples, 3);
});

test("core: session creation, compaction and storage limits", () => {
  const analysis = {
    version: 1, enabled: true, tickSeconds: TS, meta: { name: "Test Drill", weapon: "vandal", scoring: "clicking" },
    weapon: "vandal", scoring: "clicking", durationSec: 6,
    shots: [
      { index: 0, tick: 10, timeSec: 0.078125, kind: "hit", hit: true, spare: false, spareReason: null, targetId: 1, targetKey: "1:1", isFirstShot: true, h: 0.123456, v: null, total: 0.123456, direction: "hit", aimH: 0.1, aimV: 0.05, aimTotal: 0.1118, aimDirection: "below-right", killShot: true, killId: 1, targetMoving: false, blinded: false, recoilSpreadDeg: 0.2, spreadDeg: 0.25 },
      { index: 1, tick: 30, timeSec: 0.234375, kind: "spare", hit: false, spare: true, spareReason: "after-kill", targetId: 1, targetKey: "1:1", isFirstShot: false, h: 0.1, v: 0.1, total: 0.14, direction: "above-right", aimH: 0.1, aimV: 0.1, aimTotal: 0.14, aimDirection: "above-right", afterKillMs: 156, targetMoving: false, blinded: false },
    ],
    kills: [{ id: 1, actorId: 1, killTick: 10, timeSec: 0.078, shots: 1, firstShotKill: true, headshot: false, approach: { valid: true, corrections: 0, stop: "on" }, trail: [[0, 0, 0, 1]] }],
  };
  const detail = { at: 1700000000000, args: [{ duration: 6, shots: 2, hits: 1, score: 100, accuracy: 50 }, { endReason: "duration", kills: [{ id: 1 }], targetsKilled: 1, targetsTotal: 1 }, null, null, { lives: [], shotAnalysis: analysis }] };
  const session = core.createSessionFromRound(detail, { id: "sa-test", at: detail.at });
  assert.equal(session.name, "Test Drill");
  assert.equal(session.weapon, "vandal");
  assert.equal(session.summary.shots.accuracyPct, 100); // the only non-spare shot hit
  assert.equal(session.summary.shots.rawAccuracyPct, 50);
  assert.equal(session.summary.shots.spares, 1);
  assert.equal(session.result.accuracy, 50);
  assert.equal(session.outcome.killCount, 1);
  assert.equal(session.analysis.shots[0].h, 0.1235); // rounded to 4 decimals
  assert.equal("v" in session.analysis.shots[0], false); // null fields dropped

  // Legacy payload without shotAnalysis still creates a session.
  const legacy = core.createSessionFromRound({ at: 1700000001000, args: [{ duration: 6, shots: 4, hits: 2 }, {}, null, null, { lives: [] }] });
  assert.equal(legacy.analysis, null);
  assert.equal(legacy.summary.shots.total, 0);

  // Store: newest first, dedupe by id, maxSessions and maxChars drop oldest.
  let store = core.normalizeStore(null);
  for (let i = 0; i < 5; i++) store = core.addSessionToStore(store, { id: `s${i}`, at: i, pad: "x".repeat(80) }, { maxSessions: 3, maxChars: 100000 }).store;
  assert.deepEqual(store.sessions.map((s) => s.id), ["s4", "s3", "s2"]);
  assert.equal(store.dropped, 2);
  const dup = core.addSessionToStore(store, { id: "s3", at: 9, pad: "y" }, { maxSessions: 3, maxChars: 100000 });
  assert.equal(dup.added, false);
  assert.deepEqual(dup.store.sessions.map((s) => s.id), ["s3", "s4", "s2"]);
  const small = core.addSessionToStore(store, { id: "big", at: 10, pad: "z".repeat(12000) }, { maxSessions: 10, maxChars: 10000 });
  assert.deepEqual(small.store.sessions.map((s) => s.id), ["big"]); // older sessions dropped to fit the quota
  assert.ok(small.dropped >= 3);
  assert.equal(core.normalizeStore("{broken json").sessions.length, 0);
  assert.equal(core.normalizeStore(JSON.stringify(store)).sessions.length, store.sessions.length);
});

test("worker tracker: hits, spare after kill, four miss directions and per-kill paths", async () => {
  await import(pathToFileURL(path.join(root, "app/site/local/aim-shot-analysis.mjs")).href);
  const { createShotAnalysisTracker } = await import(pathToFileURL(path.join(root, "app/site/local/aim-shot-analysis.mjs")).href);
  const eye = { x: 0, y: 1.6, z: 0 };
  const templates = new Map([["t", { body: { shape: "humanoid", headSize: 1 } }]]);
  const actorsSpec = new Map();
  const actor = (id, born, x, z) => ({ id, bornTick: born, templateId: "t", alive: true, visible: true, position: { x, y: 0, z }, offset: { x: 0, y: 0, z: 0 }, behavior: {} });
  function hitboxes(a) {
    const px = a.position.x, pz = a.position.z;
    return [
      { zone: "head", bone: "Head", kind: "sphere", center: { x: px, y: 1.6, z: pz }, radius: 0.12, halfLength: 0, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
      { zone: "body", bone: "Spine2", kind: "capsule", center: { x: px, y: 1.15, z: pz }, radius: 0.25, halfLength: 0.35, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
      { zone: "legs", bone: "L_Hip", kind: "capsule", center: { x: px, y: 0.55, z: pz }, radius: 0.18, halfLength: 0.35, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
    ];
  }
  const ms = (a) => ({ x: a.position.x, y: 1.6, z: a.position.z });
  const tracker = createShotAnalysisTracker({
    tickSeconds: TS, weapon: { firingRatePerSecond: 9.75, pelletsPerShot: 1 }, rules: { weapon: "vandal", scoring: "clicking", duration: 6 },
    meta: { name: "Tracker Test", id: "t1", seed: 1 }, templates, ms, hitboxes, eye: () => eye,
  });
  const yawPitchTo = (p) => { const dx = p.x - eye.x, dy = p.y - eye.y, dz = p.z - eye.z, h = Math.hypot(dx, dz); return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, h) }; };
  const snap = (tick, actorList, look) => ({ tick, player: { ...look, position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, eye }, actors: actorList });
  const sampleActor = (a, tick, look) => {
    const c = ms(a), d = Math.hypot(c.x - eye.x, c.z - eye.z);
    const yp = yawPitchTo(c);
    if (tracker.wantsTrail(a)) tracker.sample(a, { yaw: yp.yaw, pitch: yp.pitch, radius: Math.atan2(0.12, d) }, tick);
  };
  const a = actor(1, 1, 0, -10);
  const lookA = yawPitchTo(ms(a)); // yaw 0, pitch 0
  // Seen + 30 aim samples, then one headshot kill at tick 31.
  tracker.observe(snap(0, [a], lookA), [{ kind: "spawn", tick: 0 }]);
  tracker.markSeen(1, 1, 0);
  for (let t = 0; t <= 30; t++) {
    // Move the aim error in from the left/top toward the target over the first 20 samples.
    const k = Math.max(0, 1 - t / 20), look = { yaw: lookA.yaw + 0.06 * k, pitch: lookA.pitch + 0.02 * k };
    tracker.observe(snap(t, [a], look), []);
    sampleActor(a, t, look);
  }
  const dirA = { x: 0, y: 0, z: -1 };
  tracker.observe(snap(31, [a], lookA), [
    { kind: "shot", tick: 31, origin: eye, direction: dirA, spreadDeg: 0, hitActorId: 1, hitPart: "head" },
    { kind: "kill", tick: 31, actorId: 1 },
  ]);
  // Tick 60: double-tap at the dead target, within the Vandal spare window (29 ticks = 0.227 s).
  tracker.observe(snap(60, [], lookA), [{ kind: "shot", tick: 60, origin: eye, direction: dirA, spreadDeg: 0, hitActorId: null }]);
  // Tick 70: second bot spawns to the right; the player keeps aiming at the old spot (spare window still open).
  const b = actor(2, 70, 2, -60);
  const lookB = yawPitchTo(ms(b));
  tracker.observe(snap(70, [b], lookA), [{ kind: "spawn", tick: 70 }]);
  tracker.markSeen(2, 70, 70);
  // Ticks 70..99: acquire B, then four deliberate misses right/above/left/below at 2 degrees.
  for (let t = 70; t <= 99; t++) {
    const look = { yaw: lookB.yaw, pitch: lookB.pitch };
    tracker.observe(snap(t, [b], look), []);
    sampleActor(b, t, look);
  }
  const misses = [
    ["right", { yaw: lookB.yaw - 2 / RAD, pitch: lookB.pitch }],
    ["above", { yaw: lookB.yaw, pitch: lookB.pitch + 2 / RAD }],
    ["left", { yaw: lookB.yaw + 2 / RAD, pitch: lookB.pitch }],
    ["below", { yaw: lookB.yaw, pitch: lookB.pitch - 2 / RAD }],
  ];
  let t = 100;
  for (const [name, look] of misses) {
    const dir = core.directionFromYawPitch(look.yaw, look.pitch);
    tracker.observe(snap(t, [b], look), [{ kind: "shot", tick: t, origin: eye, direction: dir, spreadDeg: 0, hitActorId: null }]);
    sampleActor(b, t, look);
    t += 1;
  }
  // Kill B at tick 110.
  const dirB = core.vnorm({ x: ms(b).x - eye.x, y: ms(b).y - eye.y, z: ms(b).z - eye.z });
  tracker.observe(snap(110, [b], lookB), [
    { kind: "shot", tick: 110, origin: eye, direction: dirB, spreadDeg: 0, hitActorId: 2, hitPart: "head" },
    { kind: "kill", tick: 110, actorId: 2 },
  ]);
  const res = tracker.result();
  assert.equal(res.error, undefined, res.error);
  assert.equal(res.meta.name, "Tracker Test");
  assert.equal(res.shots.length, 7);
  assert.deepEqual(res.summary.shots && {
    total: res.summary.shots.total, hits: res.summary.shots.hits, misses: res.summary.shots.misses,
    spares: res.summary.shots.spares, spareAfterKill: res.summary.shots.spareAfterKill, effectiveShots: res.summary.shots.effectiveShots,
    accuracyPct: res.summary.shots.accuracyPct, rawAccuracyPct: res.summary.shots.rawAccuracyPct,
  }, { total: 7, hits: 2, misses: 4, spares: 1, spareAfterKill: 1, effectiveShots: 6, accuracyPct: 33.33, rawAccuracyPct: 28.57 });
  const spareShot = res.shots[1];
  assert.equal(spareShot.kind, "spare");
  assert.equal(spareShot.spareReason, "after-kill");
  assert.equal(spareShot.targetId, 1);
  assert.equal(spareShot.afterKillMs, 227);
  const missShots = res.shots.filter((s) => s.kind === "miss");
  assert.deepEqual(missShots.map((s) => s.direction), ["right", "above", "left", "below"]);
  for (const s of missShots) {
    assert.equal(s.targetId, 2);
    // Offsets are measured from the nearest enemy surface, so the huge body/legs silhouette
    // shrinks the angular clearance (e.g. a 2 degree drop from the head reaches the legs).
    if (s.direction === "right" || s.direction === "left") {
      assert.ok(Math.abs(s.h) > 1.2, `${s.direction} horizontal offset ${s.h}`);
      assert.ok(Math.abs(s.h) > Math.abs(s.v) * 4, `${s.direction} stays an axis miss`);
      assert.ok((s.direction === "right") === (s.h > 0));
    } else {
      assert.ok(Math.abs(s.v) > 0.4, `${s.direction} vertical offset ${s.v}`);
      assert.ok(Math.abs(s.v) > Math.abs(s.h) * 4, `${s.direction} stays an axis miss`);
      assert.ok((s.direction === "above") === (s.v > 0));
    }
    assert.ok(s.gapDeg > 0.3, "a 2 degree miss must have positive edge clearance");
    close(s.gapDeg, s.total, 0.01);
  }
  assert.ok(missShots[0].h > 0 && missShots[0].aimH > 0);
  assert.equal(res.kills.length, 2);
  assert.equal(res.kills[0].actorId, 1);
  assert.equal(res.kills[0].firstShotKill, true);
  assert.equal(res.kills[0].shots, 1);
  assert.equal(res.kills[0].headshot, true);
  assert.equal(res.kills[0].firstSeenTick, 0);
  assert.equal(res.kills[0].firstSeenSource, "sight");
  assert.equal(res.kills[0].firstHitTick, 31);
  close(res.kills[0].timeToFirstHitMs, 242.2, 0.1);
  close(res.kills[0].firstHitToKillMs, 0, 0.1);
  close(res.kills[0].firstShotToFirstHitMs, 0, 0.1);
  // First-seen error is captured from the trail at first sight; kill A starts moving immediately (no hold).
  assert.ok(res.kills[0].firstSeenErrorDeg > 3 && res.kills[0].firstSeenErrorDeg < 4, "kill A first-seen error " + res.kills[0].firstSeenErrorDeg);
  assert.equal(res.kills[0].preAimHoldMs, 0);
  assert.equal(res.kills[0].sprayAffected, false);
  assert.equal(res.kills[0].trueAimEligible, true);
  assert.ok(res.kills[0].trail.length >= 2);
  assert.ok(res.kills[0].approach.valid);
  assert.ok(res.kills[0].approach.pathDeg > 1);
  assert.ok(res.kills[0].approach.targetRadiusDeg > 1); // whole enemy silhouette, not just the head
  assert.equal(res.kills[1].actorId, 2);
  assert.equal(res.kills[1].firstShotKill, false);
  assert.equal(res.kills[1].shots, 5); // 4 misses + 1 hit
  assert.equal(res.kills[1].misses, 4);
  assert.equal(res.kills[1].firstSeenTick, 70);
  assert.equal(res.kills[1].firstShotTick, 100);
  assert.equal(res.kills[1].firstHitTick, 110);
  close(res.kills[1].seenToFirstShotMs, 234.4, 0.1);
  close(res.kills[1].timeToFirstHitMs, 312.5, 0.1);
  close(res.kills[1].firstShotToFirstHitMs, 78.1, 0.1);
  close(res.kills[1].firstHitToKillMs, 0, 0.1);
  // Kill B was aimed at the spawn point for 29 quiet ticks before the misses (pre-aim hold).
  assert.ok(res.kills[1].firstSeenErrorDeg != null && res.kills[1].firstSeenErrorDeg < 0.05, "kill B first-seen error " + res.kills[1].firstSeenErrorDeg);
  close(res.kills[1].preAimHoldMs, 29 * TS * 1000, 0.2);
  assert.equal(res.kills[1].trueAimEligible, true);
  // Every enemy life carries first-seen / first-hit / kill timing (not only kills).
  assert.equal(res.targets.length, 2);
  const target1 = res.targets.find((t) => t.actorId === 1), target2 = res.targets.find((t) => t.actorId === 2);
  assert.equal(target1.firstSeenTick, 0); assert.equal(target1.firstHitTick, 31); assert.equal(target1.killTick, 31);
  assert.equal(target2.firstSeenTick, 70); assert.equal(target2.firstHitTick, 110); assert.equal(target2.killTick, 110);
  // Every target life carries the crosshair-to-target angle at first sight (not only kills).
  assert.ok(target1.firstSeenErrorDeg > 3 && target1.firstSeenErrorDeg < 4, "target1 firstSeenErrorDeg " + target1.firstSeenErrorDeg);
  assert.ok(target2.firstSeenErrorDeg != null && target2.firstSeenErrorDeg < 0.05, "target2 firstSeenErrorDeg " + target2.firstSeenErrorDeg);
  close(target1.firstSeenErrorDeg, res.kills[0].firstSeenErrorDeg, 0.001);
  const eng = res.summary.engagements;
  assert.equal(eng.seen, 2); assert.equal(eng.hit, 2); assert.equal(eng.killed, 2);
  assert.equal(eng.unhit, 0); assert.equal(eng.unkilled, 0);
  assert.equal(eng.firstSeenErrorSamples, 2);
  assert.ok(eng.avgFirstSeenErrorDeg > 1.5 && eng.avgFirstSeenErrorDeg < 2.2);
  close(target2.timeToFirstHitMs, 312.5, 0.1);
  close(res.summary.kills.avgTimeToFirstHitMs, 277.4, 0.1);
  assert.equal(res.summary.kills.trueAim.count, 2);
  assert.ok(res.kills[1].approach.valid);
  assert.ok("corrections" in res.kills[1].approach);
  assert.equal(res.summary.directions.counts.right, 1);
  assert.equal(res.summary.directions.counts.above, 1);
  assert.equal(res.summary.directions.counts.left, 1);
  assert.equal(res.summary.directions.counts.below, 1);
  assert.equal(res.summary.kills.count, 2);
});

test("worker tracker: spray recoil and moving targets are excluded from true-aim error", async () => {
  const { createShotAnalysisTracker } = await import(pathToFileURL(path.join(root, "app/site/local/aim-shot-analysis.mjs")).href);
  const eye = { x: 0, y: 1.6, z: 0 };
  const templates = new Map([["t", { body: { shape: "humanoid", headSize: 1 } }]]);
  const actor = (id, born, x, z) => ({ id, bornTick: born, templateId: "t", alive: true, visible: true, position: { x, y: 0, z }, offset: { x: 0, y: 0, z: 0 }, behavior: {} });
  function hitboxes(a) {
    const px = a.position.x, pz = a.position.z;
    return [
      { zone: "head", bone: "Head", kind: "sphere", center: { x: px, y: 1.6, z: pz }, radius: 0.12, halfLength: 0, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
      { zone: "body", bone: "Spine2", kind: "capsule", center: { x: px, y: 1.15, z: pz }, radius: 0.25, halfLength: 0.35, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
      { zone: "legs", bone: "L_Hip", kind: "capsule", center: { x: px, y: 0.55, z: pz }, radius: 0.18, halfLength: 0.35, half: { x: 0, y: 0, z: 0 }, q: [0, 0, 0, 1] },
    ];
  }
  const ms = (a) => ({ x: a.position.x, y: 1.6, z: a.position.z });
  const tracker = createShotAnalysisTracker({
    tickSeconds: TS, weapon: { firingRatePerSecond: 9.75, pelletsPerShot: 1 }, rules: { weapon: "vandal", scoring: "clicking", duration: 6 },
    meta: { name: "True Aim Test", id: "t2", seed: 2 }, templates, ms, hitboxes, eye: () => eye,
  });
  const yawPitchTo = (p) => { const dx = p.x - eye.x, dy = p.y - eye.y, dz = p.z - eye.z, h = Math.hypot(dx, dz); return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, h) }; };
  const snap = (tick, actorList, look) => ({ tick, player: { ...look, position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, eye }, actors: actorList });
  // A: still target. Seen at tick 0; recoil-offset miss at tick 4; first hit at tick 8; killing hit at tick 12.
  const a = actor(3, 1, 0, -10);
  const lookA = yawPitchTo(ms(a));
  tracker.observe(snap(0, [a], lookA), [{ kind: "spawn", tick: 0 }]);
  tracker.markSeen(3, 1, 0);
  const dirCenterA = core.directionFromYawPitch(lookA.yaw, lookA.pitch);
  for (let t = 1; t <= 12; t++) tracker.observe(snap(t, [a], lookA), []);
  const dirRecoil = core.directionFromYawPitch(lookA.yaw - 1.5 / RAD, lookA.pitch); // 1.5 deg spray offset from crosshair
  tracker.observe(snap(4, [a], lookA), [{ kind: "shot", tick: 4, origin: eye, direction: dirRecoil, spreadDeg: 0, hitActorId: null }]);
  tracker.observe(snap(8, [a], lookA), [{ kind: "shot", tick: 8, origin: eye, direction: dirCenterA, spreadDeg: 0, hitActorId: 3, hitPart: "body" }]);
  tracker.observe(snap(12, [a], lookA), [
    { kind: "shot", tick: 12, origin: eye, direction: dirCenterA, spreadDeg: 0, hitActorId: 3, hitPart: "body" },
    { kind: "kill", tick: 12, actorId: 3 },
  ]);
  // B: strafing target (moving > 0.35 m/s), spawned after A's spare window expired.
  // Seen at BT; behind/ahead misses at BT+2/BT+3; first hit BT+6; kill BT+8.
  const BT = 80;
  const bAt = (tick) => actor(4, BT, (tick - BT) * 0.01, -12);
  tracker.observe(snap(BT, [bAt(BT)], yawPitchTo(ms(bAt(BT)))), [{ kind: "spawn", tick: BT }]);
  tracker.markSeen(4, BT, BT);
  for (let t = BT + 1; t <= BT + 8; t++) {
    const b = bAt(t), look = yawPitchTo(ms(b));
    const events = [];
    let aimLook = look;
    if (t === BT + 2) { aimLook = yawPitchTo({ x: b.position.x - 0.4, y: 1.6, z: b.position.z }); const d = core.directionFromYawPitch(aimLook.yaw, aimLook.pitch); events.push({ kind: "shot", tick: t, origin: eye, direction: d, spreadDeg: 0, hitActorId: null }); }
    if (t === BT + 3) { aimLook = yawPitchTo({ x: b.position.x + 0.4, y: 1.6, z: b.position.z }); const d = core.directionFromYawPitch(aimLook.yaw, aimLook.pitch); events.push({ kind: "shot", tick: t, origin: eye, direction: d, spreadDeg: 0, hitActorId: null }); }
    if (t === BT + 6) { const d = core.directionFromYawPitch(look.yaw, look.pitch); events.push({ kind: "shot", tick: t, origin: eye, direction: d, spreadDeg: 0, hitActorId: 4, hitPart: "body" }); }
    if (t === BT + 8) { const d = core.directionFromYawPitch(look.yaw, look.pitch); events.push({ kind: "shot", tick: t, origin: eye, direction: d, spreadDeg: 0, hitActorId: 4, hitPart: "body" }, { kind: "kill", tick: t, actorId: 4 }); }
    tracker.observe(snap(t, [b], aimLook), events);
  }
  const res = tracker.result();
  assert.equal(res.error, undefined, res.error);
  const killA = res.kills.find((k) => k.actorId === 3), killB = res.kills.find((k) => k.actorId === 4);
  assert.ok(killA && killB);
  assert.equal(killA.firstSeenTick, 0);
  assert.equal(killA.firstShotTick, 4);
  assert.equal(killA.firstHitTick, 8);
  close(killA.timeToFirstHitMs, 8 * TS * 1000, 0.1); // seen -> first hit
  close(killA.firstShotToFirstHitMs, 4 * TS * 1000, 0.1); // first shot -> first hit
  close(killA.firstHitToKillMs, 4 * TS * 1000, 0.1); // first hit -> kill
  assert.equal(killA.recoilHeavyShots, 1);
  assert.equal(killA.sprayAffected, true);
  assert.equal(killA.trueAimEligible, false);
  assert.equal(killA.targetMoving, false);
  assert.equal(killB.targetMoving, true);
  assert.equal(killB.trueAimEligible, false);
  assert.equal(killB.firstSeenTick, BT);
  assert.equal(killB.firstShotTick, BT + 2);
  assert.equal(killB.firstHitTick, BT + 6);
  close(killB.timeToFirstHitMs, 6 * TS * 1000, 0.1);
  close(killB.firstShotToFirstHitMs, 4 * TS * 1000, 0.1);
  close(killB.firstHitToKillMs, 2 * TS * 1000, 0.1);
  // Moving-target misses decompose into behind/ahead of the strafing target, not static aim error.
  const bMisses = res.shots.filter((s) => s.kind === "miss" && s.targetId === 4);
  assert.equal(bMisses.length, 2);
  assert.deepEqual(bMisses.map((s) => s.motionClass), ["behind", "ahead"]);
  assert.ok(bMisses[0].leadLagDeg < -0.5 && bMisses[0].crossTrackDeg != null);
  assert.ok(bMisses[1].leadLagDeg > 0.5);
  assert.ok(bMisses.every((s) => s.targetMoving === true && s.trueAim === false && s.targetAngularSpeedDegPerSec > 1));
  assert.ok(bMisses.every((s) => Number.isFinite(s.aimCenterH) && Number.isFinite(s.aimCenterV) && Number.isFinite(s.aimCenterTotal) && s.aimCenterTotal > 1));
  assert.ok(res.shots.filter((s) => s.kind === "hit").every((s) => Number.isFinite(s.aimCenterTotal) && Number.isFinite(s.shotCenterTotal)));
  assert.equal(res.summary.trueAimPrecision.shots, 2); // the two clean hits on the still target
  assert.ok(res.summary.trueAimPrecision.meanTotalDeg <= 0.05);
  // The only miss is the 1.5 deg spray shot on A: never true aim.
  const miss = res.shots.find((s) => s.kind === "miss");
  assert.equal(miss.recoilHeavy, true);
  assert.equal(miss.trueAim, false);
  assert.equal(res.summary.shots.recoilHeavyMisses, 1);
  assert.equal(res.summary.shots.trueAimMisses, 0);
  assert.equal(res.summary.trueAimDirections.count, 0);
  assert.equal(res.summary.shots.trueAimShots, 2); // the two clean hits on the still target
  assert.equal(res.summary.shots.movingShots, 4); // two misses + two hits on the moving target
  assert.equal(res.summary.shots.movingMisses, 2);
  assert.equal(res.summary.moving.shots, 4);
  assert.equal(res.summary.moving.misses, 2);
  assert.equal(res.summary.moving.hits, 2);
  assert.equal(res.summary.moving.behind, 1);
  assert.equal(res.summary.moving.ahead, 1);
  assert.equal(res.summary.moving.crossing, 0);
  assert.ok(res.summary.moving.meanAbsLeadLagDeg > 1);
  assert.equal(res.summary.kills.trueAim.count, 0);
  assert.equal(res.summary.kills.excludedMoving, 1);
  assert.equal(res.summary.kills.excludedRecoilHeavy, 1);
  const targetA = res.targets.find((t) => t.actorId === 3), targetB = res.targets.find((t) => t.actorId === 4);
  assert.equal(targetA.firstSeenTick, 0); assert.equal(targetA.firstHitTick, 8);
  assert.equal(targetB.firstSeenTick, BT);
  close(targetB.timeToFirstHitMs, 6 * TS * 1000, 0.1);
});
