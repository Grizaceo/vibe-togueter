// Read-only live view of VM1 (the builder desktop where Codex works) for
// Studio and the stream overlay — docs/platform/MODE_C_VOXL.md §7.
//
// The view lives in its own funnel room ("view-<id>"): the VM1 voxl bridge
// dials /ws/voxl-ctl there exactly like the VM3 game bridge, but every grant
// this helper mints is access:"watch" — Studio and overlay can look, never
// touch. The room's seat key is dedicated to the view, so a leaked view
// grant cannot impersonate a game seat.
import crypto from "node:crypto";
import { FunnelChannel } from "../vm3/channel.js";
import { SeatAuthority } from "../seats.js";
import { issueStreamGrant } from "./grant.js";

export const VIEW_ROOM_PREFIX = "view-";

export async function createBuildView({
  funnelUrl,
  room = VIEW_ROOM_PREFIX + crypto.randomBytes(8).toString("base64url"),
  vaultSecret,
  seatKey = null, // reuse an existing SeatAuthority key, or generate one
  grantTtlMs,
  now = Date.now,
  onEvent = () => {},
} = {}) {
  if (!funnelUrl || !vaultSecret) throw Error("createBuildView needs funnelUrl and vaultSecret.");
  const seats = new SeatAuthority({ room, key: seatKey, now });
  const channel = new FunnelChannel({
    url: funnelUrl,
    room,
    secret: vaultSecret,
    seatKey: seats.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    now,
    onEvent,
  });
  await channel.connect();
  const funnelHttp = String(funnelUrl).replace(/^ws/, "http").replace(/\/+$/, "");

  return {
    room,
    channel,
    seats,
    // The VM1 provisioning path registers the bridge's per-incarnation
    // stream token here (same message shape the game manager uses).
    registerStreamToken: ({ token, ttlMs }) =>
      channel.send({ t: "stream-token", token, exp: now() + ttlMs }),
    revokeStreamToken: ({ token }) => channel.send({ t: "stream-token-revoke", token }),
    // Short-lived signed watch grant -> ready-to-open funnel URL.
    grantUrl({ sub = "studio", ttlMs } = {}) {
      const { token, claims } = issueStreamGrant(seats.privateKey, {
        room,
        sub,
        access: "watch",
        ttlMs: ttlMs ?? grantTtlMs,
        now,
      });
      return {
        token,
        url: `${funnelHttp}/voxl/${encodeURIComponent(room)}/?token=${token}`,
        exp: claims.exp,
      };
    },
    close: () => channel.close(),
  };
}
