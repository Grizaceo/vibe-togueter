// Mode-C guest bridge tests (src/vm3/voxl-bridge.js): everything injected —
// fake spawn, fake WebSocket, fake fetch, real localhost feed server only.
// Proves the mandated voxl argv, the ctl/leg/http conduit protocol, the
// second-layer watch filtering, and stream lifecycle. No voxl/Xvfb/QEMU.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VoxlBridge, voxlArgs } from "../src/vm3/voxl-bridge.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeWS {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closed = false;
    FakeWS.instances.push(this);
    queueMicrotask(() => {
      if (this.closed) return;
      this.readyState = 1;
      this.onopen?.();
    });
  }
  send(data) {
    if (this.readyState === 1) this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
  emit(data) {
    this.onmessage?.({ data });
  }
  static reset() {
    FakeWS.instances = [];
  }
  static find(fragment) {
    return FakeWS.instances.find((w) => w.url.includes(fragment));
  }
}

function fakeSpawn() {
  const calls = [];
  const children = [];
  const spawn = (cmd, args, opts) => {
    const child = {
      cmd, args, opts, killed: [], exited: false,
      kill(sig) { this.killed.push(sig); this.exited = true; queueMicrotask(() => this.onExit?.(sig)); },
      on(ev, fn) { if (ev === "exit") this.onExit = fn; return this; },
    };
    calls.push(child);
    children.push(child);
    return child;
  };
  return { spawn, calls, children };
}

function fakeFetch() {
  const calls = [];
  // Buffer.from(str).buffer exposes the whole pool slab — slice the exact
  // byte range or the "asset" comes back as unrelated pooled memory.
  const bytes = Buffer.from("//client-js");
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const fetchImpl = async (url) => {
    calls.push(url);
    return {
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "text/javascript" : null) },
      arrayBuffer: async () => body,
    };
  };
  return { fetchImpl, calls };
}

function makeEnv(extra = {}) {
  const webDir = fs.mkdtempSync(path.join(os.tmpdir(), "va-web-"));
  fs.writeFileSync(path.join(webDir, "render.js"), "export function drawFrame(){}");
  return {
    VA_FUNNEL_URL: "http://funnel.test",
    VA_ROOM: "room-b",
    VA_STREAM_TOKEN: "st-1",
    VA_VIEW_FEED: "http://127.0.0.1:1",
    VA_FEED_PORT: "0",
    VA_VOXL_PORT: "16901",
    VA_WEB_DIR: webDir,
    ...extra,
  };
}

test("voxlArgs carries the mandated flags and never --read-only", () => {
  const args = voxlArgs({ addr: "127.0.0.1:6901", password: "pw", allowedOrigin: "https://funnel.test" });
  assert.ok(args.includes("--enable-clipboard=false"));
  assert.ok(args.includes("--allowed-origins"));
  assert.ok(args.includes("https://funnel.test"));
  assert.ok(args.includes("--password"));
  assert.ok(args.includes("pw"));
  assert.ok(!args.includes("--read-only"), "server-wide read-only would block the driver seat");
  assert.throws(() => voxlArgs({ addr: "x", password: "" }));
});

test("bridge dials ctl, splices legs and re-filters watch traffic", async (t) => {
  FakeWS.reset();
  const { spawn, calls } = fakeSpawn();
  const { fetchImpl } = fakeFetch();
  const bridge = new VoxlBridge({
    env: makeEnv(), spawn, WebSocketImpl: FakeWS, fetchImpl, log: () => {},
  });
  t.after(() => bridge.stop());
  assert.equal(await bridge.start(), true);
  await sleep(5);

  const ctl = FakeWS.find("/ws/voxl-ctl");
  assert.ok(ctl, "bridge did not dial the control socket");
  assert.ok(ctl.url.includes("room=room-b"));
  assert.ok(ctl.url.includes("token=st-1"));
  assert.ok(ctl.sent.some((d) => String(d).includes('"hello"')));

  // Funnel tells the bridge to attach a watch leg.
  ctl.emit(JSON.stringify({ t: "leg-attach", leg: "L1", access: "watch", token: "legtok", exp: 9 }));
  await sleep(10);

  // voxl spawned once, loopback only, with the per-incarnation password.
  const voxl = calls.find((c) => c.cmd === "voxl");
  assert.ok(voxl, "voxl was not spawned");
  assert.ok(voxl.args.some((a) => a.startsWith("127.0.0.1:")));
  assert.ok(voxl.args.includes("--enable-clipboard=false"));

  const local = FakeWS.find("127.0.0.1:16901/ws");
  const leg = FakeWS.find("/ws/voxl-leg");
  assert.ok(local && leg, "leg sockets missing");
  assert.ok(leg.url.includes("leg=L1") && leg.url.includes("token=legtok"));

  // Watch leg: input command and binary are dropped at the bridge too.
  leg.emit("m,10,20");
  leg.emit("kf,1");
  leg.emit(new Uint8Array([0x11, 1]));
  assert.equal(local.sent.some((d) => String(d) === "m,10,20"), false);
  assert.equal(local.sent.some((d) => d instanceof Uint8Array || typeof d !== "string"), false);
  assert.ok(local.sent.some((d) => String(d) === "kf,1"));

  // voxl -> viewer passes bytes through untouched.
  const vid = new Uint8Array([0, 0, 0, 5, 1, 2, 3]);
  local.emit(vid.buffer);
  assert.ok(leg.sent.some((d) => d === vid.buffer || Buffer.from(d).equals(Buffer.from(vid))));

  // leg-detach closes both sides.
  ctl.emit(JSON.stringify({ t: "leg-detach", leg: "L1" }));
  await sleep(5);
  assert.equal(bridge.legs.size, 0);
});

test("input leg passes everything; http conduit proxies allowlisted paths", async (t) => {
  FakeWS.reset();
  const { spawn } = fakeSpawn();
  const { fetchImpl, calls: fetchCalls } = fakeFetch();
  const bridge = new VoxlBridge({
    env: makeEnv(), spawn, WebSocketImpl: FakeWS, fetchImpl, log: () => {},
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await sleep(5);
  const ctl = FakeWS.find("/ws/voxl-ctl");

  ctl.emit(JSON.stringify({ t: "leg-attach", leg: "L2", access: "input", token: "t2", exp: 9 }));
  await sleep(10);
  const leg = FakeWS.find("leg=L2");
  const local = FakeWS.find("127.0.0.1:16901/ws");
  leg.emit("m,1,2");
  leg.emit(new Uint8Array([0x12, 7])); // mic upload — input seat may send
  assert.ok(local.sent.some((d) => String(d) === "m,1,2"));
  assert.ok(local.sent.length >= 2);

  // http conduit: allowlisted path proxied with the local voxl password.
  ctl.emit(JSON.stringify({ t: "http", id: 7, method: "GET", path: "/client.js" }));
  await sleep(10);
  assert.equal(fetchCalls.length, 1);
  assert.ok(fetchCalls[0].includes("/client.js"));
  assert.ok(fetchCalls[0].includes("token="), "voxl local auth missing");
  const res = ctl.sent.map((d) => { try { return JSON.parse(d); } catch { return null; } })
    .find((m) => m?.t === "http-res" && m.id === 7);
  assert.equal(res.status, 200);
  assert.equal(Buffer.from(res.body, "base64").toString(), "//client-js");

  // Non-allowlisted path never reaches fetch.
  ctl.emit(JSON.stringify({ t: "http", id: 8, method: "GET", path: "/screenshot" }));
  await sleep(5);
  assert.equal(fetchCalls.length, 1);
  const res8 = ctl.sent.map((d) => { try { return JSON.parse(d); } catch { return null; } })
    .find((m) => m?.t === "http-res" && m.id === 8);
  assert.equal(res8.status, 404);
});

test("stream start spawns renderer stack; stop kills it; feed serves views", async (t) => {
  FakeWS.reset();
  const { spawn, calls } = fakeSpawn();
  const { fetchImpl } = fakeFetch();
  const bridge = new VoxlBridge({
    env: makeEnv(), spawn, WebSocketImpl: FakeWS, fetchImpl, log: () => {},
  });
  t.after(() => bridge.stop());
  await bridge.start();
  await sleep(5);
  const ctl = FakeWS.find("/ws/voxl-ctl");
  assert.equal(calls.length, 0, "nothing spawned before stream start");

  ctl.emit(JSON.stringify({ t: "stream", op: "start", reason: "test" }));
  await sleep(5);
  const names = calls.map((c) => c.cmd);
  assert.ok(names.includes("voxl"));
  assert.ok(names.includes("Xvfb"));
  assert.ok(names.includes("chromium"));
  const browser = calls.find((c) => c.cmd === "chromium");
  assert.ok(browser.args.some((a) => a.includes("127.0.0.1:")), "browser has no feed URL");

  // Feed roundtrip on the real localhost server.
  if (!bridge.feedServer.listening)
    await new Promise((r) => bridge.feedServer.once("listening", r));
  const port = bridge.feedServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  const view = JSON.stringify({ view: { bg: "#123", layers: [], hud: [] } });
  const post = await fetch(base + "/view", { method: "POST", body: view });
  assert.equal(post.status, 204);
  const got = await fetch(base + "/view");
  assert.equal(await got.text(), view);
  const page = await fetch(base + "/");
  assert.match(await page.text(), /mode C renderer/);
  const render = await fetch(base + "/render.js");
  assert.match(await render.text(), /drawFrame/);

  ctl.emit(JSON.stringify({ t: "stream", op: "stop" }));
  await sleep(5);
  assert.ok(calls.every((c) => c.killed.length > 0), "children not killed on stop");
});
