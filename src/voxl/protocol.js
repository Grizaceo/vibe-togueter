// voxl wire protocol constants and per-leg message policy, shared by the
// funnel edge, tests and docs. Verified against tembo/voxl src/server.rs and
// web/src/protocol.ts (2026-11-10); see docs/platform/MODE_C_VOXL.md §2.
//
// One WebSocket carries everything. Binary messages start with a type byte;
// text messages are JSON server->client and comma commands client->server.

// Binary type bytes (client -> server).
export const BIN_CLIP_IMAGE_UP = 0x11;
export const BIN_MIC_OPUS = 0x12;
export const BIN_MIC_PCM = 0x13;
export const CLIENT_BINARY_TYPES = new Set([BIN_CLIP_IMAGE_UP, BIN_MIC_OPUS, BIN_MIC_PCM]);

// Text commands a watch-only viewer may send — identical to voxl's own
// READ_ONLY_COMMANDS in server.rs: acks, video/audio toggles, keyframe
// requests and ping replies. Everything else acts on the desktop.
export const WATCH_COMMANDS = new Set(["a", "v", "au", "kf", "po"]);

// Every client->server text command that acts on the desktop (input,
// clipboard, microphone, resize). Kept for documentation and tests.
export const INPUT_COMMANDS = new Set(["m", "b", "s", "sp", "k", "r", "c", "mi", "sz"]);

// The command name of a client->server text message ("m,10,20" -> "m").
export function commandName(data) {
  if (typeof data !== "string") return null;
  const comma = data.indexOf(",");
  const cmd = comma < 0 ? data : data.slice(0, comma);
  return cmd.trim();
}

// May this viewer->guest message cross the funnel for the given access
// class? "watch" mirrors voxl --read-only per leg (voxl's own flag is
// server-wide, so the edge enforces it); "input" passes everything and is
// only minted for the session's active seat.
export function legMessageAllowed(access, data) {
  if (access === "input") return true;
  if (access !== "watch") return false;
  if (typeof data === "string") return WATCH_COMMANDS.has(commandName(data));
  return false; // every binary message acts on the desktop (clipboard/mic)
}

// HTTP paths the funnel may proxy from voxl's public surface through the
// guest conduit — the page shell and the assets its client loads. Agent APIs
// (/screenshot, /record, /wait, /files/*, /stats) and /ws are never proxied.
export const VOXL_HTTP_ALLOW = new Set([
  "/",
  "/index.html",
  "/client.js",
  "/worker.js",
  "/audio.js",
  "/mic.js",
  "/favicon.ico",
  "/inter.woff2",
  "/healthz",
]);
