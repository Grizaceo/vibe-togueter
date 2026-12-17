// Funnel play page: seat flow + mode-A frame rendering against the funnel.
// Reuses the shared client modules served by the funnel itself.
import { createSeatClient, tabKey } from "/seat.js";
import { createFrameDecoder } from "/frame-codec.js";
import { createInterpolator } from "/interpolate.js";
import { drawFrame } from "/render.js";

const params = new URLSearchParams(location.search);
const room = params.get("room") || "";
const seatToken = params.get("seat") || "";
const frames = params.get("frames") || "d1";
const proto = location.protocol === "https:" ? "wss" : "ws";
const ws = new WebSocket(`${proto}://${location.host}/ws?room=${encodeURIComponent(room)}&frames=${frames}`);
ws.binaryType = "arraybuffer";

const $ = (id) => document.getElementById(id);
const cv = $("cv"), ctx = cv.getContext("2d");
const voxlFrame = $("voxl");
const decoder = createFrameDecoder();
const interp = createInterpolator();
let view = null, world = null;
let delivery = "a";
let streamGranted = false;

const send = (msg) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
const feed = (text) => {
  const div = document.createElement("div");
  div.textContent = text;
  $("feed").prepend(div);
  while ($("feed").children.length > 40) $("feed").lastChild.remove();
};

const keyPromise = tabKey({ storage: localStorage });
const seat = createSeatClient({
  send,
  keyPromise,
  storage: localStorage,
  onSeat: ({ identity, reason }) => {
    $("who").textContent = identity ? `playing as ${identity.name}` : `waiting for a seat (${reason || "new"})`;
    $("unseat").classList.toggle("hidden", !identity);
    $("fallback").classList.toggle("hidden", !identity || identity.platform !== "web");
  },
  onCode: ({ code }) => { $("paircode").textContent = code; feed(`pair code: ${code}`); },
  onError: (reason) => feed("seat error: " + reason),
});

function paint() {
  requestAnimationFrame(paint);
  if (!view || delivery === "c") return;
  const sampled = interp.sample(performance.now()) || view;
  drawFrame(ctx, { ...sampled, world: world || sampled.world }, cv, world);
}
requestAnimationFrame(paint);

// Mode C: the room flipped to pixel streaming. The canvas hides and a
// voxl leg iframe takes over; the vault mints a short-lived signed grant
// on request and the funnel verifies it at the leg edge.
function setDelivery(mode) {
  delivery = mode === "c" ? "c" : "a";
  const streaming = delivery === "c";
  cv.classList.toggle("hidden", streaming);
  voxlFrame.classList.toggle("hidden", !streaming);
  if (!streaming) {
    voxlFrame.removeAttribute("src");
    streamGranted = false;
    return;
  }
  if (!streamGranted) {
    streamGranted = true;
    send({ t: "stream-request" });
  }
}

function applyState(state) {
  if (state.t === "resync") { send({ t: "resync" }); return; }
  view = state.view;
  world = state.view?.world || world;
  interp.push(view, performance.now());
}

ws.onmessage = async (event) => {
  // Frame plane first: k/d frames arrive as text (d1/legacy) or b1 binary.
  if (typeof event.data !== "string") {
    try { applyState(decoder.decode(event.data)); } catch {}
    return;
  }
  let msg;
  try { msg = JSON.parse(event.data); } catch { return; }
  if (msg.t === "k" || msg.t === "d") {
    try { applyState(decoder.decode(event.data)); } catch {}
    return;
  }
  if (msg.t === "state") { applyState(msg); return; }
  if (msg.t === "delivery") { setDelivery(msg.mode); return; }
  if (msg.t === "stream-grant" && msg.ok && msg.url && delivery === "c") {
    voxlFrame.src = msg.url;
    return;
  }
  if (await seat.handle(msg)) return;
  switch (msg.t) {
    case "welcome":
      if (msg.delivery) setDelivery(msg.delivery);
      break;
    case "waiting":
      $("waiting").classList.toggle("hidden", !msg.state);
      if (msg.state) $("waiting").textContent = msg.state.reason || "Game resetting — back in a moment…";
      break;
    case "game":
      if (msg.info?.name) document.title = msg.info.name + " — Vibe Arena";
      break;
    case "feed":
      feed(msg.text || msg.kind || "feed");
      break;
    case "pong": break;
    default: break;
  }
};
ws.onclose = () => { $("who").textContent = "disconnected — reload to rejoin"; };
ws.onopen = () => {
  if (seatToken) send({ t: "hello", seat: seatToken });
};

$("guest").onclick = () => seat.guest($("guestname").value.trim());
$("pair").onclick = () => seat.requestCode();
$("unseat").onclick = () => send({ t: "unseat" });
$("fallback").onclick = () => send({ t: "chat", text: "!fallback" });
