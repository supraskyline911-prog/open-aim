#!/usr/bin/env node
// Generates the six arena drills used by the flagship Sensitivity Finder.
// They are ordinary scenarios/ files: they appear in the lobby, run through the real round
// engine, and can also be played standalone. Re-run this file after changing the templates.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scenarios = path.join(root, "scenarios");
const NOW = "2026-12-24 12:00:00";
const code = (name) => crypto.createHash("sha1").update("aimlocal-set:" + name).digest("hex").slice(0, 16);

const sky = { skyColor: "#0c1a24", fogNear: 40, fogFar: 110, ambientIntensity: 2.3, keyLightIntensity: 1.4, lightingVersion: 2, fogEnabled: false };
const targetWalls = [
  { id: "ground", shape: "plane", position: { x: -0.4, y: -6, z: 0 }, rotationY: 0, size: { x: 40, y: 0.4, z: 45 }, color: "#232b35", collidable: true },
  { id: "backWall", shape: "box", position: { x: 2.7, y: 25, z: -21.4 }, rotationY: 0, size: { x: 55, y: 200, z: 0.4 }, color: "#2a3440", collidable: true },
  { id: "block-1", shape: "box", position: { x: -18, y: 25, z: -1.8 }, rotationY: 0, size: { x: 1, y: 200, z: 55 }, color: "#2a3440", collidable: true },
  { id: "block-2", shape: "box", position: { x: 18, y: 25, z: 6 }, rotationY: 0, size: { x: 1, y: 200, z: 55 }, color: "#2a3440", collidable: true },
];
const targetSpawn = { position: { x: 0, y: 5.3, z: 4.2 }, yaw: 0 };

function targetDoc({ name, duration, weapon, health = 40, width, height, z = -7.8, y = 5.8, maxAlive = 1, gap = 0, prevGap = 0 }) {
  const look = weapon === "operator" || weapon === "guardian" ? "sova" : "jett";
  return {
    schemaVersion: 2,
    meta: { id: "", name, seed: 20261224, createdAt: 0 },
    environment: sky,
    blocks: structuredClone(targetWalls),
    playerSpawn: structuredClone(targetSpawn),
    spawners: [{
      id: "target-area", name: "Targets", kind: "area", actorTemplateId: "target", position: { x: 0, y, z }, size: { x: width, y: height, z: 1 },
      maxAlive, spawnDelay: [0, 0], faceTarget: true, ...(gap ? { minAngularGap: gap } : {}), ...(prevGap ? { minAngularGapFromPrevious: prevGap } : {}),
    }],
    actors: [{ id: "target", name: "Target bot", body: { shape: "humanoid", headSize: 1, bodyWidth: 0.44, bodyHeight: 0, look }, color: "#ff4655", health, behaviors: [] }],
    rules: { duration, scoring: "clicking", weapon, playerMovable: false, fireMode: "single", playerDeath: "endRound", perfectAccuracy: true },
  };
}

const trackingBase = JSON.parse(fs.readFileSync(path.join(scenarios, "bot-tracking.json"), "utf8"));
const trackingDoc = structuredClone(trackingBase.scene.doc);
trackingDoc.meta = { id: "", name: "Sensitivity Finder — Strafe Tracking", seed: 20261224, createdAt: 0 };
trackingDoc.rules = { ...trackingDoc.rules, duration: 7, weapon: "vandal", playerMovable: false, fireMode: "hold", targetsInvincible: true, trackNoFire: true, trackMs: true, trackPct: true, targetPulse: false };
trackingDoc.actors[0].name = "Strafe bot";
// Moderate strafe speed (3.4 m/s) with short stops so the 7 s drill gives a useful tracking signal
// for both new and experienced players instead of saturating near the floor.
trackingDoc.actors[0].behaviors[0] = { kind: "strafe", speed: [3.4, 3.4], counterStrafe: true, dwell: [0.22, 0.4], travel: [5.2, 5.2], stopGo: { move: [0.65, 1.35], stop: [0.35, 0.65] } };
trackingDoc.spawners[0].position = { x: 0, y: 0.3, z: -8.6 };
trackingDoc.environment = { ...trackingDoc.environment, skyColor: "#0c1a24", ambientIntensity: 2.0 };

const defs = [
  {
    file: "sensitivity-finder-strafe-tracking.json", name: "Sensitivity Finder — Strafe Tracking", sort: 95,
    description: "Finder task: hold left mouse and keep the crosshair on a strafing bot for 7 seconds. Used to measure tracking precision and steadiness in the Sensitivity Finder; also playable on its own.",
    doc: trackingDoc,
  },
  {
    file: "sensitivity-finder-flick.json", name: "Sensitivity Finder — Flick", sort: 96,
    description: "Finder task: wide flick shots on one target at a time across a 21 m wall for 6 seconds. Used to find your fastest comfortable sensitivity; also playable on its own.",
    doc: targetDoc({ name: "Sensitivity Finder — Flick", duration: 6, weapon: "vandal", health: 40, width: 21, height: 7.2, y: 5.8 }),
  },
  {
    file: "sensitivity-finder-micro.json", name: "Sensitivity Finder — Micro Precision", sort: 97,
    description: "Finder task: small targets near the middle of the screen for 6 seconds. Measures micro-adjust precision and overshoot at your sensitivity; also playable on its own.",
    doc: targetDoc({ name: "Sensitivity Finder — Micro Precision", duration: 6, weapon: "vandal", health: 40, width: 3.4, height: 2.2, z: -13.8, y: 5.7 }),
  },
  {
    file: "sensitivity-finder-switching.json", name: "Sensitivity Finder — Target Switching", sort: 98,
    description: "Finder task: four targets active at once across a wide wall for 6 seconds. Measures target switching speed and accuracy; also playable on its own.",
    doc: targetDoc({ name: "Sensitivity Finder — Target Switching", duration: 6, weapon: "vandal", health: 40, width: 22, height: 7.2, y: 5.8, maxAlive: 4, gap: 9, prevGap: 13 }),
  },
  {
    file: "sensitivity-finder-ads.json", name: "Sensitivity Finder — ADS Flick", sort: 99,
    description: "Finder task: hold right mouse to aim down the Guardian's 1.5x sight and flick onto targets for 6 seconds. Used for ADS calibration in the Sensitivity Finder; also playable on its own.",
    doc: targetDoc({ name: "Sensitivity Finder — ADS Flick", duration: 6, weapon: "guardian", health: 60, width: 20, height: 7.2, y: 5.8 }),
  },
  {
    file: "sensitivity-finder-scope.json", name: "Sensitivity Finder — Scoped Precision", sort: 100,
    description: "Finder task: right-click once to look through the Operator's 2.5x scope and hit small targets for 8 seconds. Used for scope calibration in the Sensitivity Finder; also playable on its own.",
    doc: targetDoc({ name: "Sensitivity Finder — Scoped Precision", duration: 8, weapon: "operator", health: 80, width: 10.5, height: 5.4, z: -12.4, y: 5.4 }),
  },
];

for (const d of defs) {
  const c = code(d.name);
  const doc = structuredClone(d.doc);
  doc.meta.id = `set-${c}`;
  doc.meta.name = d.name;
  const item = {
    name: d.name, description: d.description, shareCode: c, sceneKey: `set-${c}`, mapId: null, type: "basic", sort: d.sort,
    status: 1, featured: false, playCount: 0, createTime: NOW, updateTime: NOW,
  };
  const scene = {
    name: item.name, description: item.description, shareCode: c, sceneKey: item.sceneKey, authorNickname: "openVaim", authorUid: "openvaim",
    blockCount: doc.blocks.length, createTime: NOW, updateTime: NOW, schemaVersion: 2, doc: JSON.stringify(doc),
  };
  item.docBytes = scene.docBytes = Buffer.byteLength(scene.doc, "utf8");
  fs.writeFileSync(path.join(scenarios, d.file), JSON.stringify({ item, scene }, null, 1) + "\n");
  console.log(`${d.file}  ${c}  ${item.name}`);
}
