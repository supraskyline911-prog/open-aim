// Raw mouse input for openVaim Linux.
//
// The Chromium build inside Electron refuses requestPointerLock({unadjustedMovement:true}) on
// both X11 and Wayland, so locked mouse movement comes back with compositor pointer
// acceleration. This module runs the small Rust helper in tools/rawinput (bundled in the
// AppImage at resources/rawinput/openvaim-rawinput), which reads REL_X/REL_Y straight from
// /dev/input/event* and streams exact counts to the renderer. The game then ignores the
// accelerated browser deltas and feeds these raw counts into its shared mouse ring, giving
// the same 0.07 deg/count (per VALORANT sensitivity) mapping as Raw Input on Windows.
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { spawn } = require("child_process");

const SPAWN_TIMEOUT_MS = 1200;
const RESTART_DELAY_MS = 1500;

function helperPath() {
  if (process.env.OPENVAIM_RAWINPUT_BIN) return process.env.OPENVAIM_RAWINPUT_BIN;
  if (require("electron").app.isPackaged) return path.join(process.resourcesPath, "rawinput", "openvaim-rawinput");
  const root = path.resolve(__dirname, "..", "tools", "rawinput");
  return [path.join(root, "target", "release", "openvaim-rawinput"), path.join(root, "openvaim-rawinput")]
    .find((p) => fs.existsSync(p)) || path.join(root, "target", "release", "openvaim-rawinput");
}

function createRawInput({ getWindow, logger = console } = {}) {
  const testMode = process.env.OPENVAIM_RAW_TEST === "1";
  const state = { available: false, devices: [], error: "", running: false, deltas: 0, dropped: 0, source: helperPath(), testMode };
  let child = null;
  let readyWaiters = [];
  let stopping = false;
  let restartTimer = null;

  const settleReady = () => { for (const fn of readyWaiters.splice(0)) fn(); };

  function handleLine(line) {
    if (line.startsWith("RDY")) {
      const list = line.slice(3).trim();
      state.devices = list ? list.split(",").filter(Boolean) : [];
      if (state.devices.length) {
        state.available = true;
        state.error = "";
        state.running = true;
      } else if (!state.running) {
        state.available = false;
      }
      if (!state.loggedReady) {
        state.loggedReady = true;
        logger.log(`RAW INPUT: ${state.devices.length ? state.devices.join(", ") : "no physical mouse devices found"}`);
      }
      settleReady();
      return;
    }
    const parts = line.split(" ");
    if (parts.length < 3) return;
    const dx = Number(parts[0]);
    const dy = Number(parts[1]);
    const tUs = Number(parts[2]);
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(tUs) || (dx === 0 && dy === 0)) return;
    const win = getWindow && getWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    state.deltas++;
    // t is the helper's realtime timestamp in epoch milliseconds, on the same clock as the
    // renderer's performance.timeOrigin + performance.now().
    win.webContents.send("aim:rawmouse", dx, dy, tUs / 1000);
  }

  function launch() {
    if (stopping) return;
    const bin = helperPath();
    state.source = bin;
    if (!fs.existsSync(bin)) {
      state.available = false;
      state.error = `raw input helper missing: ${bin}`;
      logger.warn(`RAW INPUT: ${state.error}`);
      settleReady();
      return;
    }
    let proc;
    try {
      proc = spawn(bin, [], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    } catch (err) {
      state.available = false;
      state.error = String(err.message || err);
      settleReady();
      return;
    }
    child = proc;
    state.running = true;
    state.loggedReady = false;
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", handleLine);
    proc.stderr.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) logger.log(text.split(/\r?\n/).map((l) => "RAW INPUT: " + l.replace(/^rawinput: /, "")).join("\n"));
    });
    proc.on("error", (err) => {
      state.error = String(err.message || err);
      state.available = false;
      state.running = false;
      settleReady();
    });
    proc.on("exit", (code, signal) => {
      if (child === proc) child = null;
      state.running = false;
      if (state.available) state.error = `raw input helper exited (${signal || code})`;
      // Keep the last device list only if it was healthy and we are restarting; otherwise the
      // page falls back to browser movement.
      state.available = false;
      settleReady();
      if (!stopping) {
        if (!state.loggedExit) {
          state.loggedExit = true;
          logger.log(`RAW INPUT: helper exited (${signal || code}), restarting`);
        }
        clearTimeout(restartTimer);
        restartTimer = setTimeout(() => { state.loggedExit = false; launch(); }, RESTART_DELAY_MS);
      }
    });
  }

  function start() {
    if (testMode) {
      // Headless test harness: the renderer injects exact counts through rawMouse.testDelta.
      state.available = true; state.devices = ["test"]; state.source = "test"; state.running = true;
      return Promise.resolve({ ...state });
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve({ ...state }); };
      readyWaiters.push(finish);
      const timer = setTimeout(finish, SPAWN_TIMEOUT_MS);
      launch();
    });
  }

  function stop() {
    stopping = true;
    clearTimeout(restartTimer);
    if (child) { try { child.kill("SIGTERM"); } catch {} child = null; }
    state.running = false;
    state.available = false;
  }

  return { state, start, stop, helperPath };
}

module.exports = { createRawInput };
