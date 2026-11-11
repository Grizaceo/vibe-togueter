// Mode-C funnel edge tests (docs/platform/MODE_C_VOXL.md §4-§6): real
// localhost sockets, fake bridge. Proves video legs only exist through the
// funnel, grants are verified at the edge, watch legs cannot push input or
// binary bytes, the http conduit is allowlisted + cookie-scoped, seat
// revocation kills legs, delivery mode broadcasts, and frame stalls reach
// the vault. No voxl/Xvfb/QEMU anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createFunnel } from "../src/funnel/index.js";
import { FunnelChannel } from "../src/vm3/channel.js";
import { SeatAuthority, generateSeatKey } from "../src/seats.js";
import { issueStreamGrant } from "../src/voxl/grant.js";

const SECRET = "test-vault-secret-0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startFunnel(t, opts = {}) {
  const funnel = createFunnel({ vaultSecret: SECRET, ...opts });
  await new Promise((r) => funnel.server.listen(0, "127.0.0.1", r));
  const port = funnel.server.address().port;
  t.after(() => funnel.close());
  return { funnel, url: `ws://127.0.0.1:${port}`, httpUrl: `http://127.0.0.1:${port}` };
}

// Raw socket helper: keeps text AND binary frames plus close codes.
function connectRaw(base, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base + path);
    const inbox = [];
    const waiters = [];
    ws.on("message", (data, isBinary) => {
      const msg = { data, isBinary };
      inbox.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w.pred(msg)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
        }
      }
    });
    ws.inbox = inbox;
    ws._closeCode = null;
    ws.on("close", (code) => { ws._closeCode = code; });
    ws.waitFor = (pred, timeoutMs = 4000) => {
      const hit = inbox.find((m) => pred(m));
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        const w = {
          pred,
          resolve: res,
          timer: setTimeout(() => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            rej(Error("recv timeout"));
          }, timeoutMs),
        };
        waiters.push(w);
      });
    };
    ws.waitText = (substr, timeoutMs) =>
      ws.waitFor((m) => !m.isBinary && String(m.data).includes(substr), timeoutMs);
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("unexpected-response", (req, res) => reject(Error("http " + res.statusCode)));
  });
}
const sendJson = (ws, obj) => ws.send(JSON.stringify(obj));
// Close code that is safe even when the socket already closed before we
// attached the listener (the common race in refusal tests).
const closeCode = (ws) =>
  ws._closeCode !== null
    ? Promise.resolve(ws._closeCode)
    : new Promise((r) => ws.on("close", (c) => r(c)));
const once = (channel, type, ms = 4000) =>
  Promise.race([
    new Promise((r) => channel.on(type, r)),
    new Promise((_, rej) => setTimeout(() => rej(Error("once " + type + " timeout")), ms)),
  ]);

async function vault(t, url, room, seats) {
  const channel = new FunnelChannel({
    url, room, secret: SECRET,
    seatKey: seats.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  });
  await channel.connect();
  t.after(() => channel.close());
  return channel;
}
const grant = (seats, room, access, sub = "twitch:v1") =>
  issueStreamGrant(seats.privateKey, { room, sub, access, ttlMs: 60000 }).token;

async function attachBridge(t, url, channel, room, token = "st-1") {
  channel.send({ t: "stream-token", token, exp: Date.now() + 60000 });
  await sleep(30);
  const ctl = await connectRaw(url, `/ws/voxl-ctl?room=${room}&token=${token}`);
  t.after(() => ctl.close());
  return ctl;
}

// Waits for a leg-attach on the ctl socket; returns the LATEST one so
// sequential legs in one test don't re-match the first.
async function nextLegAttach(ctl, access = null) {
  const isAttach = (m) =>
    !m.isBinary &&
    String(m.data).includes('"leg-attach"') &&
    (access === null || String(m.data).includes(`"access":"${access}"`));
  // Already-buffered attaches count too.
  const buffered = ctl.inbox.filter(isAttach).at(-1);
  if (buffered) return JSON.parse(String(buffered.data));
  const msg = await ctl.waitFor(isAttach);
  return JSON.parse(String(msg.data));
}

test("ctl requires a registered stream token; legs splice viewer<->guest", async (t) => {
  const { url } = await startFunnel(t);
  const room = "room-v1";
  const seats = new SeatAuthority({ room, key: generateSeatKey() });
  const channel = await vault(t, url, room, seats);

  // No stream token registered: ctl is refused.
  const bad = await connectRaw(url, `/ws/voxl-ctl?room=${room}&token=nope`);
  const badCode = await closeCode(bad);
  assert.equal(badCode, 4003);

  const ctl = await attachBridge(t, url, channel, room);

  // Viewer leg with a valid watch grant.
  const gWatch = grant(seats, room, "watch");
  const viewer = await connectRaw(url, `/voxl/${room}/ws?token=${gWatch}`);
  t.after(() => viewer.close());
  const attach = await nextLegAttach(ctl);
  assert.equal(attach.access, "watch");
  assert.ok(attach.leg && attach.token);

  // Guest leg with the funnel-minted leg token splices the pair.
  const guest = await connectRaw(
    url,
    `/ws/voxl-leg?room=${room}&leg=${attach.leg}&token=${attach.token}`,
  );
  t.after(() => guest.close());
  await sleep(30);

  // guest -> viewer passes through (dummy "video" bytes, text and binary).
  guest.send("k,1");
  const got = await viewer.waitFor((m) => !m.isBinary && String(m.data) === "k,1");
  assert.equal(String(got.data), "k,1");
  const bin = Buffer.from([0x01, 0x02, 0x03]);
  guest.send(bin);
  const gotBin = await viewer.waitFor((m) => m.isBinary);
  assert.deepEqual(Buffer.from(gotBin.data), bin);

  // watch leg: input commands AND binary are dropped before voxl.
  viewer.send("m,10,20");
  viewer.send("kf,1");
  viewer.send(Buffer.from([0x11, 9, 9])); // clipboard upload attempt
  const allowed = await guest.waitFor((m) => !m.isBinary && String(m.data) === "kf,1");
  assert.equal(String(allowed.data), "kf,1");
  await sleep(60);
  assert.equal(
    guest.inbox.some((m) => !m.isBinary && String(m.data).includes("m,10,20")),
    false,
    "watch leg input command reached the guest",
  );
  assert.equal(
    guest.inbox.some((m) => m.isBinary),
    false,
    "watch leg binary reached the guest",
  );

  // input leg: the driver seat passes everything.
  const gInput = grant(seats, room, "input", "twitch:driver");
  const driver = await connectRaw(url, `/voxl/${room}/ws?token=${gInput}`);
  t.after(() => driver.close());
  const attach2 = await nextLegAttach(ctl, "input");
  assert.equal(attach2.access, "input");
  const guest2 = await connectRaw(
    url,
    `/ws/voxl-leg?room=${room}&leg=${attach2.leg}&token=${attach2.token}`,
  );
  t.after(() => guest2.close());
  await sleep(30);
  driver.send("m,10,20");
  const drv = await guest2.waitFor((m) => !m.isBinary && String(m.data) === "m,10,20");
  assert.equal(String(drv.data), "m,10,20");

  viewer.close();
  driver.close();
  guest.close();
  guest2.close();
});

test("bad grants, missing ctl and bad leg tokens are refused at the edge", async (t) => {
  const { url } = await startFunnel(t);
  const room = "room-v2";
  const seats = new SeatAuthority({ room, key: generateSeatKey() });
  const channel = await vault(t, url, room, seats);

  // Forged grant: dies before any leg exists.
  const forged = await connectRaw(url, `/voxl/${room}/ws?token=vs1.forged.forged`);
  const c1 = await closeCode(forged);
  assert.equal(c1, 4003);
  // Grant for a different room.
  const other = issueStreamGrant(new SeatAuthority({ room: "elsewhere" }).privateKey, {
    room: "elsewhere", sub: "web:x", access: "watch",
  }).token;
  const wrongRoom = await connectRaw(url, `/voxl/${room}/ws?token=${other}`);
  const c2 = await closeCode(wrongRoom);
  assert.equal(c2, 4003);
  // Valid grant but no bridge attached yet.
  const g = grant(seats, room, "watch");
  const noBridge = await connectRaw(url, `/voxl/${room}/ws?token=${g}`);
  const c3 = await closeCode(noBridge);
  assert.equal(c3, 4503);

  const ctl = await attachBridge(t, url, channel, room);
  const viewer = await connectRaw(url, `/voxl/${room}/ws?token=${g}`);
  const attach = await nextLegAttach(ctl);
  // Wrong leg token dies; the viewer leg is dropped too.
  const badGuest = await connectRaw(
    url,
    `/ws/voxl-leg?room=${room}&leg=${attach.leg}&token=forged`,
  );
  const c4 = await closeCode(badGuest);
  assert.equal(c4, 4003);
  const c5 = await closeCode(viewer);
  assert.equal(c5, 4003);
});

test("http conduit proxies allowlisted assets with grant + view ticket", async (t) => {
  const { url, httpUrl } = await startFunnel(t);
  const room = "room-v3";
  const seats = new SeatAuthority({ room, key: generateSeatKey() });
  const channel = await vault(t, url, room, seats);
  const ctl = await attachBridge(t, url, channel, room);
  const g = grant(seats, room, "watch");

  // Entry page requires a grant and plants a path-scoped cookie.
  // The fetch must not be awaited before the proxied request is answered —
  // that would deadlock against the conduit timeout.
  const pageP = ctl.waitFor((m) => !m.isBinary && String(m.data).includes('"path":"/"'));
  const fetchP = fetch(`${httpUrl}/voxl/${room}/?token=${g}`);
  const req1 = JSON.parse(String((await pageP).data));
  assert.equal(req1.path, "/");
  ctl.send(JSON.stringify({
    t: "http-res", id: req1.id, status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: Buffer.from("<html>voxl</html>").toString("base64"),
  }));
  const page = await fetchP;
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  const cookie = page.headers.get("set-cookie");
  assert.match(cookie, /va_voxl=/);
  assert.match(cookie, new RegExp(`Path=/voxl/${room}`));
  assert.match(await page.text(), /voxl/);

  // Subresource with the cookie passes; without it is refused.
  const assetP = ctl.waitFor((m) => !m.isBinary && String(m.data).includes('"path":"/client.js"'));
  const fetchAssetP = fetch(`${httpUrl}/voxl/${room}/client.js`, {
    headers: { cookie: cookie.split(";")[0] },
  });
  const req2 = JSON.parse(String((await assetP).data));
  assert.equal(req2.path, "/client.js");
  ctl.send(JSON.stringify({
    t: "http-res", id: req2.id, status: 200,
    headers: { "content-type": "text/javascript" },
    body: Buffer.from("//client").toString("base64"),
  }));
  const asset = await fetchAssetP;
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), "//client");

  const noAuth = await fetch(`${httpUrl}/voxl/${room}/client.js`);
  assert.equal(noAuth.status, 403);
  const noGrant = await fetch(`${httpUrl}/voxl/${room}/`);
  assert.equal(noGrant.status, 403);
  // Agent APIs are never proxied even with a grant.
  const shot = await fetch(`${httpUrl}/voxl/${room}/screenshot?token=${g}`);
  assert.equal(shot.status, 404);
});

test("delivery mode broadcasts and seat revocation kills stream legs", async (t) => {
  const { url } = await startFunnel(t);
  const room = "room-v4";
  const seats = new SeatAuthority({ room, key: generateSeatKey() });
  const channel = await vault(t, url, room, seats);
  const ctl = await attachBridge(t, url, channel, room);

  const viewerWs = await connectRaw(url, `/ws?room=${room}`);
  const welcome = await viewerWs.waitFor((m) => !m.isBinary && String(m.data).includes('"welcome"'));
  assert.ok(String(welcome.data).includes('"delivery":"a"'));

  // Vault flips delivery to C: every viewer socket gets the message —
  // nobody is dropped by the mode change itself.
  channel.send({ t: "room", msg: { t: "delivery", mode: "c" } });
  const del = await viewerWs.waitFor(
    (m) => !m.isBinary && String(m.data).includes('"t":"delivery"') && String(m.data).includes('"mode":"c"'),
  );
  assert.ok(String(del.data).includes('"mode":"c"'));

  // A seated viewer's stream leg dies when the seat is revoked.
  const g = grant(seats, room, "watch", "twitch:revokee");
  const legViewer = await connectRaw(url, `/voxl/${room}/ws?token=${g}`);
  const attach = await nextLegAttach(ctl);
  const legGuest = await connectRaw(
    url,
    `/ws/voxl-leg?room=${room}&leg=${attach.leg}&token=${attach.token}`,
  );
  await sleep(30);
  channel.send({ t: "seat-revoke", sub: "twitch:revokee" });
  const legClosed = await closeCode(legViewer);
  assert.equal(legClosed, 4004);
  const guestClosed = await closeCode(legGuest);
  assert.ok([1000, 4004, 1001].includes(guestClosed));

  viewerWs.close();
  legViewer.close();
  legGuest.close();
});

test("frame stall while game link lives reports delivery-stall once", async (t) => {
  let fakeNow = 100000;
  const { url } = await startFunnel(t, { stallMs: 80, now: () => fakeNow });
  const room = "room-v5";
  const channel = new FunnelChannel({ url, room, secret: SECRET });
  await channel.connect();
  t.after(() => channel.close());

  channel.send({ t: "game-token", token: "gt-1", exp: fakeNow + 60000 });
  await sleep(30);
  const game = await connectRaw(url, "/ws/game?room=room-v5&token=gt-1&inc=1");
  t.after(() => game.close());
  await once(channel, "game-attached");

  const stallP = once(channel, "delivery-stall", 4000);
  game.send(JSON.stringify({ t: "frame", view: { bg: "#000", world: { w: 10, h: 10 }, layers: [], hud: [] } }));
  await sleep(20);
  fakeNow += 500; // frames stopped; game still sends health below
  game.send(JSON.stringify({ t: "health", ok: true }));
  const stall = await stallP;
  assert.equal(stall.room, room);
  assert.equal(stall.mode, "a");

  // One report per episode: more health lines do not re-report.
  let second = null;
  channel.on("delivery-stall", (m) => { second = m; });
  fakeNow += 500;
  game.send(JSON.stringify({ t: "health", ok: true }));
  await sleep(50);
  assert.equal(second, null);
  // A fresh frame re-arms detection.
  game.send(JSON.stringify({ t: "frame", view: { bg: "#000", world: { w: 10, h: 10 }, layers: [], hud: [] } }));
  await sleep(20);
  fakeNow += 500;
  const stall2P = once(channel, "delivery-stall", 4000);
  game.send(JSON.stringify({ t: "health", ok: true }));
  await stall2P;
});
