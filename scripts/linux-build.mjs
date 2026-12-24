#!/usr/bin/env node
// Build the single Linux deliverable: app/dist/openVaim-CachyOS-x86_64.AppImage
// 1. training-set.json from scenarios/, 2. Rust raw input helper, 3. electron-builder AppImage.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "..", "app");
const root = path.resolve(here, "..");
const run = (cmd, args, cwd) => {
  console.log(`\n$ ${cmd} ${args.join(" ")}  (${path.relative(root, cwd) || "."})`);
  execFileSync(cmd, args, { cwd, stdio: "inherit", env: { ...process.env, ELECTRON_RUN_AS_NODE: "" } });
};

if (!fs.existsSync(path.join(appDir, "node_modules", "electron-builder"))) {
  run("npm", ["install", "--no-audit", "--no-fund"], appDir);
}
run(process.execPath, [path.join(here, "build-scenarios.mjs")], appDir);
run("cargo", ["build", "--release"], path.join(root, "tools", "rawinput"));
run(path.join(appDir, "node_modules", ".bin", "electron-builder"), ["--linux", "AppImage", "--publish", "never"], appDir);
const out = path.join(appDir, "dist", "openVaim-CachyOS-x86_64.AppImage");
if (!fs.existsSync(out)) throw new Error("AppImage was not produced: " + out);
// Ship only the AppImage: drop electron-builder's unpacked staging folder and debug file.
fs.rmSync(path.join(appDir, "dist", "linux-unpacked"), { recursive: true, force: true });
fs.rmSync(path.join(appDir, "dist", "builder-debug.yml"), { force: true });
const st = fs.statSync(out);
console.log(`\nBuilt ${out} (${(st.size / 1048576).toFixed(1)} MiB)`);
console.log(`sha256 ${execFileSync("sha256sum", [out], { encoding: "utf8" }).split(/\s+/)[0]}`);
