/* Aim Analysis core (pure, deterministic, no DOM).
 * Shared by the game worker (app/site/local/aim-shot-analysis.mjs), the page panel
 * (app/aim-analysis.js) and Node tests.  It turns shot events + target geometry into
 * directional miss feedback, separates spare shots from real misses, and measures the
 * aim path to every kill.
 *
 * Conventions used everywhere in this file and in the UI:
 *   h > 0  shot/crosshair is to the RIGHT of the target reference point
 *   v > 0  shot/crosshair is ABOVE the target reference point
 *   x, y in aim trails are the crosshair error (+right, +above) in degrees
 *   ticks are 128 per second (VALORANT / openVaim simulation tick)
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.__aimAnalysisCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VERSION = 1;
  const STORAGE_KEY = "es-aim-analysis-v1";
  const TICK_SECONDS = 1 / 128;
  const RAD2DEG = 180 / Math.PI;
  const DEG2RAD = Math.PI / 180;
  const MAX_STORED_SESSIONS = 120;
  const MAX_STORE_CHARS = 4_600_000;
  const CLEAN_RECOIL_DEG = 0.75;    // crosshair vs bullet difference still treated as "clean aim"
  const ATTRIBUTION_LIMIT_DEG = 35; // farther than this from every live enemy = no-target
  const EPS = 1e-9;

  // Clockwise from the top row (screen convention: above = up, right = right).
  const DIRECTION_ORDER = Object.freeze([
    "above-left", "above", "above-right",
    "left", "center", "right",
    "below-left", "below", "below-right",
  ]);
  const DIRECTION_8 = Object.freeze(["right", "above-right", "above", "above-left", "left", "below-left", "below", "below-right"]);
  const DIRECTION_LABELS = Object.freeze({
    "center": "Center", "above": "Above", "below": "Below", "left": "Left", "right": "Right",
    "above-left": "Above left", "above-right": "Above right", "below-left": "Below left", "below-right": "Below right",
  });

  function clamp(value, lo, hi) { return value < lo ? lo : value > hi ? hi : value; }
  function roundTo(value, digits = 3) {
    if (!Number.isFinite(value)) return null;
    const f = 10 ** digits;
    const r = Math.round(value * f) / f;
    return Object.is(r, -0) ? 0 : r;
  }
  function wrapAngle(radians) { return Math.atan2(Math.sin(radians), Math.cos(radians)); }
  function wrapDeg(deg) { const d = ((deg + 180) % 360 + 360) % 360 - 180; return d === -180 ? 180 : d; }
  function mean(list) { return list.length ? list.reduce((a, b) => a + b, 0) / list.length : null; }
  function median(list) {
    if (!list.length) return null;
    const b = [...list].sort((a, b) => a - b);
    const m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }
  function pct(part, whole) { return whole > 0 ? roundTo((part / whole) * 100, 2) : 0; }

  // ---------- 3D helpers ----------
  const vsub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
  const vadd = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
  const vscale = (a, s) => ({ x: a.x * s, y: a.y * s, z: a.z * s });
  const vdot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const vcross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  const vlen = (a) => Math.hypot(a.x, a.y, a.z);
  function vnorm(a) {
    const l = vlen(a);
    return l > EPS ? { x: a.x / l, y: a.y / l, z: a.z / l } : { x: 0, y: 0, z: 0 };
  }

  // Same camera direction convention as the game: yaw 0 faces -Z, positive yaw turns left.
  function directionFromYawPitch(yaw, pitch) {
    const cp = Math.cos(pitch);
    return { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
  }

  // Angular offset of `direction` relative to the ray origin -> targetPoint.
  // h > 0: direction points to the right of the target; v > 0: above it.
  function offsetToPoint(origin, targetPoint, direction) {
    const target = vnorm(vsub(targetPoint, origin));
    const d = vnorm(direction);
    if (vlen(target) < 0.5 || vlen(d) < 0.5) return { h: 0, v: 0, total: 0 };
    let right = vcross(target, { x: 0, y: 1, z: 0 });
    if (vlen(right) < 1e-7) right = { x: 1, y: 0, z: 0 };
    right = vnorm(right);
    const up = vcross(right, target);
    const along = clamp(vdot(d, target), -1, 1);
    const h = Math.atan2(vdot(d, right), along) * RAD2DEG;
    const v = Math.atan2(vdot(d, up), along) * RAD2DEG;
    const total = Math.acos(along) * RAD2DEG;
    return { h, v, total };
  }

  // Soft 8-way sector classifier: 45 degree sectors centred on right (0 deg), above (90 deg), etc.
  function classifyDirection(h, v, deadband = 1e-4) {
    if (!Number.isFinite(h) || !Number.isFinite(v) || Math.hypot(h, v) < deadband) return "center";
    const deg = (Math.atan2(v, h) * RAD2DEG + 360) % 360;
    return DIRECTION_8[Math.round(deg / 45) % 8];
  }
  function directionLabel(direction) { return DIRECTION_LABELS[direction] || String(direction || "Center"); }
  function isDiagonal(direction) { return typeof direction === "string" && direction.includes("-"); }
  function oppositeDirection(direction) {
    const map = { above: "below", below: "above", left: "right", right: "left", "above-left": "below-right", "above-right": "below-left", "below-left": "above-right", "below-right": "above-left", center: "center" };
    return map[direction] || direction;
  }

  // Closest distance from a ray (origin + t*dir, t >= 0) to a point / segment.
  function distancePointRay(point, origin, dir) {
    const rel = vsub(point, origin);
    const t = Math.max(0, vdot(rel, dir));
    return vlen(vsub(rel, vscale(dir, t)));
  }
  function distanceRaySegment(origin, dir, a, b) {
    const u = vsub(b, a), w = vsub(origin, a);
    const aa = vdot(dir, dir), bb = vdot(dir, u), cc = vdot(u, u), dd = vdot(dir, w), ee = vdot(u, w);
    if (cc < 1e-10) return distancePointRay(a, origin, dir);
    const den = aa * cc - bb * bb;
    let sSeg = den > 1e-10 ? clamp((aa * ee - bb * dd) / den, 0, 1) : 0;
    let tRay = (bb * sSeg - dd) / (aa || EPS);
    if (tRay < 0) { tRay = 0; sSeg = clamp(ee / cc, 0, 1); }
    const p = vadd(a, vscale(u, sSeg)); // closest point on the capsule axis
    return distancePointRay(p, origin, dir);
  }

  // Spare-shot window after a kill.  Wide enough for a double-tap / short spray, scaled
  // by the weapon's fire rate so slow guns are not given a tiny window.
  function spareWindowSeconds(weaponOrRate) {
    const rate = typeof weaponOrRate === "number" ? weaponOrRate : Number(weaponOrRate?.firingRatePerSecond);
    const r = Number.isFinite(rate) && rate > 0 ? rate : 8;
    return clamp(4.5 / r, 0.45, 1.2);
  }

  // Pure spare decision, kept separate so the rule is easy to test and tune.
  function classifyMissOutcome(info) {
    const liveAvailable = info.liveAvailable === true;
    const liveAimDeg = Number.isFinite(info.liveAimDeg) ? info.liveAimDeg : Infinity;
    const liveCandidate = liveAvailable && liveAimDeg <= (info.attributionLimitDeg ?? ATTRIBUTION_LIMIT_DEG);
    const kill = info.recentKill || null;
    const sinceKillSec = kill && Number.isFinite(info.sinceKillSec) ? info.sinceKillSec : Infinity;
    const deadAimDeg = kill && Number.isFinite(info.deadAimDeg) ? info.deadAimDeg : Infinity;
    const radiusDeg = kill && Number.isFinite(kill.headRadiusDeg) ? kill.headRadiusDeg : 1;
    const windowSec = info.windowSec ?? 0.5;
    const deadNear = !!kill && deadAimDeg <= Math.max(2, radiusDeg * 2.2);
    const deadCloser = !!kill && liveCandidate && deadAimDeg + 1 < liveAimDeg;
    const recent = !!kill && sinceKillSec >= 0 && sinceKillSec <= windowSec;
    if (recent && (deadNear || deadCloser || !liveAvailable)) return { kind: "spare", spareReason: "after-kill", target: "dead" };
    if (!liveCandidate) return { kind: "spare", spareReason: "no-target", target: null };
    return { kind: "miss", spareReason: null, target: "live" };
  }

  // ---------- aim path analysis (per kill / per approach) ----------
  // Accepts samples {tick, x, y, radiusDeg} sorted by tick (x = +right error, y = +above error,
  // both in degrees relative to the target head point).  Returns timing, path efficiency,
  // overshoot/undershoot, settle time and readjustment (direction-change) counts.
  function analyzeAimPath(input, options = {}) {
    const tickSeconds = Number(options.tickSeconds) > 0 ? Number(options.tickSeconds) : TICK_SECONDS;
    const pts = [];
    for (const s of Array.isArray(input) ? input : []) {
      if (!s || !Number.isFinite(s.tick) || !Number.isFinite(s.x) || !Number.isFinite(s.y)) continue;
      if (pts.length && s.tick <= pts[pts.length - 1].tick) continue; // keep strictly increasing ticks
      pts.push({ tick: s.tick, x: s.x, y: s.y, r: Number.isFinite(s.radiusDeg) ? s.radiusDeg : 0 });
    }
    const empty = {
      valid: false, samples: 0, durationMs: 0, pathDeg: 0, netDeg: 0, straightness: 0, straightnessPct: 0,
      startErrorDeg: 0, finalErrorDeg: 0, minErrorDeg: 0, meanErrorDeg: 0,
      entryX: 0, entryY: 0, endX: 0, endY: 0, entryDirection: "center", targetRadiusDeg: 0,
      stop: "on", stopProjectionDeg: 0, overshootDeg: 0, overshootRatio: 0, undershootDeg: 0, undershootRatio: 0,
      corrections: 0, xCorrections: 0, yCorrections: 0, correctionAxis: "none",
      peakSpeedDegPerSec: 0, peakSpeedBeforeEndMs: 0, meanSpeedDegPerSec: 0,
      settleMs: null, firstOnTargetMs: null, timeWithinMs: 0,
    };
    if (!pts.length) return empty;
    if (pts.length === 1) {
      const only = pts[0], dist = Math.hypot(only.x, only.y), radius = only.r || options.radiusDeg || 0;
      return {
        ...empty, valid: true, samples: 1, startErrorDeg: roundTo(dist, 3), finalErrorDeg: roundTo(dist, 3), minErrorDeg: roundTo(dist, 3), meanErrorDeg: roundTo(dist, 3),
        entryX: roundTo(only.x, 3), entryY: roundTo(only.y, 3), endX: roundTo(only.x, 3), endY: roundTo(only.y, 3),
        entryDirection: classifyDirection(only.x, only.y), targetRadiusDeg: roundTo(radius, 3), stop: "on",
        settleMs: dist <= radius ? 0 : null, firstOnTargetMs: dist <= radius ? 0 : null, timeWithinMs: dist <= radius ? 0 : 0,
      };
    }
    const first = pts[0], last = pts[pts.length - 1];
    const killTick = Number.isFinite(options.killTick) ? Math.max(options.killTick, last.tick) : last.tick;
    const durationMs = (last.tick - first.tick) * tickSeconds * 1000;
    const spanToKillMs = (killTick - first.tick) * tickSeconds * 1000;
    const rValues = pts.map((p) => p.r).filter((r) => r > 0);
    const radius = median(rValues) ?? (Number(options.radiusDeg) > 0 ? Number(options.radiusDeg) : 0);
    const minTravel = Math.max(0.02, radius * 0.12);
    const minSpeed = Math.max(0.5, Number(options.minCorrectionSpeedDegPerSec) || 1.5);

    let pathDeg = 0;
    for (let i = 1; i < pts.length; i++) pathDeg += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    const startError = Math.hypot(first.x, first.y), endError = Math.hypot(last.x, last.y);
    const net = Math.hypot(last.x - first.x, last.y - first.y);
    const straightness = pathDeg > 0.02 ? clamp(net / pathDeg, 0, 1) : 1;

    // Direction of travel toward the target at path start (unit vector in error space).
    let ux = 0, uy = 0;
    if (startError > Math.max(0.02, radius * 0.25)) { ux = -first.x / startError; uy = -first.y / startError; }
    let maxProj = -Infinity, finalProj = 0;
    if (ux || uy) {
      for (const p of pts) maxProj = Math.max(maxProj, p.x * ux + p.y * uy);
      finalProj = last.x * ux + last.y * uy;
    }
    const overshootDeg = ux || uy ? Math.max(0, maxProj) : 0;
    const rForStop = radius > 0 ? radius : 0.001;
    const stop = !(ux || uy) ? "on" : finalProj > rForStop ? "over" : finalProj < -rForStop ? "under" : "on";
    const undershootDeg = stop === "under" ? Math.max(0, -finalProj) : 0;

    // Light smoothing for speed / correction detection (raw samples keep the real path).
    const sm = pts.map((p, i) => {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      return { tick: p.tick, x: (a.x + p.x + b.x) / 3, y: (a.y + p.y + b.y) / 3 };
    });
    const countAxisCorrections = (key) => {
      let trend = 0, extreme = sm[0][key], count = 0;
      for (let i = 1; i < sm.length; i++) {
        const dt = (sm[i].tick - sm[i - 1].tick) * tickSeconds;
        if (dt <= 0) continue;
        const v = (sm[i][key] - sm[i - 1][key]) / dt;
        if (Math.abs(v) < minSpeed) continue;
        const sign = Math.sign(v);
        if (trend === 0) { trend = sign; extreme = sm[i][key]; continue; }
        if (sign === trend) {
          if (sign > 0 ? sm[i][key] > extreme : sm[i][key] < extreme) extreme = sm[i][key];
        } else if (Math.abs(sm[i][key] - extreme) >= minTravel) {
          count += 1; trend = sign; extreme = sm[i][key];
        }
      }
      return count;
    };
    const xCorrections = countAxisCorrections("x");
    const yCorrections = countAxisCorrections("y");
    const corrections = xCorrections + yCorrections;

    let peakSpeed = 0, peakTick = first.tick;
    for (let i = 1; i < sm.length; i++) {
      const dt = (sm[i].tick - sm[i - 1].tick) * tickSeconds;
      if (dt <= 0) continue;
      const speed = Math.hypot(sm[i].x - sm[i - 1].x, sm[i].y - sm[i - 1].y) / dt;
      if (speed > peakSpeed) { peakSpeed = speed; peakTick = sm[i].tick; }
    }
    const meanSpeed = durationMs > 0 ? pathDeg / (durationMs / 1000) : 0;

    const dists = pts.map((p) => Math.hypot(p.x, p.y));
    const within = (i) => radius > 0 && dists[i] <= radius;
    let lastOutside = -1, firstInside = -1, timeWithinMs = 0;
    for (let i = 0; i < pts.length; i++) {
      if (dists[i] > radius) lastOutside = i;
      if (firstInside < 0 && within(i)) firstInside = i;
      if (i > 0 && (within(i) || (radius > 0 && dists[i] < radius * 1.25 && within(i - 1)))) {
        timeWithinMs += (pts[i].tick - pts[i - 1].tick) * tickSeconds * 1000;
      }
    }
    let settleMs = null;
    if (radius > 0) {
      if (lastOutside < 0) settleMs = spanToKillMs; // already on target for the whole window
      else if (lastOutside < pts.length - 1) settleMs = Math.max(0, (killTick - pts[lastOutside + 1].tick) * tickSeconds * 1000);
    }
    const firstOnTargetMs = firstInside >= 0 ? (pts[firstInside].tick - first.tick) * tickSeconds * 1000 : null;
    const meanError = mean(dists) ?? 0;

    return {
      valid: true,
      samples: pts.length,
      durationMs: roundTo(durationMs, 1),
      pathDeg: roundTo(pathDeg, 3),
      netDeg: roundTo(net, 3),
      straightness: roundTo(straightness, 3),
      straightnessPct: roundTo(straightness * 100, 1),
      startErrorDeg: roundTo(startError, 3),
      finalErrorDeg: roundTo(endError, 3),
      minErrorDeg: roundTo(Math.min(...dists), 3),
      meanErrorDeg: roundTo(meanError, 3),
      entryX: roundTo(first.x, 3),
      entryY: roundTo(first.y, 3),
      endX: roundTo(last.x, 3),
      endY: roundTo(last.y, 3),
      entryDirection: classifyDirection(first.x, first.y),
      targetRadiusDeg: roundTo(radius, 3),
      stop,
      stopProjectionDeg: roundTo(finalProj, 3),
      overshootDeg: roundTo(overshootDeg, 3),
      overshootRatio: radius > 0 ? roundTo(overshootDeg / radius, 3) : 0,
      undershootDeg: roundTo(undershootDeg, 3),
      undershootRatio: radius > 0 ? roundTo(undershootDeg / radius, 3) : 0,
      corrections,
      xCorrections,
      yCorrections,
      correctionAxis: corrections === 0 ? "none" : xCorrections && yCorrections ? "both" : xCorrections ? "horizontal" : "vertical",
      peakSpeedDegPerSec: roundTo(peakSpeed, 1),
      peakSpeedBeforeEndMs: roundTo((killTick - peakTick) * tickSeconds * 1000, 1),
      meanSpeedDegPerSec: roundTo(meanSpeed, 1),
      settleMs: settleMs === null ? null : roundTo(settleMs, 1),
      firstOnTargetMs: firstOnTargetMs === null ? null : roundTo(firstOnTargetMs, 1),
      timeWithinMs: roundTo(timeWithinMs, 1),
    };
  }

  // Downsample a trail for persistence: rows are [msRelativeToKill, x, y, radiusDeg].
  function downsampleTrail(input, options = {}) {
    const tickSeconds = Number(options.tickSeconds) > 0 ? Number(options.tickSeconds) : TICK_SECONDS;
    const maxPoints = Math.max(2, Number(options.maxPoints) || 36);
    const killTick = Number.isFinite(options.killTick) ? options.killTick : null;
    const startTick = Number.isFinite(options.startTick) ? options.startTick : -Infinity;
    let pts = (Array.isArray(input) ? input : []).filter((s) => s && Number.isFinite(s.tick) && Number.isFinite(s.x) && Number.isFinite(s.y) && s.tick >= startTick && (killTick === null || s.tick <= killTick));
    if (!pts.length) return [];
    const refTick = killTick !== null ? killTick : pts[pts.length - 1].tick;
    if (pts.length > maxPoints) {
      const picked = [];
      let prevIndex = -1;
      for (let i = 0; i < maxPoints; i++) {
        const idx = Math.round((i * (pts.length - 1)) / (maxPoints - 1));
        if (idx !== prevIndex) { picked.push(pts[idx]); prevIndex = idx; }
      }
      pts = picked;
    }
    return pts.map((s) => [
      Math.round((s.tick - refTick) * tickSeconds * 1000),
      roundTo(s.x, 3),
      roundTo(s.y, 3),
      roundTo(Number.isFinite(s.radiusDeg) ? s.radiusDeg : 0, 3),
    ]);
  }

  // ---------- directional summaries ----------
  function directionStats(items, keys = {}) {
    const hKey = keys.h || "h", vKey = keys.v || "v", totalKey = keys.total || "total", dirKey = keys.dir || "direction";
    const counts = Object.fromEntries(DIRECTION_ORDER.map((d) => [d, 0]));
    let sumH = 0, sumV = 0, sumAbsH = 0, sumAbsV = 0, sumTotal = 0;
    const totals = [];
    const buckets = Object.fromEntries(DIRECTION_ORDER.map((d) => [d, []]));
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      const h = Number(item[hKey]) || 0, v = Number(item[vKey]) || 0;
      const total = Number.isFinite(Number(item[totalKey])) ? Number(item[totalKey]) : Math.hypot(h, v);
      let dir = item[dirKey] || classifyDirection(h, v);
      if (!Object.prototype.hasOwnProperty.call(counts, dir)) dir = classifyDirection(h, v);
      counts[dir] += 1;
      sumH += h; sumV += v; sumAbsH += Math.abs(h); sumAbsV += Math.abs(v); sumTotal += total;
      totals.push(total);
      buckets[dir].push({ h, v, total });
    }
    const n = totals.length;
    const byDirection = {};
    for (const d of DIRECTION_ORDER) {
      const b = buckets[d];
      byDirection[d] = {
        count: b.length,
        pct: pct(b.length, n),
        meanDeg: b.length ? roundTo(mean(b.map((x) => x.total)), 3) : null,
        meanH: b.length ? roundTo(mean(b.map((x) => x.h)), 3) : null,
        meanV: b.length ? roundTo(mean(b.map((x) => x.v)), 3) : null,
      };
    }
    const axes = {
      left: counts.left + counts["above-left"] + counts["below-left"],
      right: counts.right + counts["above-right"] + counts["below-right"],
      above: counts.above + counts["above-left"] + counts["above-right"],
      below: counts.below + counts["below-left"] + counts["below-right"],
      diagonals: DIRECTION_ORDER.filter(isDiagonal).reduce((a, d) => a + counts[d], 0),
    };
    const dominant = n
      ? Object.entries(counts).filter(([d, c]) => c > 0 && d !== "center").sort((a, b) => b[1] - a[1] || DIRECTION_ORDER.indexOf(a[0]) - DIRECTION_ORDER.indexOf(b[0]))[0]?.[0] ?? null
      : null;
    return {
      count: n,
      counts,
      grid: counts,
      axes,
      byDirection,
      dominant,
      meanH: n ? roundTo(sumH / n, 3) : 0,
      meanV: n ? roundTo(sumV / n, 3) : 0,
      meanAbsH: n ? roundTo(sumAbsH / n, 3) : 0,
      meanAbsV: n ? roundTo(sumAbsV / n, 3) : 0,
      meanTotal: n ? roundTo(sumTotal / n, 3) : 0,
      medianTotal: n ? roundTo(median(totals), 3) : 0,
      maxTotal: n ? roundTo(Math.max(...totals), 3) : 0,
    };
  }

  function summarizeRound(round) {
    const shots = (Array.isArray(round?.shots) ? round.shots : []).filter(Boolean);
    const kills = (Array.isArray(round?.kills) ? round.kills : []).filter(Boolean);
    const hitShots = shots.filter((s) => s.kind === "hit");
    const missShots = shots.filter((s) => s.kind === "miss");
    const spareShots = shots.filter((s) => s.kind === "spare");
    const spareAfterKillShots = spareShots.filter((s) => s.spareReason === "after-kill");
    const spareNoTargetShots = spareShots.filter((s) => s.spareReason !== "after-kill");
    const effective = hitShots.length + missShots.length;
    const accuracyPct = pct(hitShots.length, effective);
    const rawAccuracyPct = pct(hitShots.length, shots.length);
    const headshots = hitShots.filter((s) => s.hitPart === "head").length;
    const bulletDirections = directionStats(missShots, { h: "h", v: "v", total: "total", dir: "direction" });
    const aimDirections = directionStats(missShots, { h: "aimH", v: "aimV", total: "aimTotal", dir: "aimDirection" });

    const firstShots = shots.filter((s) => s.kind !== "spare" && s.isFirstShot === true);
    const firstHits = firstShots.filter((s) => s.kind === "hit");
    const firstMisses = firstShots.filter((s) => s.kind === "miss");
    const followShots = shots.filter((s) => s.kind !== "spare" && s.isFirstShot === false);
    const aimedShots = shots.filter((s) => s.kind !== "spare");
    const cleanShots = aimedShots.filter((s) => s.isFirstShot === true && s.blinded !== true && s.targetMoving !== true && (Number(s.recoilSpreadDeg) || 0) <= CLEAN_RECOIL_DEG);
    const cleanMisses = cleanShots.filter((s) => s.kind === "miss");
    const trueAimShots = aimedShots.filter((s) => s.blinded !== true && s.targetMoving !== true && (Number(s.recoilSpreadDeg) || 0) <= CLEAN_RECOIL_DEG);
    const trueAimMisses = trueAimShots.filter((s) => s.kind === "miss");
    const trueAimHits = trueAimShots.filter((s) => s.kind === "hit");
    const recoilHeavyShots = aimedShots.filter((s) => (Number(s.recoilSpreadDeg) || 0) > CLEAN_RECOIL_DEG);
    const recoilHeavyMisses = recoilHeavyShots.filter((s) => s.kind === "miss");
    const movingShots = aimedShots.filter((s) => s.targetMoving === true);
    const stillShots = aimedShots.filter((s) => s.targetMoving === false);
    const movingMisses = movingShots.filter((s) => s.kind === "miss");
    const stillMisses = stillShots.filter((s) => s.kind === "miss");
    const blindedShots = shots.filter((s) => s.blinded === true);
    const blindedMisses = blindedShots.filter((s) => s.kind === "miss");
    const firstShotDirections = directionStats(firstMisses, { h: "h", v: "v", total: "total", dir: "direction" });
    const firstAimDirections = directionStats(firstMisses, { h: "aimH", v: "aimV", total: "aimTotal", dir: "aimDirection" });
    const cleanAimDirections = directionStats(cleanMisses, { h: "aimH", v: "aimV", total: "aimTotal", dir: "aimDirection" });
    // True aim error: crosshair aim only (never bullet/recoil direction), excluding spray/heavy recoil,
    // moving targets, blinded shots and spares. This is the signal used for "your aim is off this way".
    const trueAimDirections = directionStats(trueAimMisses, { h: "aimH", v: "aimV", total: "aimTotal", dir: "aimDirection" });
    // Moving-target aim decomposition (ahead/behind along target motion vs cross-track). Only shots
    // with tracker motion data are included; moving targets stay out of the static true-aim map.
    const hasNum = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
    const motionShots = aimedShots.filter((s) => s.targetMoving === true && typeof s.motionClass === "string" && hasNum(s.leadLagDeg));
    const motionHits = motionShots.filter((s) => s.kind === "hit");
    const motionMisses = motionShots.filter((s) => s.kind === "miss");
    const motionAvg = (list, key, absolute = false) => {
      const a = list.map((s) => s[key]).filter(hasNum).map((v) => (absolute ? Math.abs(Number(v)) : Number(v)));
      return a.length ? roundTo(mean(a), 3) : null;
    };
    const motionCount = (cls) => motionMisses.filter((s) => s.motionClass === cls).length;
    // Centre-relative crosshair precision on true-aim shots (works for hits too, not only surface misses).
    const centerShots = trueAimShots.filter((s) => hasNum(s.aimCenterH) && hasNum(s.aimCenterV) && hasNum(s.aimCenterTotal));
    const centerStat = (list, key, absolute = false) => {
      const a = list.map((s) => Number(s[key])).filter(Number.isFinite).map((v) => (absolute ? Math.abs(v) : v));
      return a.length ? roundTo(mean(a), 3) : null;
    };
    const firstCenterShots = centerShots.filter((s) => s.isFirstShot === true);
    const trueAimPrecision = {
      shots: centerShots.length, hits: centerShots.filter((s) => s.kind === "hit").length, misses: centerShots.filter((s) => s.kind === "miss").length,
      meanTotalDeg: centerStat(centerShots, "aimCenterTotal", true),
      medianTotalDeg: centerShots.length ? roundTo(median(centerShots.map((s) => Math.abs(Number(s.aimCenterTotal)))), 3) : null,
      meanAbsH: centerStat(centerShots, "aimCenterH", true), meanAbsV: centerStat(centerShots, "aimCenterV", true),
      meanH: centerStat(centerShots, "aimCenterH"), meanV: centerStat(centerShots, "aimCenterV"),
      firstShotShots: firstCenterShots.length,
      firstShotMeanTotalDeg: centerStat(firstCenterShots, "aimCenterTotal", true),
      firstShotMeanH: centerStat(firstCenterShots, "aimCenterH"), firstShotMeanV: centerStat(firstCenterShots, "aimCenterV"),
    };
    const moving = {
      shots: motionShots.length, hits: motionHits.length, misses: motionMisses.length,
      ahead: motionCount("ahead"), behind: motionCount("behind"), crossing: motionCount("crossing"), inline: motionCount("inline"),
      meanLeadLagDeg: motionAvg(motionMisses, "leadLagDeg"),
      meanAbsLeadLagDeg: motionAvg(motionMisses, "leadLagDeg", true),
      meanCrossTrackDeg: motionAvg(motionMisses, "crossTrackDeg"),
      meanAbsCrossTrackDeg: motionAvg(motionMisses, "crossTrackDeg", true),
      hitMeanAbsLeadLagDeg: motionAvg(motionHits, "leadLagDeg", true),
      meanTargetAngularSpeedDegPerSec: motionAvg(motionShots, "targetAngularSpeedDegPerSec"),
    };

    const avgNums = (list, fn) => { const a = list.map(fn).filter((v) => Number.isFinite(v)); return a.length ? roundTo(mean(a), 3) : null; };
    const hitRecoilMean = avgNums(hitShots, (s) => s.recoilSpreadDeg);
    const missRecoilMean = avgNums(missShots, (s) => s.recoilSpreadDeg);
    const hitSpreadMean = avgNums(hitShots, (s) => s.spreadDeg);
    const missSpreadMean = avgNums(missShots, (s) => s.spreadDeg);
    const aimBulletDelta = avgNums(missShots, (s) => Math.abs((Number(s.aimTotal) || 0) - (Number(s.total) || 0)));

    // Per-target group (by enemy life)
    const groups = new Map();
    for (const s of shots) {
      if (s.targetId === null || s.targetId === undefined) continue;
      const key = s.targetKey || `${s.targetId}:${s.targetBorn ?? ""}`;
      let g = groups.get(key);
      if (!g) {
        g = { targetId: s.targetId, targetBorn: s.targetBorn ?? null, templateId: s.templateId ?? null, shots: 0, hits: 0, misses: 0, spares: 0, headshots: 0, firstShots: 0, firstHits: 0, seenTick: null, firstShotTick: null, firstHitTick: null, _m: [] };
        groups.set(key, g);
      }
      g.shots += 1;
      if (s.kind !== "spare" && Number.isFinite(s.tick)) {
        if (g.firstShotTick === null || s.tick < g.firstShotTick) g.firstShotTick = s.tick;
        if (Number.isFinite(s.targetSeenTick) && (g.seenTick === null || s.targetSeenTick < g.seenTick)) g.seenTick = s.targetSeenTick;
        if (s.kind === "hit" && g.firstHitTick === null && (s.isFirstHit === true || s.isFirstHit === undefined)) g.firstHitTick = s.tick;
      }
      if (s.kind === "hit") { g.hits += 1; if (s.hitPart === "head") g.headshots += 1; if (s.isFirstShot) { g.firstShots += 1; g.firstHits += 1; } }
      else if (s.kind === "miss") { g.misses += 1; g._m.push(s); if (s.isFirstShot) g.firstShots += 1; }
      else if (s.kind === "spare") g.spares += 1;
    }
    const tickSeconds = Number(round?.tickSeconds) > 0 ? Number(round.tickSeconds) : TICK_SECONDS;
    const byTarget = [...groups.values()].map((g) => {
      const ds = directionStats(g._m, { h: "h", v: "v", total: "total", dir: "direction" });
      const diffMs = (a, b) => (a !== null && b !== null && b >= a) ? roundTo((b - a) * tickSeconds * 1000, 1) : null;
      return {
        targetId: g.targetId, targetBorn: g.targetBorn, templateId: g.templateId, shots: g.shots, hits: g.hits, misses: g.misses, spares: g.spares,
        headshots: g.headshots, firstShots: g.firstShots, firstHits: g.firstHits,
        seenTick: g.seenTick, firstShotTick: g.firstShotTick, firstHitTick: g.firstHitTick,
        seenToFirstShotMs: diffMs(g.seenTick, g.firstShotTick),
        timeToFirstHitMs: diffMs(g.seenTick, g.firstHitTick),
        firstShotToFirstHitMs: diffMs(g.firstShotTick, g.firstHitTick),
        accuracyPct: pct(g.hits, g.hits + g.misses), meanH: ds.meanH, meanV: ds.meanV, meanTotal: ds.meanTotal, directions: ds.counts,
      };
    }).sort((a, b) => (a.targetId ?? 0) - (b.targetId ?? 0));

    // Kill/path aggregates
    const avgFinite = (list, fn, digits = 1) => {
      const a = list.map(fn).filter((v) => Number.isFinite(v));
      return a.length ? roundTo(mean(a), digits) : null;
    };
    // Engagement coverage over every visible enemy life (including targets that were never hit/killed).
    const targetLives = Array.isArray(round?.targets) ? round.targets.filter((t) => t && Number.isFinite(t.firstSeenTick)) : [];
    const hitLives = targetLives.filter((t) => t.firstHitTick !== null && t.firstHitTick !== undefined);
    const killedLives = targetLives.filter((t) => t.killTick !== null && t.killTick !== undefined);
    const engagements = {
      seen: targetLives.length,
      hit: hitLives.length,
      killed: killedLives.length,
      unhit: targetLives.length - hitLives.length,
      unkilled: targetLives.length - killedLives.length,
      hitPct: pct(hitLives.length, targetLives.length),
      killPct: pct(killedLives.length, targetLives.length),
      avgTimeToFirstShotMs: avgFinite(targetLives, (t) => t.seenToFirstShotMs),
      avgTimeToFirstHitMs: avgFinite(targetLives, (t) => t.timeToFirstHitMs),
      avgFirstSeenErrorDeg: avgFinite(targetLives, (t) => t.firstSeenErrorDeg, 3),
      firstSeenErrorSamples: targetLives.filter((t) => Number.isFinite(t.firstSeenErrorDeg)).length,
    };
    const timingSummary = (list) => {
      // Pre-aim hold only counts kills that actually began with a quiet hold (0 ms means no hold).
      const holds = list.map((k) => Number(k.preAimHoldMs)).filter((v) => Number.isFinite(v) && v > 0);
      return {
        avgTimeToFirstHitMs: avgFinite(list, (k) => k.timeToFirstHitMs),
        avgFirstShotToFirstHitMs: avgFinite(list, (k) => k.firstShotToFirstHitMs),
        avgFirstHitToKillMs: avgFinite(list, (k) => k.firstHitToKillMs),
        avgSeenToFirstShotMs: avgFinite(list, (k) => k.seenToFirstShotMs),
        avgFirstSeenErrorDeg: avgFinite(list, (k) => k.firstSeenErrorDeg, 3),
        preAimHoldKills: holds.length,
        avgPreAimHoldMs: holds.length ? roundTo(mean(holds), 1) : null,
      };
    };
    const killSet = (list) => {
      const approaches = list.map((k) => k.approach).filter((a) => a && a.valid !== false);
      const meanOf = (fn) => { const a = approaches.map(fn).filter((v) => Number.isFinite(v)); return a.length ? roundTo(mean(a), 3) : null; };
      const stopCount = (stop) => approaches.filter((a) => a.stop === stop).length;
      const nA = approaches.length;
      const killShots = list.map((k) => k.shots).filter((v) => Number.isFinite(v));
      const timeToKill = list.map((k) => k.timeToKillMs).filter((v) => Number.isFinite(v));
      const acquisition = list.map((k) => k.acquisitionMs).filter((v) => Number.isFinite(v));
      const settle = approaches.map((a) => a.settleMs).filter((v) => Number.isFinite(v));
      const totalCorrections = approaches.reduce((a, x) => a + (Number(x.corrections) || 0), 0);
      const totalPath = approaches.reduce((a, x) => a + (Number(x.pathDeg) || 0), 0);
      const firstShotKills = list.filter((k) => k.firstShotKill === true).length;
      const headshots = list.filter((k) => k.headshot === true).length;
      return {
        count: list.length,
        withPath: nA,
        avgShotsToKill: killShots.length ? roundTo(mean(killShots), 2) : null,
        avgTimeToKillMs: timeToKill.length ? roundTo(mean(timeToKill), 1) : null,
        avgAcquisitionMs: acquisition.length ? roundTo(mean(acquisition), 1) : null,
        avgDurationMs: meanOf((a) => a.durationMs),
        avgPathDeg: meanOf((a) => a.pathDeg),
        totalPathDeg: roundTo(totalPath, 2),
        avgStraightnessPct: meanOf((a) => a.straightnessPct),
        avgCorrections: nA ? roundTo(totalCorrections / nA, 2) : null,
        totalCorrections,
        avgOvershootDeg: meanOf((a) => a.overshootDeg),
        avgUndershootDeg: meanOf((a) => a.undershootDeg),
        avgFinalErrorDeg: meanOf((a) => a.finalErrorDeg),
        avgSettleMs: settle.length ? roundTo(mean(settle), 1) : null,
        avgPeakSpeedDegPerSec: meanOf((a) => a.peakSpeedDegPerSec),
        avgMeanSpeedDegPerSec: meanOf((a) => a.meanSpeedDegPerSec),
        overshootCount: stopCount("over"),
        undershootCount: stopCount("under"),
        onTargetCount: stopCount("on"),
        overshootPct: pct(stopCount("over"), nA),
        undershootPct: pct(stopCount("under"), nA),
        onTargetPct: pct(stopCount("on"), nA),
        firstShotKills,
        firstShotKillPct: pct(firstShotKills, list.length),
        headshots,
        headshotPct: pct(headshots, list.length),
        movingTargetKills: list.filter((k) => k.targetMoving === true).length,
        stationaryTargetKills: list.filter((k) => k.targetMoving === false).length,
        avgTargetSpeedMps: avgNums(list, (k) => k.targetSpeedMps),
      };
    };
    // True-aim kill subset: still targets, no recoil/spray-heavy shots, player not blinded.
    // Moving targets and sprays stay visible in every kill card and the all-kill aggregates,
    // but do not read as pure aim error here.
    const trueAimKills = kills.filter((k) => k && k.targetMoving !== true && !(Number(k.recoilHeavyShots) > 0) && !(Number(k.blindedShots) > 0));
    const killSummary = {
      ...killSet(kills),
      ...timingSummary(kills),
      trueAim: { ...killSet(trueAimKills), ...timingSummary(trueAimKills) },
      excludedMoving: kills.filter((k) => k.targetMoving === true).length,
      excludedRecoilHeavy: kills.filter((k) => Number(k.recoilHeavyShots) > 0).length,
      excludedBlinded: kills.filter((k) => Number(k.blindedShots) > 0).length,
    };

    return {
      version: VERSION,
      shots: {
        total: shots.length,
        hits: hitShots.length,
        misses: missShots.length,
        spares: spareShots.length,
        spareAfterKill: spareAfterKillShots.length,
        spareNoTarget: spareNoTargetShots.length,
        effectiveShots: effective,
        accuracyPct,
        rawAccuracyPct,
        spareRatePct: pct(spareShots.length, shots.length),
        headshots,
        headshotPct: pct(headshots, hitShots.length),
        killShotCount: hitShots.filter((s) => s.killShot === true).length,
        firstShots: firstShots.length,
        firstHits: firstHits.length,
        firstMisses: firstMisses.length,
        firstShotAccuracyPct: pct(firstHits.length, firstShots.length),
        followUpShots: followShots.length,
        followUpHitPct: pct(followShots.filter((s) => s.kind === "hit").length, followShots.length),
        cleanShots: cleanShots.length,
        cleanMisses: cleanMisses.length,
        cleanAccuracyPct: pct(cleanShots.filter((s) => s.kind === "hit").length, cleanShots.length),
        trueAimShots: trueAimShots.length,
        trueAimHits: trueAimHits.length,
        trueAimMisses: trueAimMisses.length,
        trueAimAccuracyPct: pct(trueAimHits.length, trueAimShots.length),
        trueAimCenterMeanTotal: trueAimPrecision.meanTotalDeg,
        trueAimCenterMedianTotal: trueAimPrecision.medianTotalDeg,
        trueAimCenterBiasH: trueAimPrecision.meanH,
        trueAimCenterBiasV: trueAimPrecision.meanV,
        trueAimFirstShotCenterMeanTotal: trueAimPrecision.firstShotMeanTotalDeg,
        recoilHeavyShots: recoilHeavyShots.length,
        recoilHeavyMisses: recoilHeavyMisses.length,
        movingShots: movingShots.length,
        movingMisses: movingMisses.length,
        stillShots: stillShots.length,
        stillMisses: stillMisses.length,
        blindedShots: blindedShots.length,
        blindedMisses: blindedMisses.length,
      },
      accuracyPct,
      rawAccuracyPct,
      directions: bulletDirections,              // where the bullet actually went
      aimDirections: aimDirections,              // where the crosshair was (true aim, no recoil/spread)
      firstShotDirections: firstShotDirections,
      firstShotAimDirections: firstAimDirections,
      cleanAimDirections,
      trueAimDirections,
      trueAimPrecision,
      moving,
      bias: {
        bullet: { meanH: bulletDirections.meanH, meanV: bulletDirections.meanV, meanTotal: bulletDirections.meanTotal, count: bulletDirections.count },
        aim: { meanH: aimDirections.meanH, meanV: aimDirections.meanV, meanTotal: aimDirections.meanTotal, count: aimDirections.count },
        trueAim: { meanH: trueAimDirections.meanH, meanV: trueAimDirections.meanV, meanTotal: trueAimDirections.meanTotal, count: trueAimDirections.count },
      },
      noise: {
        hitRecoilSpreadDeg: hitRecoilMean,
        missRecoilSpreadDeg: missRecoilMean,
        hitSpreadDeg: hitSpreadMean,
        missSpreadDeg: missSpreadMean,
        aimBulletDeltaDeg: aimBulletDelta,
        cleanRecoilThresholdDeg: CLEAN_RECOIL_DEG,
        trueAimShots: trueAimShots.length,
        trueAimMisses: trueAimMisses.length,
        recoilHeavyShots: recoilHeavyShots.length,
        recoilHeavyMisses: recoilHeavyMisses.length,
        movingTargetShots: movingShots.length,
        movingTargetMisses: movingMisses.length,
        stillTargetShots: stillShots.length,
        stillTargetMisses: stillMisses.length,
      },
      byTarget,
      engagements,
      kills: killSummary,
    };
  }

  // ---------- persistence helpers ----------
  function compactValue(value, digits = 4, depth = 0) {
    if (value === null || value === undefined) return null;
    if (typeof value === "number") return Number.isFinite(value) ? roundTo(value, digits) : null;
    if (typeof value !== "object") return value;
    if (depth > 9) return null;
    if (Array.isArray(value)) return value.map((v) => compactValue(v, digits, depth + 1));
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      if (key === "summary") continue;
      if (v === undefined || v === null) continue;
      out[key] = compactValue(v, digits, depth + 1);
    }
    return out;
  }

  function compactAnalysis(analysis) {
    if (!analysis || typeof analysis !== "object") return null;
    const base = compactValue(analysis, 4);
    base.version = base.version ?? VERSION;
    base.shots = Array.isArray(base.shots) ? base.shots : [];
    base.kills = Array.isArray(base.kills) ? base.kills : [];
    base.summary = summarizeRound(base);
    return base;
  }

  function emptyAnalysis(meta = null) {
    const a = { version: VERSION, enabled: true, meta, shots: [], kills: [] };
    a.summary = summarizeRound(a);
    return a;
  }

  function compactResult(result) {
    const out = {};
    if (!result || typeof result !== "object") return out;
    for (const [k, v] of Object.entries(result)) {
      if (["string", "number", "boolean"].includes(typeof v)) out[k] = typeof v === "number" ? roundTo(v, 4) : v;
    }
    return out;
  }
  function compactOutcome(outcome) {
    const out = {};
    if (!outcome || typeof outcome !== "object") return out;
    for (const [k, v] of Object.entries(outcome)) {
      if (k === "kills") { out.killCount = Array.isArray(v) ? v.length : 0; continue; }
      if (["string", "number", "boolean"].includes(typeof v)) out[k] = typeof v === "number" ? roundTo(v, 4) : v;
    }
    return out;
  }

  // Build the persisted session from an aim-round-complete detail/args payload.
  function createSessionFromRound(detail, options = {}) {
    const args = Array.isArray(detail?.args) ? detail.args : Array.isArray(detail) ? detail : [];
    const result = args[0] || {};
    const outcome = args[1] || {};
    const fourth = args[3] || null, fifth = args[4] || null;
    const livesArg = fifth && (fifth.shotAnalysis || Array.isArray(fifth.lives)) ? fifth : fourth && fourth.shotAnalysis ? fourth : fifth || fourth;
    const rawAnalysis = livesArg?.shotAnalysis ?? detail?.shotAnalysis ?? options.shotAnalysis ?? null;
    const analysis = rawAnalysis ? compactAnalysis(rawAnalysis) : null;
    const meta = analysis?.meta || {};
    const at = Number.isFinite(options.at) ? options.at : Number.isFinite(detail?.at) ? detail.at : Date.now();
    const weapon = meta.weapon ?? analysis?.weapon ?? result.weapon ?? null;
    const scoring = analysis?.scoring ?? result.scoring ?? null;
    const name = meta.name || options.name || result.scenarioName || result.scenario || result.name || "Training round";
    const id = options.id || `sa-${at.toString(36)}`;
    const summary = analysis ? analysis.summary : summarizeRound({ shots: [], kills: [] });
    return {
      version: VERSION,
      id,
      at,
      source: options.source || "live",
      name,
      map: meta.map ?? options.map ?? null,
      weapon,
      scoring,
      durationSec: Number.isFinite(result.duration) ? roundTo(result.duration, 3) : Number.isFinite(analysis?.durationSec) ? analysis.durationSec : null,
      result: compactResult(result),
      outcome: compactOutcome(outcome),
      analysis,
      summary,
    };
  }

  function normalizeStore(raw) {
    let value = raw;
    if (typeof raw === "string") { try { value = JSON.parse(raw); } catch { value = null; } }
    const store = { version: VERSION, sessions: [], updatedAt: 0, dropped: 0 };
    if (!value || typeof value !== "object") return store;
    if (Array.isArray(value.sessions)) store.sessions = value.sessions.filter((s) => s && typeof s === "object" && s.id);
    else if (Array.isArray(value)) store.sessions = value.filter((s) => s && typeof s === "object" && s.id);
    store.updatedAt = Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
    store.dropped = Number.isFinite(value.dropped) ? value.dropped : 0;
    return store;
  }

  function storeSize(store) {
    try { return JSON.stringify(store).length; } catch { return Infinity; }
  }

  // Add a session (newest first), de-duplicate by id, keep at most maxSessions and trim the
  // oldest entries until the serialized store fits maxChars.  Returns {store, dropped, added}.
  function addSessionToStore(inputStore, session, options = {}) {
    const maxSessions = Math.max(1, Number(options.maxSessions) || MAX_STORED_SESSIONS);
    const maxChars = Math.max(10_000, Number(options.maxChars) || MAX_STORE_CHARS);
    const store = normalizeStore(inputStore);
    const existing = store.sessions.findIndex((s) => s.id === session.id);
    let added = true;
    if (existing >= 0) { store.sessions.splice(existing, 1); added = false; }
    store.sessions.unshift(session);
    store.updatedAt = Number.isFinite(options.now) ? options.now : Date.now();
    let dropped = 0;
    while (store.sessions.length > maxSessions) { store.sessions.pop(); dropped += 1; }
    while (store.sessions.length > 1 && storeSize(store) > maxChars) { store.sessions.pop(); dropped += 1; }
    store.dropped = (store.dropped || 0) + dropped;
    return { store, dropped, added };
  }

  function parseDetailArgs(detail) {
    const args = Array.isArray(detail?.args) ? detail.args : Array.isArray(detail) ? detail : [];
    return { result: args[0] || {}, outcome: args[1] || {}, layout: args[2] || null, moment: args[3] || null, livesArg: args[4] || null };
  }

  return {
    VERSION, STORAGE_KEY, TICK_SECONDS, RAD2DEG, DEG2RAD, MAX_STORED_SESSIONS, MAX_STORE_CHARS,
    CLEAN_RECOIL_DEG, ATTRIBUTION_LIMIT_DEG, DIRECTION_ORDER, DIRECTION_8, DIRECTION_LABELS,
    clamp, roundTo, wrapAngle, wrapDeg, mean, median, pct,
    vsub, vadd, vscale, vdot, vcross, vlen, vnorm,
    directionFromYawPitch, offsetToPoint, classifyDirection, directionLabel, isDiagonal, oppositeDirection,
    distancePointRay, distanceRaySegment, spareWindowSeconds, classifyMissOutcome,
    analyzeAimPath, downsampleTrail, directionStats, summarizeRound,
    compactValue, compactAnalysis, emptyAnalysis, createSessionFromRound,
    normalizeStore, storeSize, addSessionToStore, parseDetailArgs,
  };
});
