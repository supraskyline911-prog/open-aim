// Worker-side aim analysis tracker.  Runs inside the simulation worker next to the engine's
// lives tracker (OkAdunfX.js `cp`) and records:
//   - every shot: hit / miss / spare (+ why), bullet direction and crosshair aim direction
//     relative to the nearest enemy body part (degrees + 8-way direction), recoil/spread,
//     target motion and player state;
//   - every kill: the aim-error path to that target, readjustments, overshoot/undershoot,
//     settle time, peak speed and timing;
//   - a complete round summary (directional misses, spare-excluded accuracy, path aggregates).
// The engine's own lives data is untouched; the tracker result is attached as `shotAnalysis`
// alongside `lives` and travels to the page with the round-complete event.
import './aim-analysis-core.js';

const core = globalThis.__aimAnalysisCore;
const RAD2DEG = 180 / Math.PI;
const TICK_SECONDS = 1 / 128;
const MAX_TRAIL = 768;          // 6 s of 128 Hz aim samples per enemy life
const KILL_WINDOW_TICKS = 384;  // keep up to 3 s of path before each kill
const RECENT_KILL_TICKS = 384;  // recent-kill memory for spare-shot classification

function rotateQuat(q, v) {
  if (!q || q.length < 4) return v;
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const tx = 2 * (y * v.z - z * v.y);
  const ty = 2 * (z * v.x - x * v.z);
  const tz = 2 * (x * v.y - y * v.x);
  return { x: v.x + w * tx + (y * tz - z * ty), y: v.y + w * ty + (z * tx - x * tz), z: v.z + w * tz + (x * ty - y * tx) };
}

export function createShotAnalysisTracker(helpers) {
  const h = helpers || {};
  const ts = Number(h.tickSeconds) > 0 ? Number(h.tickSeconds) : TICK_SECONDS;
  const rules = h.rules || {};
  const weaponSpec = h.weapon || {};
  const weaponName = rules.weapon ?? null;
  const fireRate = Number(weaponSpec.firingRatePerSecond) || 8;
  const spareWindowSec = core.spareWindowSeconds(fireRate);
  const meta = {
    name: h.meta?.name ?? null,
    id: h.meta?.id ?? null,
    seed: h.meta?.seed ?? null,
    map: h.meta?.map ?? null,
    weapon: weaponName,
    scoring: rules.scoring ?? null,
    duration: Number.isFinite(rules.duration) ? rules.duration : null,
  };

  const actors = new Map();       // key "id:bornTick" -> record
  const latestById = new Map();   // actor id -> latest record
  const shots = [];
  const pendingKills = [];
  const finalizedKills = [];
  const recentKills = [];
  let geomCache = new Map();
  let firstTick = null, lastTick = null, tick = 0;
  let shotSeq = 0, killSeq = 0;
  let player = { yaw: 0, pitch: 0, eye: { x: 0, y: 0, z: 0 }, velocity: 0, vel: { x: 0, y: 0, z: 0 }, blinded: false };
  let error = null;
  let finalized = false;

  const keyOf = (actor) => `${actor.id}:${actor.bornTick}`;
  function noteError(where, err) {
    if (!error) error = `${where}: ${err?.message ?? err}`;
  }

  function ensureRec(actor) {
    const key = keyOf(actor);
    let rec = actors.get(key);
    if (!rec) {
      rec = {
        key, id: actor.id, actorId: actor.id, bornTick: actor.bornTick, templateId: actor.templateId,
        seen: false, seenTick: null, seenSource: null, sightedTick: null, shotCount: 0, hitCount: 0, headHits: 0, missCount: 0, spares: 0,
        firstShotTick: null, firstHitTick: null, firstHitPart: null, trail: [], killTick: null, killId: null, expired: false, expiredTick: null,
        speed: 0, moving: false, vel: { x: 0, y: 0, z: 0 }, prevPos: null, prevTick: null, lastHitPart: null, lastShotOrigin: null,
        killFinalized: false, killSpeed: 0, killMoving: false, killParts: null, killCenter: null, killHeadRadiusDeg: null,
      };
      actors.set(key, rec);
    }
    latestById.set(actor.id, rec);
    return rec;
  }

  function getGeom(actor, rec, atTick) {
    const key = rec.key;
    if (geomCache.has(key)) return geomCache.get(key);
    let geom = null;
    try {
      const template = h.templates?.get(actor.templateId);
      if (template && typeof h.hitboxes === "function") {
        const boxes = h.hitboxes(actor, template, atTick * ts) || [];
        const parts = [];
        let headRadiusMeters = 0, headCenter = null, bodySum = null, bodyN = 0;
        for (const box of boxes) {
          const c = box.center;
          if (!c) continue;
          const part = { zone: box.zone, bone: box.bone, kind: box.kind, shape: box.kind, center: { x: c.x, y: c.y, z: c.z }, radius: Number(box.radius) || 0 };
          if (box.kind === "capsule") {
            const half = Number(box.halfLength) || 0;
            const axis = rotateQuat(box.q, { x: 0, y: 1, z: 0 });
            part.a = { x: c.x - axis.x * half, y: c.y - axis.y * half, z: c.z - axis.z * half };
            part.b = { x: c.x + axis.x * half, y: c.y + axis.y * half, z: c.z + axis.z * half };
            part.boundRadius = part.radius + half;
          } else if (box.kind === "sphere") {
            part.boundRadius = part.radius;
          } else {
            const half = box.half || {};
            part.boundRadius = Math.hypot(Number(half.x) || 0, Number(half.y) || 0, Number(half.z) || 0) || part.radius;
            part.radius = part.boundRadius;
          }
          parts.push(part);
          if (box.zone === "head") {
            headRadiusMeters = Math.max(headRadiusMeters, part.radius);
            if (!headCenter || box.kind === "sphere") headCenter = part.center;
          }
          if (box.zone === "body") { bodySum = bodySum ? core.vadd(bodySum, part.center) : { ...part.center }; bodyN += 1; }
        }
        if (parts.length) {
          let center = null;
          try { center = h.ms(actor, template, atTick * ts); } catch {}
          if (!center || !Number.isFinite(center.x)) center = headCenter || (bodyN ? core.vscale(bodySum, 1 / bodyN) : parts[0].center);
          geom = { center, parts, headRadiusMeters: Math.max(0.02, headRadiusMeters), headCenter: headCenter || center };
        }
      }
    } catch (err) { noteError("geometry", err); }
    geomCache.set(key, geom);
    return geom;
  }

  // Closest points between a ray (origin + t*dir, t >= 0) and segment a->b.
  function closestRaySegment(origin, dir, a, b) {
    const u = core.vsub(b, a), w = core.vsub(origin, a);
    const A = core.vdot(dir, dir), B = core.vdot(dir, u), C = core.vdot(u, u), d = core.vdot(dir, w), e = core.vdot(u, w);
    if (C < 1e-10) {
      const t = Math.max(0, -d / (A || 1));
      const p = core.vadd(origin, core.vscale(dir, t));
      return { rayPoint: p, corePoint: a, dist: core.vlen(core.vsub(p, a)) };
    }
    const den = A * C - B * B;
    let s = den > 1e-10 ? core.clamp((A * e - B * d) / den, 0, 1) : 0;
    let t = (B * s - d) / (A || 1);
    if (t < 0) { t = 0; s = core.clamp(e / C, 0, 1); }
    const corePoint = core.vadd(a, core.vscale(u, s));
    const rayPoint = core.vadd(origin, core.vscale(dir, t));
    return { rayPoint, corePoint, dist: core.vlen(core.vsub(rayPoint, corePoint)) };
  }

  // Direction of a ray relative to the nearest point on the enemy's hitbox surface.
  // This keeps "left of the chest" LEFT even when the ray is at torso height (using a single
  // head centre made that miss look "below-left").  Capsules/spheres use exact distance to
  // the shape; boxes use a bounding sphere.  h > 0 = ray right of the surface, v > 0 = above.
  function rayTargetVector(geom, origin, direction) {
    if (!geom || !geom.parts || !geom.parts.length) return null;
    const d = core.vnorm(direction);
    if (core.vlen(d) < 0.5) return null;
    let fallback = null;
    const centerOff = geom.center ? core.offsetToPoint(origin, geom.center, d) : { total: 0 };
    const centerDeg = centerOff.total;
    for (const part of geom.parts) {
      let dist, rayPoint, corePoint, radius;
      if (part.shape === "sphere" || part.shape === "box") {
        const rel = core.vsub(part.center, origin);
        const t = Math.max(0, core.vdot(rel, d));
        rayPoint = core.vadd(origin, core.vscale(d, t));
        corePoint = part.center;
        radius = part.shape === "sphere" ? part.radius : part.boundRadius;
        dist = core.vlen(core.vsub(rayPoint, corePoint));
      } else {
        const cp = closestRaySegment(origin, d, part.a, part.b);
        rayPoint = cp.rayPoint; corePoint = cp.corePoint; radius = part.radius; dist = cp.dist;
      }
      if (dist <= radius + 1e-6) {
        const pc = core.offsetToPoint(origin, part.center, d);
        const cand = { inside: true, h: 0, v: 0, total: 0, gapDeg: 0, direction: "center", part: part.zone, bone: part.bone, centerDeg, score: pc.total };
        if (!fallback || cand.score < fallback.score) fallback = cand;
        continue;
      }
      const unit = core.vscale(core.vsub(rayPoint, corePoint), 1 / dist);
      const surfacePoint = core.vadd(corePoint, core.vscale(unit, radius));
      const rayDir = core.vnorm(core.vsub(rayPoint, origin));
      const off = core.offsetToPoint(origin, surfacePoint, rayDir);
      const withMeta = {
        inside: false, h: off.h, v: off.v, total: off.total, gapDeg: off.total,
        direction: core.classifyDirection(off.h, off.v), part: part.zone, bone: part.bone, centerDeg, score: off.total,
      };
      if (!fallback || withMeta.score < fallback.score) fallback = withMeta;
    }

    // Whole-enemy angular bounds: if the ray is outside the enemy's silhouette rectangle,
    // classify left/right/above/below from the axis gaps (diagonal only when truly outside
    // both axes).  This keeps "2 degrees under the feet" BELOW instead of below-left of a leg.
    if (geom.center) {
      const toCenter = core.vsub(geom.center, origin);
      const distC = core.vlen(toCenter);
      if (distC > 0.1) {
        const f = core.vscale(toCenter, 1 / distC);
        let right = core.vcross(f, { x: 0, y: 1, z: 0 });
        if (core.vlen(right) < 1e-7) right = { x: 1, y: 0, z: 0 };
        right = core.vnorm(right);
        const up = core.vcross(right, f);
        let minH = Infinity, maxH = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const part of geom.parts) {
          const rel = core.vsub(part.center, origin);
          const along = core.vdot(rel, f);
          if (along <= 0.05) continue;
          const ph = Math.atan2(core.vdot(rel, right), along) * RAD2DEG;
          const pv = Math.atan2(core.vdot(rel, up), along) * RAD2DEG;
          const pr = core.vlen(rel);
          const partDeg = Math.atan2(part.boundRadius || part.radius || 0.05, Math.max(0.05, pr)) * RAD2DEG;
          minH = Math.min(minH, ph - partDeg); maxH = Math.max(maxH, ph + partDeg);
          minV = Math.min(minV, pv - partDeg); maxV = Math.max(maxV, pv + partDeg);
        }
        const alongD = core.vdot(d, f);
        if (Number.isFinite(minH) && alongD > 0.1) {
          const hRay = Math.atan2(core.vdot(d, right), alongD) * RAD2DEG;
          const vRay = Math.atan2(core.vdot(d, up), alongD) * RAD2DEG;
          const gapR = hRay - maxH, gapL = minH - hRay, gapA = vRay - maxV, gapB = minV - vRay;
          const outH = gapR > 0 ? 1 : gapL > 0 ? -1 : 0;
          const outV = gapA > 0 ? 1 : gapB > 0 ? -1 : 0;
          if (outH || outV) {
            const h = outH > 0 ? gapR : outH < 0 ? -gapL : 0;
            const v = outV > 0 ? gapA : outV < 0 ? -gapB : 0;
            const gap = Math.hypot(h, v);
            const direction = outH > 0 && outV > 0 ? "above-right" : outH < 0 && outV > 0 ? "above-left"
              : outH > 0 && outV < 0 ? "below-right" : outH < 0 && outV < 0 ? "below-left"
              : outH > 0 ? "right" : outH < 0 ? "left" : outV > 0 ? "above" : "below";
            return {
              inside: false, h, v, total: gap, gapDeg: gap, direction,
              part: fallback?.part ?? geom.parts[0].zone, bone: fallback?.bone ?? geom.parts[0].bone, centerDeg,
            };
          }
        }
      }
    }
    if (fallback) { delete fallback.score; return fallback; }
    return null;
  }

  function headRadiusDegFor(geom, origin) {
    if (!geom) return null;
    const dist = Math.max(0.01, core.vlen(core.vsub(geom.center, origin)));
    return Math.atan2(geom.headRadiusMeters, dist) * RAD2DEG;
  }

  // Angular radius around the head centre that covers the whole enemy hitbox silhouette.
  // Used for per-kill aim-path metrics so body-shot kills still count as settling on target
  // (the engine's own head-only approach lives in `lives`, untouched).
  function silhouetteRadiusDeg(geom, origin) {
    if (!geom || !geom.parts?.length) return 0;
    const centerDir = core.vnorm(core.vsub(geom.center, origin));
    let maxDeg = 0;
    for (const part of geom.parts) {
      const dist = Math.max(0.05, core.vlen(core.vsub(part.center, origin)));
      const off = core.offsetToPoint(origin, part.center, centerDir);
      const partDeg = Math.atan2(part.boundRadius || part.radius || 0.05, dist) * RAD2DEG;
      maxDeg = Math.max(maxDeg, off.total + partDeg);
    }
    return maxDeg;
  }

  function markSeen(id, bornTick, atTick, source = "sight") {
    try {
      const rec = actors.get(`${id}:${bornTick}`);
      if (!rec) return;
      const at = Number.isFinite(atTick) ? atTick : null;
      const src = typeof source === "string" && source ? source : "sight";
      if (src === "sight" && rec.sightedTick === null && at !== null) rec.sightedTick = at;
      rec.seen = true;
      if (rec.seenTick === null || (at !== null && at < rec.seenTick)) {
        rec.seenTick = at;
        rec.seenSource = src;
      } else if (rec.seenSource !== "sight" && src === "sight" && at !== null && at <= rec.seenTick) {
        rec.seenSource = "sight";
      }
    } catch (err) { noteError("markSeen", err); }
  }

  function wantsTrail(actor) {
    const rec = actors.get(keyOf(actor));
    return !!(rec && rec.seen && rec.killTick === null && !rec.expired && actor.alive);
  }

  function sample(actor, targetView, atTick) {
    try {
      const rec = actors.get(keyOf(actor));
      if (!rec || !rec.seen || rec.killTick !== null || rec.expired) return;
      const radiusDeg = (Number(targetView?.radius) || 0) * RAD2DEG;
      // Existing engine trail convention: ex = wrap(playerYaw - targetYaw)*cos(targetPitch)*deg
      // is positive when the crosshair is to the LEFT; we store x = +right, y = +above.
      const leftDeg = core.wrapAngle(player.yaw - targetView.yaw) * Math.cos(targetView.pitch) * RAD2DEG;
      const y = (player.pitch - targetView.pitch) * RAD2DEG;
      rec.trail.push({ tick: atTick, x: -leftDeg, y, radiusDeg });
      if (rec.trail.length > MAX_TRAIL) rec.trail.splice(0, rec.trail.length - MAX_TRAIL);
    } catch (err) { noteError("sample", err); }
  }

  // Decompose the crosshair aim error of a moving target into along-motion (ahead/behind) and
  // cross-track components. This keeps target motion from reading as generic static aim error:
  // +leadLagDeg = crosshair ahead of the target's motion; - = behind (lagging). Angles in degrees.
  function targetMotion(geom, origin, aimDir, rec) {
    if (!geom || !geom.center || !rec) return null;
    const rel = core.vsub(geom.center, origin);
    const dist = core.vlen(rel);
    if (dist < 0.1) return null;
    const f = core.vscale(rel, 1 / dist);
    let right = core.vcross(f, { x: 0, y: 1, z: 0 });
    if (core.vlen(right) < 1e-7) right = { x: 1, y: 0, z: 0 };
    right = core.vnorm(right);
    const up = core.vcross(right, f);
    const tv = rec.vel || { x: 0, y: 0, z: 0 };
    const pv = player.vel || { x: 0, y: 0, z: 0 };
    const rv = { x: tv.x - pv.x, y: tv.y - pv.y, z: tv.z - pv.z };
    const angH = Math.atan2(core.vdot(rv, right), dist) * RAD2DEG;
    const angV = Math.atan2(core.vdot(rv, up), dist) * RAD2DEG;
    const speed = Math.hypot(angH, angV);
    if (!(speed > 0.5)) return null;
    const aimCenter = core.offsetToPoint(origin, geom.center, aimDir);
    const uH = angH / speed, uV = angV / speed;
    const leadLag = aimCenter.h * uH + aimCenter.v * uV;
    const crossTrack = -aimCenter.h * uV + aimCenter.v * uH;
    const absLead = Math.abs(leadLag), absCross = Math.abs(crossTrack);
    const motionClass = absLead < 0.2 ? "inline" : absLead >= absCross * 0.8 ? (leadLag > 0 ? "ahead" : "behind") : "crossing";
    return {
      angularSpeedDegPerSec: core.roundTo(speed, 3),
      angularH: core.roundTo(angH, 3),
      angularV: core.roundTo(angV, 3),
      aimCenterH: core.roundTo(aimCenter.h, 3),
      aimCenterV: core.roundTo(aimCenter.v, 3),
      leadLagDeg: core.roundTo(leadLag, 3),
      crossTrackDeg: core.roundTo(crossTrack, 3),
      motionClass,
    };
  }

  function recordShot(e, snapshot) {
    if (!e || e.isoOrb) return; // iso orb shots are excluded by the engine's lives tracker too
    const t = Number.isFinite(e.tick) ? e.tick : tick;
    const timeSec = t * ts;
    const origin = e.origin && Number.isFinite(e.origin.x) ? e.origin : player.eye;
    const shotDirRaw = e.direction && Number.isFinite(e.direction.x) ? e.direction : core.directionFromYawPitch(player.yaw, player.pitch);
    const shotDir = core.vnorm(shotDirRaw);
    const aimDir = core.directionFromYawPitch(player.yaw, player.pitch);
    const hitActorId = e.hitActorId ?? null;
    const hit = hitActorId !== null;
    const actorsNow = snapshot.actors || [];

    let liveCount = 0, bestLive = null;
    if (!hit) {
      for (const a of actorsNow) {
        if (!a.alive) continue;
        liveCount += 1;
        const rec = ensureRec(a);
        const geom = getGeom(a, rec, t);
        if (!geom) continue;
        const aimRef = rayTargetVector(geom, origin, aimDir);
        if (!aimRef) continue;
        const cand = { rec, geom, aimRef };
        // Choose the enemy whose centre is closest to the crosshair (same idea as the engine's
        // lives tracker), within the attribution cone.  Pitch/yaw offsets come from the surface.
        if (aimRef.centerDeg <= core.ATTRIBUTION_LIMIT_DEG && (!bestLive || aimRef.centerDeg < bestLive.aimRef.centerDeg || (aimRef.centerDeg === bestLive.aimRef.centerDeg && aimRef.gapDeg < bestLive.aimRef.gapDeg))) bestLive = cand;
      }
    }

    const lastKill = recentKills.length ? recentKills[recentKills.length - 1] : null;
    let deadRef = null, sinceKillSec = Infinity;
    if (lastKill) {
      sinceKillSec = timeSec - lastKill.timeSec;
      if (sinceKillSec >= -0.001 && sinceKillSec <= spareWindowSec && lastKill.parts?.length) {
        deadRef = rayTargetVector({ parts: lastKill.parts, center: lastKill.center }, origin, aimDir);
      }
    }

    let kind, spareReason = null;
    let targetRec = null, geom = null, hitPart = null;
    let targetId = null, targetBorn = null, targetKey = null, templateId = null;
    let targetSpeedMps = null, targetMoving = null, targetRadiusDeg = null;
    let isFirstHit = false;

    if (hit) {
      kind = "hit";
      const targetActor = actorsNow.find((a) => a.id === hitActorId) || null;
      targetRec = targetActor ? ensureRec(targetActor) : latestById.get(hitActorId) || null;
      if (targetRec) {
        if (targetActor) geom = getGeom(targetActor, targetRec, t);
        targetId = targetRec.id; targetBorn = targetRec.bornTick; targetKey = targetRec.key; templateId = targetRec.templateId;
        targetSpeedMps = targetRec.speed; targetMoving = targetRec.moving;
        targetRadiusDeg = geom ? headRadiusDegFor(geom, origin) : null;
        if (!targetRec.seen || targetRec.seenTick === null) markSeen(targetRec.id, targetRec.bornTick, t, "hit");
        if (targetRec.firstShotTick === null) targetRec.firstShotTick = t;
        hitPart = e.hitPart || null;
        if (targetRec.firstHitTick === null) {
          targetRec.firstHitTick = t;
          targetRec.firstHitPart = hitPart;
          isFirstHit = true;
        }
        targetRec.shotCount += 1;
        targetRec.hitCount += 1;
        targetRec.lastHitPart = hitPart;
        if (hitPart === "head") targetRec.headHits += 1;
        targetRec.lastShotOrigin = origin;
      }
    } else {
      const outcome = core.classifyMissOutcome({
        liveAvailable: liveCount > 0,
        liveAimDeg: bestLive ? bestLive.aimRef.centerDeg : Infinity,
        recentKill: lastKill,
        sinceKillSec,
        deadAimDeg: deadRef ? deadRef.gapDeg : Infinity,
        windowSec: spareWindowSec,
      });
      if (outcome.kind === "miss" && bestLive) {
        kind = "miss";
        targetRec = bestLive.rec; geom = bestLive.geom;
        targetId = targetRec.id; targetBorn = targetRec.bornTick; targetKey = targetRec.key; templateId = targetRec.templateId;
        targetSpeedMps = targetRec.speed; targetMoving = targetRec.moving;
        targetRadiusDeg = headRadiusDegFor(geom, origin);
        if (!targetRec.seen || targetRec.seenTick === null) markSeen(targetRec.id, targetRec.bornTick, t, "shot");
        if (targetRec.firstShotTick === null) targetRec.firstShotTick = t;
        targetRec.shotCount += 1;
        targetRec.missCount += 1;
      } else if (outcome.kind === "spare" && outcome.spareReason === "after-kill" && lastKill) {
        kind = "spare"; spareReason = "after-kill";
        geom = lastKill.parts?.length ? { parts: lastKill.parts, center: lastKill.center, headRadiusMeters: null } : null;
        targetId = lastKill.actorId; targetBorn = lastKill.bornTick; targetKey = lastKill.key; templateId = lastKill.templateId;
        targetSpeedMps = 0; targetMoving = false; targetRadiusDeg = lastKill.headRadiusDeg;
        targetRec = actors.get(lastKill.key) || null;
        if (targetRec) targetRec.spares += 1;
      } else {
        kind = "spare"; spareReason = "no-target";
      }
    }

    // Direction of both the bullet and the crosshair relative to the nearest enemy surface.
    let shotRef = null, aimRef = null;
    if (geom && geom.parts?.length) {
      shotRef = rayTargetVector(geom, origin, shotDir);
      aimRef = rayTargetVector(geom, origin, aimDir);
    }
    const hOff = shotRef ? shotRef.h : null, vOff = shotRef ? shotRef.v : null, totalOff = shotRef ? shotRef.total : null;
    const direction = kind === "hit" ? "hit" : shotRef ? (shotRef.inside ? "center" : core.classifyDirection(hOff, vOff)) : null;
    const aimH = aimRef ? aimRef.h : null, aimV = aimRef ? aimRef.v : null, aimTotal = aimRef ? aimRef.total : null;
    const aimDirection = aimRef ? (aimRef.inside ? "center" : core.classifyDirection(aimH, aimV)) : null;
    const targetShotIndex = kind === "hit" || kind === "miss" ? targetRec.shotCount - 1 : null;
    const isFirstShot = targetShotIndex === 0;
    const recoilSpreadDeg = Math.acos(core.clamp(core.vdot(aimDir, shotDir), -1, 1)) * RAD2DEG;
    const recoilHeavy = recoilSpreadDeg > core.CLEAN_RECOIL_DEG;
    const trueAim = kind !== "spare" && player.blinded !== true && targetMoving === false && !recoilHeavy;
    const targetSeenTick = targetRec ? (targetRec.seenTick ?? targetRec.sightedTick ?? null) : null;
    const sinceSeenMs = targetSeenTick !== null && t >= targetSeenTick ? core.roundTo((t - targetSeenTick) * ts * 1000, 1) : null;
    const pSpeed = Number(player.velocity) || 0;
    const motion = (kind === "hit" || kind === "miss") && targetRec && geom && targetMoving === true ? targetMotion(geom, origin, aimDir, targetRec) : null;
    const aimCenterOff = geom?.center && (kind === "hit" || kind === "miss") ? core.offsetToPoint(origin, geom.center, aimDir) : null;
    const shotCenterOff = geom?.center && (kind === "hit" || kind === "miss") ? core.offsetToPoint(origin, geom.center, shotDir) : null;
    const centerH = aimCenterOff ? core.roundTo(aimCenterOff.h, 3) : null;
    const centerV = aimCenterOff ? core.roundTo(aimCenterOff.v, 3) : null;
    const centerT = aimCenterOff ? core.roundTo(aimCenterOff.total, 3) : null;

    const shot = {
      index: shotSeq++,
      tick: t,
      timeSec: core.roundTo(timeSec, 3),
      kind,
      hit,
      spare: kind === "spare",
      spareReason,
      targetId, targetBorn, targetKey, templateId,
      targetShotIndex, isFirstShot, isFirstHit,
      targetSeenTick, sinceSeenMs,
      h: core.roundTo(hOff, 3), v: core.roundTo(vOff, 3), total: core.roundTo(totalOff, 3), direction,
      aimH: core.roundTo(aimH, 3), aimV: core.roundTo(aimV, 3), aimTotal: core.roundTo(aimTotal, 3), aimDirection,
      gapDeg: core.roundTo(shotRef?.gapDeg, 3),
      part: shotRef?.part ?? null, bone: shotRef?.bone ?? null, hitPart: kind === "hit" ? hitPart : null,
      distanceM: geom?.center ? core.roundTo(core.vlen(core.vsub(geom.center, origin)), 3) : null,
      targetRadiusDeg: core.roundTo(targetRadiusDeg, 3),
      targetSpeedMps: core.roundTo(targetSpeedMps, 3), targetMoving,
      targetAngularSpeedDegPerSec: motion ? motion.angularSpeedDegPerSec : null,
      targetAngularH: motion ? motion.angularH : null, targetAngularV: motion ? motion.angularV : null,
      aimCenterH: centerH, aimCenterV: centerV, aimCenterTotal: centerT,
      shotCenterH: shotCenterOff ? core.roundTo(shotCenterOff.h, 3) : null,
      shotCenterV: shotCenterOff ? core.roundTo(shotCenterOff.v, 3) : null,
      shotCenterTotal: shotCenterOff ? core.roundTo(shotCenterOff.total, 3) : null,
      leadLagDeg: motion ? motion.leadLagDeg : null, crossTrackDeg: motion ? motion.crossTrackDeg : null,
      motionClass: motion ? motion.motionClass : null,
      playerMoving: pSpeed > 0.5, playerSpeedMps: core.roundTo(pSpeed, 3),
      blinded: player.blinded === true,
      spreadDeg: Number.isFinite(e.spreadDeg) ? core.roundTo(e.spreadDeg, 3) : null,
      firingDeg: Number.isFinite(e.firingDeg) ? core.roundTo(e.firingDeg, 3) : null,
      recoilSpreadDeg: core.roundTo(recoilSpreadDeg, 3),
      recoilHeavy, trueAim,
      afterKillMs: kind === "spare" && spareReason === "after-kill" ? Math.round(sinceKillSec * 1000) : null,
      killShot: false, killId: null,
    };
    shots.push(shot);
  }

  function recordKill(e, snapshot) {
    const t = Number.isFinite(e.tick) ? e.tick : tick;
    let targetActor = null;
    for (const a of snapshot.actors || []) if (a.id === e.actorId) { targetActor = a; break; }
    const rec = latestById.get(e.actorId) || (targetActor ? ensureRec(targetActor) : null);
    if (!rec || rec.killTick !== null) return;
    rec.killTick = t;
    rec.killId = ++killSeq;
    let geom = targetActor ? getGeom(targetActor, rec, t) : null;
    if (!geom) geom = null;

    // Link the killing shot (last hit on this enemy life at/before this tick).
    for (let i = shots.length - 1; i >= 0; i--) {
      const s = shots[i];
      if (s.targetKey === rec.key && s.tick <= t && s.kind === "hit") { s.killShot = true; s.killId = rec.killId; break; }
    }
    rec.lastHitPart = rec.lastHitPart ?? null;

    const origin = rec.lastShotOrigin || player.eye;
    let killHeadRadiusDeg = null;
    if (geom) {
      const dist = Math.max(0.01, core.vlen(core.vsub(geom.center, origin)));
      killHeadRadiusDeg = Math.atan2(geom.headRadiusMeters, dist) * RAD2DEG;
      if (rec.trail.length || rec.seen || rec.shotCount > 0) {
        const off = core.offsetToPoint(origin, geom.center, core.directionFromYawPitch(player.yaw, player.pitch));
        const last = rec.trail[rec.trail.length - 1];
        if (!last || last.tick < t) rec.trail.push({ tick: t, x: off.h, y: off.v, radiusDeg: killHeadRadiusDeg });
        else if (last.tick === t) { last.x = off.h; last.y = off.v; last.radiusDeg = killHeadRadiusDeg; }
      }
    }
    rec.killSpeed = rec.speed;
    rec.killMoving = rec.moving;
    rec.killParts = geom?.parts || null;
    rec.killCenter = geom?.center || null;
    rec.killHeadRadiusDeg = killHeadRadiusDeg;
    rec.killEnemyRadiusDeg = geom ? Math.max(killHeadRadiusDeg || 0, silhouetteRadiusDeg(geom, origin)) : killHeadRadiusDeg;
    recentKills.push({
      killId: rec.killId, actorId: rec.actorId, key: rec.key, bornTick: rec.bornTick, templateId: rec.templateId,
      timeSec: t * ts, atTick: t, center: geom?.center || null, parts: geom?.parts || [],
      headRadiusDeg: killHeadRadiusDeg ?? 1,
    });
    while (recentKills.length && t - recentKills[0].atTick > RECENT_KILL_TICKS) recentKills.shift();
    if (recentKills.length > 8) recentKills.splice(0, recentKills.length - 8);
    pendingKills.push(rec);
  }

  function observe(snapshot, events) {
    try {
      if (!snapshot) return;
      tick = snapshot.tick | 0;
      if (firstTick === null) firstTick = tick;
      lastTick = tick;
      const p = snapshot.player || {};
      let eye = null;
      try { eye = typeof h.eye === "function" ? h.eye(p) : null; } catch {}
      if (!eye || !Number.isFinite(eye.x)) eye = { x: p.position?.x ?? 0, y: (p.position?.y ?? 0) + (p.eyeHeight ?? 1.6), z: p.position?.z ?? 0 };
      player = {
        yaw: Number.isFinite(p.yaw) ? p.yaw : 0,
        pitch: Number.isFinite(p.pitch) ? p.pitch : 0,
        eye,
        velocity: Math.hypot(p.velocity?.x || 0, p.velocity?.y || 0, p.velocity?.z || 0),
        vel: { x: Number(p.velocity?.x) || 0, y: Number(p.velocity?.y) || 0, z: Number(p.velocity?.z) || 0 },
        blinded: ((p.blindUntil ?? 0) > tick * ts) || p.nearsight === 1,
      };
      geomCache = new Map();
      for (const a of snapshot.actors || []) {
        const rec = ensureRec(a);
        if (!a.alive) continue;
        const px = (a.position?.x || 0) + (a.offset?.x || 0);
        const py = (a.position?.y || 0) + (a.offset?.y || 0);
        const pz = (a.position?.z || 0) + (a.offset?.z || 0);
        if (rec.prevPos && rec.prevTick !== null && tick > rec.prevTick && tick - rec.prevTick <= 4) {
          const dt = (tick - rec.prevTick) * ts;
          const dx = px - rec.prevPos.x, dy = py - rec.prevPos.y, dz = pz - rec.prevPos.z;
          const dist = Math.hypot(dx, dy, dz);
          const speed = dist / dt;
          if (speed < 40) {
            rec.vel.x = rec.vel.x * 0.55 + (dx / dt) * 0.45;
            rec.vel.y = rec.vel.y * 0.55 + (dy / dt) * 0.45;
            rec.vel.z = rec.vel.z * 0.55 + (dz / dt) * 0.45;
            rec.speed = rec.speed * 0.55 + speed * 0.45;
            rec.moving = rec.speed > 0.35;
          }
        }
        rec.prevPos = { x: px, y: py, z: pz };
        rec.prevTick = tick;
      }
      const list = Array.isArray(events) ? events : [];
      // Shots first: a shot and a kill on the same tick belong to the shot before the kill update.
      for (const e of list) if (e && e.kind === "shot") recordShot(e, snapshot);
      for (const e of list) {
        if (!e || e.kind === "shot") continue;
        if (e.kind === "kill") recordKill(e, snapshot);
        else if (e.kind === "expired") {
          const rec = latestById.get(e.actorId);
          if (rec) { rec.expired = true; rec.expiredTick = e.tick; }
        }
      }
    } catch (err) { noteError("observe", err); }
  }

  // Trim a leading pre-aim hold before the actual approach.  If the window starts with a quiet
  // run (>= 62 ms below 1 deg/s) and the aim then moves meaningfully toward the target, the path
  // starts at the end of that quiet run.  Later pauses / corrections stay in the path.
  function trimApproachStart(samples, tickSeconds, radiusDeg) {
    const n = samples.length;
    if (n < 12) return { samples, holdMs: 0, trimmed: false };
    const speed = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      const dt = (samples[i].tick - samples[i - 1].tick) * tickSeconds;
      if (dt <= 0) continue;
      speed[i] = Math.hypot(samples[i].x - samples[i - 1].x, samples[i].y - samples[i - 1].y) / dt;
    }
    const QUIET_SPEED = 1.0, QUIET_TICKS = 8;
    let quietEnd = 0;
    for (let i = 1; i < n; i++) {
      if (speed[i] <= QUIET_SPEED) quietEnd = i;
      else break;
    }
    if (quietEnd + 1 >= QUIET_TICKS && quietEnd < n - 2) {
      let after = 0;
      for (let k = quietEnd + 1; k < n; k++) after += Math.hypot(samples[k].x - samples[k - 1].x, samples[k].y - samples[k - 1].y);
      if (after >= Math.max(0.25, (Number(radiusDeg) || 0) * 0.25)) {
        const cut = samples.slice(quietEnd);
        const holdMs = (cut[0].tick - samples[0].tick) * tickSeconds * 1000;
        return { samples: cut, holdMs: core.roundTo(holdMs, 1), trimmed: true };
      }
    }
    return { samples, holdMs: 0, trimmed: false };
  }

  function firstSeenErrorDegFor(rec) {
    const firstSeenRef = rec.seenTick ?? rec.sightedTick ?? null;
    if (firstSeenRef === null) return null;
    let firstSeenSample = null;
    for (const s of rec.trail || []) {
      if (s.tick >= firstSeenRef && (!firstSeenSample || s.tick < firstSeenSample.tick)) firstSeenSample = s;
    }
    return firstSeenSample ? core.roundTo(Math.hypot(firstSeenSample.x, firstSeenSample.y), 3) : null;
  }

  function finalizeKill(rec) {
    const t = rec.killTick;
    const all = rec.trail;
    const startLimit = Math.max(rec.seenTick ?? rec.firstShotTick ?? t, t - KILL_WINDOW_TICKS, all[0]?.tick ?? t);
    const windowed = all.filter((s) => s.tick >= startLimit && s.tick <= t);
    const effectiveRadius = Math.max(Number(rec.killEnemyRadiusDeg) || 0, Number(rec.killHeadRadiusDeg) || 0);
    const trimmed = trimApproachStart(windowed, ts, effectiveRadius);
    const samples = trimmed.samples;
    const trailSamples = effectiveRadius > 0 ? samples.map((s) => ({ ...s, radiusDeg: effectiveRadius })) : samples;
    const firstSeenErrorDeg = firstSeenErrorDegFor(rec);
    const approach = core.analyzeAimPath(trailSamples, { tickSeconds: ts, killTick: t, radiusDeg: effectiveRadius > 0 ? effectiveRadius : undefined });
    const trail = core.downsampleTrail(trailSamples, { tickSeconds: ts, killTick: t, maxPoints: 40 });
    const shotsForKill = shots.filter((s) => s.targetKey === rec.key && (s.kind === "hit" || s.kind === "miss"));
    const killShot = shots.find((s) => s.killId === rec.killId) || null;
    const sparesAfter = shots.filter((s) => s.targetKey === rec.key && s.kind === "spare" && s.tick >= t).length;
    const firstSeenTick = rec.seenTick ?? rec.sightedTick ?? null;
    const firstSeenSource = rec.seenSource ?? (rec.sightedTick != null ? "sight" : null);
    const firstSightedTick = rec.sightedTick ?? null;
    const firstShotTick = rec.firstShotTick ?? null;
    const firstHitTick = rec.firstHitTick ?? null;
    const diffMs = (a, b) => (a !== null && a !== undefined && b !== null && b !== undefined && b >= a) ? core.roundTo((b - a) * ts * 1000, 1) : null;
    const recoilHeavyShots = shotsForKill.filter((s) => s.recoilHeavy === true).length;
    const blindedShots = shotsForKill.filter((s) => s.blinded === true).length;
    const maxRecoilSpreadDeg = shotsForKill.reduce((m, s) => Math.max(m, Number(s.recoilSpreadDeg) || 0), 0);
    const sprayAffected = recoilHeavyShots > 0;
    return {
      id: rec.killId,
      actorId: rec.actorId,
      bornTick: rec.bornTick,
      templateId: rec.templateId,
      killTick: t,
      timeSec: core.roundTo(t * ts, 3),
      seenTick: rec.seenTick,
      firstSeenTick,
      firstSeenSource,
      firstSightedTick,
      firstSeenSec: firstSeenTick !== null ? core.roundTo(firstSeenTick * ts, 3) : null,
      firstSightedSec: firstSightedTick !== null ? core.roundTo(firstSightedTick * ts, 3) : null,
      firstShotTick,
      firstShotSec: firstShotTick !== null ? core.roundTo(firstShotTick * ts, 3) : null,
      firstHitTick,
      firstHitSec: firstHitTick !== null ? core.roundTo(firstHitTick * ts, 3) : null,
      firstHitPart: rec.firstHitPart ?? null,
      shots: shotsForKill.length,
      hits: rec.hitCount,
      misses: rec.missCount,
      headshots: rec.headHits,
      headshot: (killShot?.hitPart ?? rec.lastHitPart) === "head",
      hitPart: killShot?.hitPart ?? rec.lastHitPart ?? null,
      firstShotKill: shotsForKill.length === 1 && killShot?.kind === "hit" && killShot?.isFirstShot === true,
      // Timing chain (128 Hz ticks -> ms): first seen -> first shot -> first hit -> kill.
      seenToFirstShotMs: diffMs(firstSeenTick, firstShotTick),
      timeToFirstHitMs: diffMs(firstSeenTick, firstHitTick),
      sightToFirstHitMs: diffMs(firstSightedTick, firstHitTick),
      firstShotToFirstHitMs: diffMs(firstShotTick, firstHitTick),
      firstHitToKillMs: diffMs(firstHitTick, t),
      firstSeenErrorDeg,
      preAimHoldMs: trimmed.holdMs,
      timeToKillMs: diffMs(firstShotTick, t),
      acquisitionMs: diffMs(firstSeenTick, t),
      targetMoving: rec.killMoving === true,
      targetSpeedMps: core.roundTo(rec.killSpeed || 0, 3),
      recoilHeavyShots,
      sprayAffected,
      blindedShots,
      maxRecoilSpreadDeg: core.roundTo(maxRecoilSpreadDeg, 3),
      trueAimEligible: rec.killMoving !== true && !sprayAffected && blindedShots === 0,
      sparesAfter,
      trailStartMs: trail.length ? trail[0][0] : 0,
      trail,
      approach,
    };
  }

  function result() {
    try {
      if (!finalized) {
        finalized = true;
        for (const rec of pendingKills) {
          if (rec.killFinalized) continue;
          rec.killFinalized = true;
          finalizedKills.push(finalizeKill(rec));
        }
        finalizedKills.sort((a, b) => a.killTick - b.killTick);
      }
      const diffMs = (a, b) => (a !== null && a !== undefined && b !== null && b !== undefined && b >= a) ? core.roundTo((b - a) * ts * 1000, 1) : null;
      const targets = [...actors.values()]
        .filter((rec) => rec.seen || rec.seenTick !== null || rec.firstHitTick !== null || rec.killTick !== null)
        .sort((a, b) => (a.bornTick ?? 0) - (b.bornTick ?? 0) || a.actorId - b.actorId)
        .map((rec) => {
          const firstSeenTick = rec.seenTick ?? rec.sightedTick ?? null;
          const firstSightedTick = rec.sightedTick ?? null;
          const firstHitTick = rec.firstHitTick ?? null;
          return {
            key: rec.key, actorId: rec.actorId, bornTick: rec.bornTick, templateId: rec.templateId,
            firstSeenTick, firstSeenSource: rec.seenSource ?? (firstSightedTick !== null ? "sight" : null),
            firstSightedTick,
            firstSeenSec: firstSeenTick !== null ? core.roundTo(firstSeenTick * ts, 3) : null,
            firstSightedSec: firstSightedTick !== null ? core.roundTo(firstSightedTick * ts, 3) : null,
            firstShotTick: rec.firstShotTick ?? null,
            firstShotSec: rec.firstShotTick != null ? core.roundTo(rec.firstShotTick * ts, 3) : null,
            firstSeenErrorDeg: firstSeenErrorDegFor(rec),
            firstHitTick, firstHitSec: firstHitTick !== null ? core.roundTo(firstHitTick * ts, 3) : null,
            killTick: rec.killTick ?? null, killSec: rec.killTick != null ? core.roundTo(rec.killTick * ts, 3) : null,
            seenToFirstShotMs: diffMs(firstSeenTick, rec.firstShotTick),
            timeToFirstHitMs: diffMs(firstSeenTick, firstHitTick),
            sightToFirstHitMs: diffMs(firstSightedTick, firstHitTick),
            firstShotToFirstHitMs: diffMs(rec.firstShotTick, firstHitTick),
            firstHitToKillMs: diffMs(firstHitTick, rec.killTick),
            shots: rec.shotCount, hits: rec.hitCount, misses: rec.missCount, spares: rec.spares, expired: rec.expired === true,
            moving: rec.moving === true, speedMps: core.roundTo(rec.speed || 0, 3),
          };
        });
      const analysis = {
        version: core.VERSION,
        enabled: rules.scoring !== "tracking",
        tickSeconds: ts,
        meta,
        weapon: weaponName,
        firingRatePerSecond: fireRate,
        spareWindowMs: Math.round(spareWindowSec * 1000),
        scoring: rules.scoring ?? null,
        startedTick: firstTick,
        endedTick: lastTick,
        durationSec: firstTick !== null && lastTick !== null ? core.roundTo((lastTick - firstTick) * ts, 3) : 0,
        shots,
        kills: finalizedKills,
        targets,
      };
      if (error) analysis.error = error;
      analysis.summary = core.summarizeRound(analysis);
      return analysis;
    } catch (err) {
      noteError("result", err);
      const fallback = core.emptyAnalysis(meta);
      fallback.error = error;
      return fallback;
    }
  }

  return { observe, markSeen, wantsTrail, sample, result, meta };
}
