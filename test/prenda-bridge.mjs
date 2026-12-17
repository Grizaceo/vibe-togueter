import { test } from "node:test";
import assert from "node:assert/strict";
import { PrendaChatBridge } from "../src/prenda-chat-bridge.js";
import { createChatCommands } from "../src/server/chat-commands.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// fetch mock: /health ok, /chat records bodies, /events streams SSE frames.
function mockFetch({ sseFrames = [], chatReply = { ok: true } } = {}) {
  const calls = [];
  const encoder = new TextEncoder();
  return {
    calls,
    chatBodies: () =>
      calls.filter((c) => c.url.endsWith("/chat")).map((c) => JSON.parse(c.options.body)),
    impl: async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).endsWith("/health"))
        return Response.json({ ok: true, connected: true });
      if (String(url).endsWith("/events")) {
        const stream = new ReadableStream({
          start(controller) {
            for (const f of sseFrames) controller.enqueue(encoder.encode(`data: ${JSON.stringify(f)}\n\n`));
            // stays open; abort ends it
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (String(url).endsWith("/chat")) {
        assert.equal(options.method, "POST");
        return Response.json(chatReply);
      }
      return new Response("nf", { status: 404 });
    },
  };
}

test("prenda bridge: commandName/accepts classify chat text", () => {
  const b = new PrendaChatBridge({ fetchImpl: async () => { throw 0; } });
  assert.equal(b.commandName("!sell"), "sell");
  assert.equal(b.commandName("!OFERTA 300"), "oferta");
  assert.equal(b.commandName("!offer 500"), "offer");
  assert.equal(b.commandName("!idea foo"), null);
  assert.equal(b.commandName("hola que tal"), null);
  assert.equal(b.accepts("!sell"), true);
  assert.equal(b.accepts("!unknowncmd"), false);
  assert.equal(b.accepts("texto libre"), true);
  assert.equal(b.accepts(""), false);
});

test("prenda bridge: start health-checks then streams SSE into onLine", async () => {
  const mock = mockFetch({
    sseFrames: [
      { kind: "arena-line", user: { name: "Fan", source: "twitch" }, customerId: "cc1", text: "¡Hola!" },
      { kind: "deal-closed", result: "sold", deal: { price: 210 } },
      { kind: "deal-update", note: "noisy" }, // must NOT be relayed
      { kind: "unrelated" },
    ],
  });
  const b = new PrendaChatBridge({ fetchImpl: mock.impl });
  const lines = [];
  b.onLine = (m) => lines.push(m);
  const st = await b.start("http://127.0.0.1:8430");
  assert.equal(st.enabled, true);
  await sleep(80); // let SSE frames flush
  assert.equal(b.state.connected, true);
  assert.deepEqual(lines.map((l) => l.kind), ["arena-line", "deal-closed"]);
  b.stop();
  assert.equal(b.status().enabled, false);
});

test("prenda bridge: command posts chat and rate-limits per user", async () => {
  const mock = mockFetch();
  const b = new PrendaChatBridge({ fetchImpl: mock.impl, now: () => 100000 });
  await b.start("http://127.0.0.1:8430");
  const r1 = await b.command("!sell", { source: "twitch", user: "Fan", id: "u1" });
  assert.equal(r1.ok, true);
  const body = mock.chatBodies()[0];
  assert.equal(body.user.name, "Fan");
  assert.equal(body.user.source, "twitch");
  assert.equal(body.user.id, "u1");
  assert.equal(body.text, "!sell");
  // same user inside cooldown -> dropped locally, no second POST
  const before = mock.chatBodies().length;
  const r2 = await b.command("!offer 100", { source: "twitch", user: "Fan", id: "u1" });
  assert.equal(r2, null);
  assert.equal(mock.chatBodies().length, before);
  // different user passes
  const r3 = await b.command("!sell", { source: "kick", user: "Other", id: "k2" });
  assert.equal(r3.ok, true);
  b.stop();
});

test("prenda bridge: refuses non-HTTPS non-loopback URLs", async () => {
  const b = new PrendaChatBridge({ fetchImpl: async () => Response.json({}) });
  await assert.rejects(() => b.start("http://evil.example.com"), /HTTPS/);
  await assert.rejects(() => b.start("https://user:pw@x.example.com"), /Invalid/);
});

// ---- chat-commands integration (real bridge + mock game HTTP) ----

function chatHarness({ prendaArena = null, publicURL = "https://arena.example.com", ownerUser = null } = {}) {
  const mock = mockFetch({
    sseFrames: [
      { kind: "arena-line", user: { name: "Fan", source: "twitch" }, customerId: "cc1", text: "¡Hola! Vendo una bici" },
      { kind: "deal-closed", result: "sold", deal: { price: 150 } },
    ],
  });
  const prendaBridge = new PrendaChatBridge({ fetchImpl: mock.impl });
  const replies = [];
  const feed = [];
  const handle = createChatCommands({
    ROOT: "/tmp/fixture",
    TWITCH_CHANNEL: "owner",
    getPublicURL: () => publicURL,
    replies: { twitch: (t) => replies.push(t) },
    chatEffects: { command: () => ({ handled: false }), blocked: false },
    host: { gameDir: "other", safeCall: () => false, chat: () => false },
    feed: (kind, text) => feed.push({ kind, text }),
    remoteGames: { entries: [] },
    teeBridge: {},
    ideaRounds: { propose: () => ({ duplicate: true }) },
    requireNoPendingArtifact: () => {},
    predictions: {},
    approvalDelegation: {},
    requestFallback: () => {},
    prendaBridge,
    prendaArena,
  });
  return { handle, replies, feed, mock, prendaBridge };
}

// chatPrincipal marks the broadcaster via platform tags; emulate owner by
// checking how identity.js derives it before writing owner-path tests.
import { chatPrincipal } from "../src/identity.js";

test("chat commands: !sell is forwarded to the pawnshop bridge and consumed", async () => {
  const h = chatHarness();
  await h.prendaBridge.start("http://127.0.0.1:8430");
  h.handle({ source: "twitch", user: "Fan", text: "!sell", participantId: "u1" });
  await sleep(30);
  const bodies = h.mock.chatBodies();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].text, "!sell");
  assert.equal(bodies[0].user.name, "Fan");
  // consumed: no host.onChat fallback error feed for it
});

test("chat commands: free text is forwarded as customer speech", async () => {
  const h = chatHarness();
  await h.prendaBridge.start("http://127.0.0.1:8430");
  h.handle({ source: "twitch", user: "Fan", text: "hola, tengo una bici", participantId: "u1" });
  await sleep(30);
  assert.equal(h.mock.chatBodies().at(-1).text, "hola, tengo una bici");
});

test("chat commands: unknown !commands are NOT forwarded", async () => {
  const h = chatHarness();
  await h.prendaBridge.start("http://127.0.0.1:8430");
  h.handle({ source: "twitch", user: "Fan", text: "!frobnicate x", participantId: "u1" });
  await sleep(30);
  assert.equal(h.mock.chatBodies().filter((b) => b.text === "!frobnicate x").length, 0);
});

test("chat commands: arena-line SSE events reach feed and platform replies", async () => {
  const h = chatHarness();
  await h.prendaBridge.start("http://127.0.0.1:8430");
  await sleep(80); // SSE frames flush -> onLine -> feed+replies
  assert.ok(h.feed.some((f) => f.text.includes("Fan") && f.text.includes("bici")));
  assert.ok(h.replies.some((r) => r.includes("bici")));
  assert.ok(h.feed.some((f) => f.text.includes("deal closed")));
});

test("chat commands: !pawn join posts the entry link for anyone", async () => {
  const h = chatHarness({ prendaArena: { bridgeURL: "http://127.0.0.1:8430" } });
  h.handle({ source: "twitch", user: "viewer", text: "!pawn join", participantId: "v1" });
  await sleep(10);
  assert.ok(h.replies.some((r) => r.includes("pawn-play.html")));
});

test("chat commands: !pawn on is owner-gated; !join honors takeoverJoin", async () => {
  // chatPrincipal: check what marks broadcaster
  const p = chatPrincipal({ source: "twitch", user: "someone", text: "x" }, { twitchChannel: "owner" });
  const h = chatHarness({ prendaArena: { takeoverJoin: true, bridgeURL: "http://127.0.0.1:8430" } });
  h.handle({ source: "twitch", user: "viewer", text: "!pawn on", participantId: "r1" });
  await sleep(10);
  assert.ok(h.feed.some((f) => f.text.includes("only the streamer")));
  h.handle({ source: "twitch", user: "viewer", text: "!join", participantId: "v1" });
  await sleep(10);
  assert.ok(h.replies.some((r) => r.includes("pawn-play.html")), `replies: ${JSON.stringify(h.replies)}`);
});
