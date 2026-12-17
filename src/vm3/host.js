// VM3 composition: wires the funnel channel, GameVmManager, FunnelViewers and
// one GameSession (va-game/1 over the channel) into the host surface the rest
// of the controller already uses. Game code never runs on this host — the
// worker lives inside VM3 and only JSON-lines cross the funnel.
// Design: docs/platform/VM3_RUNTIME.md §3-§5.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { FunnelChannel } from "./channel.js";
import { Vm3Link } from "./link.js";
import { FunnelViewers } from "./viewers.js";
import { GameVmManager } from "./manager.js";
import { GameSession } from "../protocol/session.js";
import { TeeAdapter, TEE_CONTRACT } from "../protocol/adapters/tee.js";
import { TeeChatBridge } from "../tee-chat-bridge.js";
import { SeatAuthority } from "../seats.js";
import { Pairings } from "../server/pairing.js";
import { issueStreamGrant } from "../voxl/grant.js";

const MAX_SOURCE = 256 * 1024;

// Reads a bundled game's reviewed source for delivery into the VM. The hash
// stays bound to credits.json review; the source travels as data, never
// executes here.
export function bundledImageSpec({ key, dir, root, ref = "va-game:1" }) {
  const file = path.join(root, dir, "game.js");
  const source = fs.readFileSync(file, "utf8");
  if (source.length > MAX_SOURCE) throw Error("game source too large: " + dir);
  return {
    key,
    ref,
    dir,
    payload: { kind: "sdk-source", source },
    version: { sha256: crypto.createHash("sha256").update(source).digest("hex") },
  };
}

// A tee-native image runs teeworlds-rs inside VM3: the guest agent spawns the
// server and relays its binary protocol through funnel "legs" to the vault's
// TeeChatBridge. No SDK source crosses the channel.
export function teeImageSpec({
  key = "default",
  ref,
  mode = "dm",
  name = "teeworlds-rs",
}) {
  return {
    key,
    ref,
    payload: { kind: "tee-native" },
    agent: { kind: "tee-native", mode },
    version: { source: TEE_CONTRACT, runtime: ref },
    meta: { name },
  };
}

export class Vm3Host {
  constructor() {
    this.game = null;
    this.error = null;
    this.view = null;
    this.gameDir = null;
    this.sandbox = "vm3";
    this.session = null;
    this.onFrame = null;
    this.onEvent = null;
    this.delivery = "a"; // "a" display lists | "c" voxl pixel stream
    this._closing = false;
  }
  getView() {
    return this.session?.view ?? this.view;
  }
  join(seat) {
    return this.session?.join(seat) ?? false;
  }
  leave(seat) {
    return this.session?.leave(seat);
  }
  input(id, data) {
    return this.session?.input(id, data);
  }
  chat(msg) {
    return this.session?.chat(msg);
  }
  crowd(who, text) {
    return this.session?.crowd(who, text);
  }
  effect(name, args, actor) {
    return this.session?.effect(name, args, actor);
  }
  pause(reason) {
    return this.session?.pause(reason);
  }
  resume(reason) {
    return this.session?.resume(reason);
  }
  stop(reason = "closed") {
    try {
      this.session?.stop(reason);
    } catch {}
  }
}

export async function createVm3Host({
  backend,
  funnelUrl,
  room,
  vaultSecret,
  seatKey = process.env.VA_SEAT_KEY,
  images,
  root = process.cwd(),
  journalDir = null,
  feed = () => {},
  handleChat = () => {},
  requireBoundKey = false,
  attachTimeoutMs = 90000,
  statusPollMs = 5000,
  loadDeadlineMs = 8000,
  healthTimeoutMs = 4000,
  modeC = null, // {enabled, grantTtlMs?, viewRoom?} — docs/platform/MODE_C_VOXL.md
  now = Date.now,
  onEvent = () => {},
  onKickEvent = null,
  teeBridge = new TeeChatBridge({ idleMs: 0 }),
  chatName = room,
}) {
  if (!backend || !funnelUrl || !room || !vaultSecret)
    throw Error("createVm3Host needs backend, funnelUrl, room and vaultSecret.");
  const seats = new SeatAuthority({ room, key: seatKey, now });
  const pairings = new Pairings({ now });
  const host = new Vm3Host();
  const channel = new FunnelChannel({
    url: funnelUrl,
    room,
    secret: vaultSecret,
    seatKey: seats.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    now,
    onEvent,
  });
  await channel.connect();

  // ---- mode C -------------------------------------------------------------
  // Display delivery is vault-authoritative: the funnel room learns the mode
  // from "delivery" room messages and viewers switch canvas <-> voxl leg.
  // Input legs exist only for the elected driver seat and only while no
  // va-game/1 session is running (SDK games keep input on the protocol path).
  const funnelHttp = String(funnelUrl).replace(/^ws/, "http").replace(/\/+$/, "");
  const modeCDriver = { vid: null };
  const streamAccessFor = (rec) => {
    if (!modeC?.enabled || host.delivery !== "c") return "watch";
    if (host.session?.state === "running") return "watch";
    const seated =
      modeCDriver.vid != null && viewers.viewers.get(modeCDriver.vid)?.kind === "player";
    if (!seated) modeCDriver.vid = rec.kind === "player" ? rec.vid : null;
    return modeCDriver.vid === rec.vid ? "input" : "watch";
  };
  const streamGrantFor = ({ sub, name, access }) => {
    const { token, claims } = issueStreamGrant(seats.privateKey, {
      room,
      sub,
      access,
      ttlMs: modeC?.grantTtlMs,
      now,
    });
    return {
      url: `${funnelHttp}/voxl/${encodeURIComponent(room)}/?token=${token}`,
      access: claims.access,
      exp: claims.exp,
    };
  };
  // Verified Kick events the funnel forwards for this room. The handler is
  // platform-scoped: it dedupes by message id across every room's channel.
  const offKickEvent = onKickEvent
    ? channel.on("kick-event", (m) => {
        if (m?.id === undefined || m?.id === null || m.id === "") return;
        onKickEvent({
          id: String(m.id),
          type: String(m.type || ""),
          body: m.body,
        });
      })
    : null;

  const viewers = new FunnelViewers({
    channel, seats, pairings, host, feed, handleChat, requireBoundKey, now,
    streamAccess: modeC?.enabled ? streamAccessFor : null,
    streamGrant: modeC?.enabled ? streamGrantFor : null,
  });
  viewers.attach();

  // Backends read agent.funnelUrl for VA_FUNNEL_URL; default it from the
  // host's funnel so image specs only override when they must.
  const manager = new GameVmManager({
    backend,
    room,
    images: Object.fromEntries(
      Object.entries(images).map(([key, spec]) => [
        key,
        { ...spec, agent: { funnelUrl, ...(spec.agent || {}) } },
      ]),
    ),
    file: journalDir ? `${journalDir}/gamevm-${room.replace(/[^a-zA-Z0-9_-]/g, "_")}.json` : null,
    attachTimeoutMs,
    statusPollMs,
    now,
    onEvent,
    hooks: {
      registerGameToken: async ({ token, ttlMs }) =>
        channel.send({ t: "game-token", token, exp: now() + ttlMs }),
      revokeGameToken: async ({ token }) =>
        channel.send({ t: "game-token-revoke", token }),
      registerStreamToken: async ({ token, ttlMs }) =>
        channel.send({ t: "stream-token", token, exp: now() + ttlMs }),
      revokeStreamToken: async ({ token }) =>
        channel.send({ t: "stream-token-revoke", token }),
      setWaiting: async (state) =>
        channel.send({ t: "room", msg: { t: "waiting", state } }),
      waitAttach: ({ timeoutMs }) =>
        channel.waitFor("game-attached", {
          predicate: (m) => m.room === room,
          timeoutMs,
        }),
      beforeDestroy: async () => {
        host.stop("vm-reset");
        // Wait until the agent's game socket actually detaches at the funnel
        // so the dead incarnation cannot leak frames into the next attach.
        // Bounded: the provider destroy behind this is the real guarantee.
        if (channel.isAttached?.(room))
          await channel
            .waitFor("game-detached", {
              predicate: (m) => m.room === room,
              timeoutMs: 2000,
            })
            .catch(() => {});
      },
    },
  });

  function pushGameInfo() {
    const m = host.session?.sdk?.meta ?? host.session?.manifest;
    channel.send({
      t: "room",
      msg: {
        t: "game",
        info: m
          ? {
              name: m.name ?? m.id ?? "game",
              desc: m.description ?? "",
              world: m.world ?? null,
            }
          : null,
      },
    });
  }

  // Vault-side end of a funnel tee leg: the TeeChatBridge's ws terminates at
  // /ws/tee on the funnel and is piped (binary, unparsed) to the in-VM agent.
  const teeLegUrl =
    String(funnelUrl).replace(/\/+$/, "") +
    "/ws/tee?room=" +
    encodeURIComponent(room) +
    "&auth=" +
    crypto
      .createHmac("sha256", vaultSecret)
      .update("tee|" + room)
      .digest("base64url");

  async function startSession(imageKey, spec) {
    host.stop("reload");
    const teeNative = spec?.payload?.kind === "tee-native";
    const session = new GameSession({
      adapter: teeNative
        ? new TeeAdapter({
            entry: { id: imageKey, title: spec.meta?.name },
            bridge: teeBridge,
            channel: chatName,
            connect: () =>
              teeBridge.startUrl(teeLegUrl, "vm3-" + imageKey, chatName),
          })
        : new Vm3Link({ channel, room, payload: spec?.payload ?? null, attachTimeoutMs }),
      id: imageKey,
      version: spec?.version ?? { sha256: "vm3" },
      room,
      meta: spec?.meta ?? null,
      loadDeadlineMs,
      healthTimeoutMs,
      onEvent: (kind, data) => {
        if (kind === "frame") host.onFrame?.(data);
        if (kind === "game-error" && !host._closing) {
          host.error = data;
          // Watchdog fallback: any protocol/health failure returns VM3 to the
          // default image. Goes through the same serialized path as the
          // streamer button so it cannot race a manual loadGame.
          fallback("watchdog: " + String(data).slice(0, 120)).catch((e) =>
            onEvent("vm3-fallback-failed", { error: String(e) }),
          );
        }
        if (kind === "ended") host.view = null;
        onEvent("vm3-" + kind, data);
      },
    });
    host.session = session;
    host.gameDir = spec?.dir ? path.resolve(root, spec.dir) : null;
    const ready = await session.start();
    if (!ready) throw Error("Game failed to start: " + (session.error || "unknown"));
    // SDK games report identity in sdk.meta (manifest may be derived/null).
    const meta = session.sdk?.meta ?? session.manifest ?? {};
    host.game = {
      name: meta.name ?? imageKey,
      meta: {
        description: meta.description ?? "",
        world: meta.world ?? session.manifest?.world ?? null,
        tickRate: meta.tickRate ?? session.manifest?.tickRate ?? null,
        versionSha256: spec?.version?.sha256 ?? null,
      },
    };
    host.view = session.view;
    host.error = null;
    pushGameInfo();
    return session;
  }

  // Session operations are serialized like the manager's: a watchdog
  // fallback racing a streamer loadGame must not attach a session to the
  // wrong incarnation.
  let tail = Promise.resolve();
  const enqueue = (fn) => {
    const run = tail.then(fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  // Switch the room's display delivery. Serialized with lifecycle ops so a
  // stall-triggered switch cannot race a loadGame/reset. The funnel fans the
  // mode out to viewers; stream-cmd tells the in-VM bridge to start/stop
  // Xvfb+renderer+voxl. Seats, chat and the va-game/1 session are untouched.
  async function setDelivery(mode, reason = "manual") {
    return enqueue(async () => {
      const next = mode === "c" ? "c" : "a";
      if (host.delivery === next) return host.delivery;
      host.delivery = next;
      channel.send({ t: "room", msg: { t: "delivery", mode: next } });
      channel.send({
        t: "stream-cmd",
        cmd: { op: next === "c" ? "start" : "stop", reason: String(reason).slice(0, 120) },
      });
      onEvent("vm3-delivery", { room, mode: next, reason: String(reason).slice(0, 120) });
      return next;
    });
  }

  // Funnel reports mode-A frames stalled while the game link stays alive.
  // With mode C enabled this is the automatic A->C trigger; the room flips
  // without dropping a single viewer socket.
  const offStall = channel.on("delivery-stall", (m) => {
    if (m?.room !== room || !modeC?.enabled || host.delivery !== "a") return;
    if (modeC.autoOnStall === false) return;
    setDelivery("c", "frame stall").catch((e) =>
      onEvent("vm3-delivery-failed", { error: String(e) }),
    );
  });
  // Bridge-reported stream failures: pixels are gone, so the room falls back
  // to a clean reset rather than serving a dead picture.
  const offVoxl = channel.on("voxl-event", (m) => {
    if (m?.room !== room) return;
    const msg = m.msg || {};
    if (msg.t === "stream-state" && msg.state === "failed") {
      fallback("mode-c stream failed: " + String(msg.detail || "").slice(0, 100)).catch((e) =>
        onEvent("vm3-fallback-failed", { error: String(e) }),
      );
    }
    onEvent("vm3-voxl", msg);
  });

  async function loadGame(imageKey = "default") {
    return enqueue(async () => {
      const spec = images[imageKey];
      if (!spec) throw Error("Unknown image: " + imageKey);
      await manager.activate(imageKey, {
        game: spec.game ?? { key: imageKey },
      });
      return startSession(imageKey, spec);
    });
  }

  async function fallback(reason = "fallback") {
    return enqueue(async () => {
      await manager.fallback(reason);
      return startSession("default", images.default);
    });
  }

  async function open() {
    return enqueue(async () => {
      // Provision + attach the default image once; the session starts on the
      // already-clean incarnation (no second reset).
      await manager.open();
      return startSession("default", images.default);
    });
  }

  async function close() {
    if (host._closing) return;
    host._closing = true;
    return enqueue(async () => {
      try {
        host.stop("session-close");
        await manager.close();
      } finally {
        offStall?.();
        offVoxl?.();
        offKickEvent?.();
        viewers.detach();
        channel.close();
      }
    });
  }

  return {
    host,
    manager,
    channel,
    viewers,
    seats,
    pairings,
    loadGame,
    fallback,
    open,
    close,
    setDelivery,
    modeC: modeC ?? null,
    claimPairing: (code, principal) => viewers.claim(code, principal),
    // The collective-tee surface (same shape as createTeeSession) so chat
    // commands can drive the in-VM tee once it is the loaded image.
    tee: {
      chat: ({ cmd, args, actor }) =>
        host.session?.chat({ cmd, args, actor }) ?? null,
      pause: (reason = "chat-effects") =>
        host.session?.pause(reason) ?? false,
      resume: (reason = "chat-effects") =>
        host.session?.resume(reason) ?? false,
      status: () => ({
        ...teeBridge.status(),
        session: host.session?.state ?? "ended",
      }),
    },
  };
}
