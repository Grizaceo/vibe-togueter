// VM1 live-view tests (src/voxl/build-view.js): the read-only Codex view
// gets its own funnel room, watch-only grants verified at the edge, and a
// bridge ctl socket exactly like VM3's — but nothing here can mint input.
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { createFunnel } from "../src/funnel/index.js";
import { createBuildView } from "../src/voxl/build-view.js";
import { verifyStreamGrant } from "../src/voxl/grant.js";

const SECRET = "view-vault-secret-0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connectRaw(base, path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(base + path);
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
    ws.waitFor = (pred, timeoutMs = 4000) => {
      const hit = inbox.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((res, rej) => {
        waiters.push({
          pred, resolve: res,
          timer: setTimeout(() => rej(Error("recv timeout")), timeoutMs),
        });
      });
    };
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
    ws.on("unexpected-response", (req, res) => reject(Error("http " + res.statusCode)));
  });
}

test("build view: watch-only grants open legs; input can never be minted", async (t) => {
  const funnel = createFunnel({ vaultSecret: SECRET });
  await new Promise((r) => funnel.server.listen(0, "127.0.0.1", r));
  t.after(() => funnel.close());
  const port = funnel.server.address().port;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const httpUrl = `http://127.0.0.1:${port}`;

  const view = await createBuildView({ funnelUrl: wsUrl, vaultSecret: SECRET });
  t.after(() => view.close());
  assert.ok(view.room.startsWith("view-"));
  assert.ok(funnel.rooms.has(view.room), "view room was not created at the funnel");

  // The VM1 bridge registers its stream token and dials ctl.
  await view.registerStreamToken({ token: "vm1-st", ttlMs: 60000 });
  await sleep(30);
  const ctl = await connectRaw(wsUrl, `/ws/voxl-ctl?room=${view.room}&token=vm1-st`);
  t.after(() => ctl.close());

  // Studio asks for a view URL: signed watch grant on the view room.
  const grant = view.grantUrl({ sub: "studio" });
  const token = new URL(grant.url).searchParams.get("token");
  const checked = verifyStreamGrant(token, {
    publicKey: view.seats.publicKey, room: view.room,
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.claims.access, "watch", "build view must never mint input");
  assert.equal(checked.claims.sub, "studio");
  assert.ok(grant.exp - Date.now() <= 10 * 60 * 1000, "grant is short-lived");

  // The grant opens a real leg through the funnel edge.
  const legViewer = await connectRaw(
    wsUrl,
    `/voxl/${view.room}/ws?token=${token}`,
  );
  t.after(() => legViewer.close());
  const attach = await ctl.waitFor((m) => !m.isBinary && String(m.data).includes('"leg-attach"'));
  const legMsg = JSON.parse(String(attach.data));
  assert.equal(legMsg.access, "watch");
  const guest = await connectRaw(
    wsUrl,
    `/ws/voxl-leg?room=${view.room}&leg=${legMsg.leg}&token=${legMsg.token}`,
  );
  t.after(() => guest.close());
  await sleep(30);
  guest.send("dummy-frame");
  const got = await legViewer.waitFor((m) => !m.isBinary);
  assert.equal(String(got.data), "dummy-frame");

  // Watch filtering still applies on the Codex view: input dies at the edge.
  legViewer.send("m,1,2");
  legViewer.send("po,1"); // ping reply — watch-legal
  await sleep(60);
  const guestTexts = guest.inbox
    .filter((m) => !m.isBinary)
    .map((m) => String(m.data));
  assert.equal(guestTexts.includes("m,1,2"), false, "input reached the Codex view");
  assert.ok(guestTexts.includes("po,1"), "watch-legal command was dropped");

  // HTTP entry requires the grant and serves through the conduit.
  // Answer the proxied request before awaiting the fetch (no deadlock).
  const pageP = ctl.waitFor((m) => !m.isBinary && String(m.data).includes('"path":"/"'));
  const fetchP = fetch(`${httpUrl}/voxl/${view.room}/?token=${token}`);
  const req = JSON.parse(String((await pageP).data));
  ctl.send(JSON.stringify({
    t: "http-res", id: req.id, status: 200,
    headers: { "content-type": "text/html" },
    body: Buffer.from("<html>codex</html>").toString("base64"),
  }));
  const res = await fetchP;
  assert.equal(res.status, 200);
  assert.match(await res.text(), /codex/);
});
