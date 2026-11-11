// Guest agent: the only process the VM3 image runs for va-game sessions.
// It dials OUT to the funnel game endpoint (VM3 never accepts inbound),
// receives va-game/1 lines plus `load`/`stop` control messages, and bridges
// them to the game worker's JSON-lines stdio. No game code runs on the
// controller host; this file ships inside the VM image.
// Env: VA_FUNNEL_URL (ws(s)://host), VA_ROOM, VA_GAME_TOKEN,
//      VA_STREAM_TOKEN (optional: enables the mode-C voxl bridge),
//      VA_GAME_FILE (optional path to a baked game source),
//      VA_WORKER (default /app/game-worker.js),
//      VA_BRIDGE (default /app/voxl-bridge.js),
//      VA_VIEW_FEED (optional: renderer feed URL for mode C).
import { spawn } from "node:child_process";
import fs from "node:fs";

const FUNNEL = process.env.VA_FUNNEL_URL;
const ROOM = process.env.VA_ROOM;
const TOKEN = process.env.VA_GAME_TOKEN;
const STREAM_TOKEN = process.env.VA_STREAM_TOKEN || "";
const WORKER = process.env.VA_WORKER || "/app/game-worker.js";
const BRIDGE = process.env.VA_BRIDGE || "/app/voxl-bridge.js";
const GAME_FILE = process.env.VA_GAME_FILE || "";
const VIEW_FEED = process.env.VA_VIEW_FEED || "";
const RETRY_MS = 1000;
const MAX_BUFFER = 4 * 1024 * 1024;

// Mode-C renderer feed: latest display list, throttled to ~30/s. Fire and
// forget — a missed post just means one stale frame in the pixel stream.
let lastFeed = 0;
function postView(view) {
  const t = Date.now();
  if (t - lastFeed < 33) return;
  lastFeed = t;
  fetch(`${VIEW_FEED.replace(/\/+$/, "")}/view`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ view }),
  }).catch(() => {});
}

if (!FUNNEL || !ROOM || !TOKEN) {
  console.error("guest-agent: VA_FUNNEL_URL, VA_ROOM and VA_GAME_TOKEN are required");
  process.exit(2);
}

// Mode-C bridge: independent of the game worker so the pixel stream keeps
// running through va-game/1 resets and native (adapter-less) games. It
// dials out to the funnel ctl endpoint with the per-incarnation stream
// token; viewers only ever reach it through the funnel's leg relay.
let bridge = null;
if (STREAM_TOKEN) {
  bridge = spawn(process.execPath, ["--experimental-vm-modules", BRIDGE], {
    stdio: ["ignore", "inherit", "inherit"],
    env: process.env,
  });
  bridge.on("exit", () => {
    bridge = null;
  });
}

let child = null;
let buffer = "";

function startWorker() {
  if (child) return;
  child = spawn(process.execPath, ["--experimental-vm-modules", WORKER], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { PATH: "/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8" },
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    if (buffer.length > MAX_BUFFER) {
      child.kill("SIGKILL");
      process.exit(3);
    }
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      // Mode-C feed: display lists flow worker -> funnel on this path, so
      // the renderer feed taps outbound frame/ready lines only.
      if (VIEW_FEED && (line.startsWith('{"t":"frame"') || line.startsWith('{"t":"ready"'))) {
        try {
          const m = JSON.parse(line);
          if (m?.view && typeof m.view === "object") postView(m.view);
        } catch {}
      }
      if (ws.readyState === 1) ws.send(line);
    }
  });
  child.on("exit", () => {
    child = null;
    // The worker only exits on stop or failure; either way the agent's job
    // for this incarnation is done.
    process.exit(0);
  });
  if (GAME_FILE) {
    try {
      const source = fs.readFileSync(GAME_FILE, "utf8");
      child.stdin.write(JSON.stringify({ op: "load", source }) + "\n");
    } catch (error) {
      console.error("guest-agent: cannot read game file: " + error.message);
      child.kill("SIGKILL");
      process.exit(4);
    }
  }
}

const wsUrl = `${FUNNEL.replace(/\/+$/, "")}/ws/game?room=${encodeURIComponent(ROOM)}&token=${encodeURIComponent(TOKEN)}`;
let ws = null;
let closed = false;

function connect() {
  if (closed) return;
  ws = new WebSocket(wsUrl);
  ws.onmessage = (event) => {
    const line = String(event.data ?? "");
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {}
    if (msg?.t === "load" && typeof msg.source === "string") {
      startWorker();
      if (child && !child.stdin.destroyed)
        child.stdin.write(JSON.stringify({ op: "load", source: msg.source }) + "\n");
      return;
    }
    if (msg?.t === "stop") {
      closed = true;
      child?.kill("SIGKILL");
      bridge?.kill("SIGTERM");
      ws.close();
      return;
    }
    // va-game/1 platform->game line: forward verbatim to the worker.
    if (!child) startWorker();
    if (child && !child.stdin.destroyed) child.stdin.write(line + "\n");
  };
  ws.onclose = (event) => {
    // 4003 = token rejected: game tokens are single-use per incarnation, so a
    // reconnect can never succeed — this VM's job is already over.
    if (!closed && event?.code !== 4003) setTimeout(connect, RETRY_MS).unref?.();
  };
  ws.onerror = () => {};
}
connect();
