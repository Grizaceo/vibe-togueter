// Mode-C delivery tests at host level: the whole vault stack (channel,
// manager, session, viewers) plus a fake backend whose "VM" runs a game
// agent double AND a voxl-bridge double. Proves the done condition — a
// forced mode-A failure flips the room to C without dropping a single
// viewer socket — plus grant minting, leg relay end-to-end and the
// stream-cmd reaching the bridge. No voxl/Xvfb/QEMU anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { createFunnel } from "../src/funnel/index.js";
import { createVm3Host, bundledImageSpec } from "../src/vm3/host.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET = "delivery-vault-secret-0123456789";
const ROOM = "delivery-room";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Game agent double: identical role to vm3-conformance's — speaks va-game/1
// to /ws/game and bridges the real worker. Plus a voxl bridge double that
// owns /ws/voxl-ctl and answers leg-attach/http like src/vm3/voxl-bridge.js.
class GuestDouble {
  constructor(agent) {
    this.agent = agent;
    this.child = null;
    this.ws = null;
    this.ctl = null;
    this.legs = new Map();
    this.streamOps = [];
    this.outbuf = "";
    this.pending = [];
    this.suppressFrames = false; // forced mode-A failure: link lives, frames die
  }
  start() {
    const base = this.agent.funnelUrl;
    this.ws = new WebSocket(
      `${base}/ws/game?room=${encodeURIComponent(this.agent.room)}&token=${encodeURIComponent(this.agent.token)}`,
    );
    this.ws.on("open", () => {
      for (const line of this.pending.splice(0)) this.ws.send(line);
    });
    this.ws.on("message", (d) => this.onLine(String(d)));
    this.ws.on("close", () => this.killWorker());
    this.ws.on("error", () => {});
    if (this.agent.streamToken) this.startCtl();
  }
  send(line) {
    if (this.suppressFrames) {
      try {
        const m = JSON.parse(line);
        if (m?.t === "frame" || m?.t === "ready") return;
      } catch {}
    }
    if (this.ws?.readyState === 1) this.ws.send(line);
    else this.pending.push(line);
  }
  onLine(line) {
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (msg?.t === "load" && typeof msg.source === "string") {
      this.spawnWorker();
      this.child.stdin.write(JSON.stringify({ op: "load", source: msg.source }) + "\n");
      return;
    }
    if (msg?.t === "stop") {
      this.killWorker();
      this.ws?.close();
      return;
    }
    if (!this.child) this.spawnWorker();
    if (this.child && !this.child.stdin.destroyed) this.child.stdin.write(line + "\n");
  }
  spawnWorker() {
    if (this.child) return;
    this.child = spawn(process.execPath, ["--experimental-vm-modules", path.join(ROOT, "src", "game-worker.js")], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.outbuf += chunk;
      let end;
      while ((end = this.outbuf.indexOf("\n")) >= 0) {
        const line = this.outbuf.slice(0, end);
        this.outbuf = this.outbuf.slice(end + 1);
        if (line) this.send(line);
      }
    });
    this.child.on("exit", () => this.killWorker());
  }
  killWorker() {
    try { this.child?.kill("SIGKILL"); } catch {}
    this.child = null;
  }
  // ---- voxl bridge double -------------------------------------------------
  startCtl() {
    const url =
      this.agent.funnelUrl.replace(/^ws/, "http") +
      `/ws/voxl-ctl?room=${encodeURIComponent(this.agent.room)}&token=${encodeURIComponent(this.agent.streamToken)}`;
    this.ctl = new WebSocket(url);
    this.ctl.on("message", (d) => this.onCtl(String(d)));
    this.ctl.on("close", () => {
      for (const leg of this.legs.values()) leg.close();
      this.legs.clear();
    });
    this.ctl.on("error", () => {});
  }
  onCtl(line) {
    let msg = null;
    try { msg = JSON.parse(line); } catch {}
    if (!msg) return;
    if (msg.t === "leg-attach") {
      const legWs = new WebSocket(
        this.agent.funnelUrl.replace(/^ws/, "http") +
          `/ws/voxl-leg?room=${encodeURIComponent(this.agent.room)}&leg=${encodeURIComponent(msg.leg)}&token=${encodeURIComponent(msg.token)}`,
      );
      legWs.on("open", () => this.legs.set(msg.leg, legWs));
      legWs.on("message", (d) => {
        // Dummy "voxl": echoes a marker frame back so tests see pixels flow.
        legWs.send("v,1," + Buffer.from(d).toString("hex").slice(0, 40));
      });
      legWs.on("close", () => this.legs.delete(msg.leg));
      legWs.on("error", () => {});
      return;
    }
    if (msg.t === "leg-detach") {
      this.legs.get(msg.leg)?.close();
      this.legs.delete(msg.leg);
      return;
    }
    if (msg.t === "http") {
      this.ctl.send(JSON.stringify({
        t: "http-res", id: msg.id, status: 200,
        headers: { "content-type": "text/html" },
        body: Buffer.from("<html>bridge</html>").toString("base64"),
      }));
      return;
    }
    if (msg.t === "stream") this.streamOps.push(msg);
  }
  destroy() {
    this.killWorker();
    try { this.ws?.close(); } catch {}
    try { this.ctl?.close(); } catch {}
    for (const leg of this.legs.values()) leg.close();
  }
}

function makeVmBackend() {
  const vms = new Map();
  const guests = new Set();
  let seq = 0;
  return {
    name: "fake-vm",
    vms,
    guests,
    async create({ name, image, agent }) {
      const vm = { id: "vm-" + (++seq), name, image, status: "running" };
      vms.set(vm.id, vm);
      const guest = new GuestDouble(agent);
      guests.add(guest);
      guest.start();
      vm.guest = guest;
      return vm;
    },
    async status(vm) {
      return vms.get(vm.id)?.status ?? "missing";
    },
    async destroy(vm) {
      const found = vms.get(vm.id);
      if (!found) return { confirmed: false };
      found.status = "destroyed";
      found.guest?.destroy();
      guests.delete(found.guest);
      return { confirmed: true, terminalStatus: "destroyed" };
    },
  };
}

function wsConnect(url, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url + path);
    const inbox = [];
    ws.on("message", (d) => {
      try { inbox.push(JSON.parse(d.toString())); } catch {}
    });
    ws._next = 0;
    ws.waitFor = (pred, ms = 8000) => {
      for (let i = ws._next; i < inbox.length; i++)
        if (pred(inbox[i])) { ws._next = i + 1; return Promise.resolve(inbox[i]); }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(Error("waitFor timeout")), ms);
        const onMsg = (d) => {
          let m;
          try { m = JSON.parse(d.toString()); } catch { return; }
          // Consume everything buffered so far: the matched message is the
          // last inbox entry and older entries must not re-match later scans.
          if (pred(m)) { clearTimeout(timer); ws.off("message", onMsg); ws._next = inbox.length; res(m); }
        };
        ws.on("message", onMsg);
      });
    };
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function wsConnectRaw(url, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url + path);
    ws.binaryType = "arraybuffer";
    const inbox = [];
    const waiters = [];
    ws.on("message", (data, isBinary) => {
      const m = { data, isBinary };
      inbox.push(m);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.pred(m)) { waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(m); }
      }
    });
    ws.inbox = inbox;
    ws.waitFor = (pred, ms = 8000) => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        waiters.push({
          pred, resolve: res,
          timer: setTimeout(() => rej(Error("raw waitFor timeout")), ms),
        });
      });
    };
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

test("mode C: forced A failure flips the room without dropping players", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "va-vm3-del-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const funnel = createFunnel({ vaultSecret: SECRET, stallMs: 60 });
  await new Promise((r) => funnel.server.listen(0, "127.0.0.1", r));
  t.after(() => funnel.close());
  const port = funnel.server.address().port;
  const funnelUrl = `ws://127.0.0.1:${port}`;
  const httpUrl = `http://127.0.0.1:${port}`;

  const backend = makeVmBackend();
  const stack = await createVm3Host({
    backend,
    funnelUrl,
    room: ROOM,
    vaultSecret: SECRET,
    images: {
      default: {
        ...bundledImageSpec({ key: "default", dir: "games/community-grove", root: ROOT }),
        agent: { funnelUrl },
      },
    },
    journalDir: dir,
    attachTimeoutMs: 15000,
    statusPollMs: 0,
    modeC: { enabled: true },
    feed: () => {},
    handleChat: () => {},
  });
  t.after(() => stack.close().catch(() => {}));
  await stack.open();
  assert.equal(stack.host.delivery, "a");

  // Viewer seats as a player and receives mode-A frames.
  const viewer = await wsConnect(funnelUrl, `/ws?room=${ROOM}&frames=d1`);
  await viewer.waitFor((m) => m.t === "challenge");
  const { token } = stack.seats.issue({
    sub: "twitch:driver1", name: "Drv", plat: "twitch", roles: ["viewer"], seat: "player",
  });
  viewer.send(JSON.stringify({ t: "hello", seat: token }));
  await viewer.waitFor((m) => m.t === "seat" && m.ok === true);
  await viewer.waitFor((m) => m.t === "k" || m.t === "d", 10000);

  // The bridge double connected ctl with the stream token.
  const guest = [...backend.guests][0];
  assert.ok(guest.ctl, "bridge never dialed /ws/voxl-ctl");
  await sleep(50);

  // Manual switch: same viewer socket survives, mode broadcasts, bridge
  // receives stream start.
  await stack.setDelivery("c", "test");
  assert.equal(stack.host.delivery, "c");
  const del = await viewer.waitFor((m) => m.t === "delivery" && m.mode === "c");
  assert.equal(del.mode, "c");
  assert.equal(viewer.readyState, 1, "viewer socket dropped on mode change");
  await sleep(50);
  assert.ok(guest.streamOps.some((o) => o.op === "start"), "stream-cmd never reached bridge");

  // Viewer asks for a stream grant; the vault mints a signed watch URL.
  viewer.send(JSON.stringify({ t: "stream-request" }));
  const grantMsg = await viewer.waitFor((m) => m.t === "stream-grant");
  assert.equal(grantMsg.ok, true);
  // SDK session is running: input stays on the va-game/1 path, so even the
  // driver seat gets a watch leg — voxl input is for native games only.
  assert.equal(grantMsg.access, "watch");
  const grantToken = new URL(grantMsg.url).searchParams.get("token");
  assert.ok(grantToken?.startsWith("vs1."));

  // The leg relays through the funnel: viewer leg -> ctl leg-attach ->
  // bridge dials guest leg -> bytes flow both ways.
  const legViewer = await wsConnectRaw(
    httpUrl.replace("http", "ws"),
    `/voxl/${ROOM}/ws?token=${grantToken}`,
  );
  t.after(() => legViewer.close());
  await sleep(80); // leg-attach -> bridge dial -> splice
  assert.equal(guest.legs.size, 1, "bridge did not dial the guest leg");
  legViewer.send("kf,1"); // watch-legal command reaches the "voxl" double
  const echo = await legViewer.waitFor((m) => !m.isBinary || m.isBinary, 4000);
  assert.ok(echo, "no bytes came back through the leg");

  // Forced mode-A failure: the worker keeps running but its frames stop —
  // exactly the "display path dead, game link alive" stall the funnel
  // detects. A health line then proves liveness and triggers the switch.
  await stack.setDelivery("a", "reset-for-stall-test");
  await viewer.waitFor((m) => m.t === "delivery" && m.mode === "a");
  guest.suppressFrames = true;
  await sleep(120); // let _lastFrameAt age past stallMs (60)
  // A protocol-valid health line: proves the game link is alive while
  // frames stay suppressed, which is exactly the stall signature.
  guest.ws.send(JSON.stringify({ t: "health", tick: 1, players: 1 }));
  // The funnel reports the stall; the vault flips to C automatically.
  await viewer.waitFor((m) => m.t === "delivery" && m.mode === "c", 8000);
  assert.equal(stack.host.delivery, "c", "stall did not trigger mode C");
  assert.equal(viewer.readyState, 1, "viewer dropped by the A->C switch");
  assert.equal(legViewer.readyState, 1, "stream leg dropped by the A->C switch");
});
