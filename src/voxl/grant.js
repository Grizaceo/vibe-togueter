// Stream grants: short-lived signed tokens that let a browser open one voxl
// leg at the funnel ("this subject may watch — or, for the active seat,
// drive — room R's pixel stream until T"). Same construction as seat tokens
// (v1.) but a distinct prefix and claims; minted by the vault only, verified
// statelessly at the funnel with the room's seat public key.
// Design: docs/platform/MODE_C_VOXL.md §5.2.
import crypto from "node:crypto";

export const STREAM_GRANT_TTL_MS = 10 * 60 * 1000;
export const STREAM_ACCESSES = ["watch", "input"];
const MAX_TOKEN_CHARS = 1024;
const SUB = /^[a-z0-9][a-z0-9:_.-]{0,79}$/i;

const b64 = (buffer) => Buffer.from(buffer).toString("base64url");
const fromB64 = (text) => Buffer.from(String(text), "base64url");

// Accepts a KeyObject or base64url DER (pkcs8 private / spki public), like
// the seat key plumbing in src/seats.js.
export function streamPrivateKey(key) {
  if (key && typeof key === "object" && typeof key.export === "function") return key;
  return crypto.createPrivateKey({ key: fromB64(key), format: "der", type: "pkcs8" });
}
export function streamPublicKey(key) {
  if (key && typeof key === "object" && typeof key.export === "function") return key;
  return crypto.createPublicKey({ key: fromB64(key), format: "der", type: "spki" });
}

export function issueStreamGrant(privateKey, { room, sub, access = "watch", ttlMs = STREAM_GRANT_TTL_MS, now = Date.now } = {}) {
  if (typeof room !== "string" || !room || room.length > 128) throw Error("Invalid grant room.");
  if (typeof sub !== "string" || !SUB.test(sub)) throw Error("Invalid grant subject.");
  if (!STREAM_ACCESSES.includes(access)) throw Error("Invalid grant access.");
  if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > 60 * 60 * 1000) throw Error("Invalid grant ttl.");
  const iat = now();
  const claims = {
    v: 1,
    t: "voxl",
    jti: b64(crypto.randomBytes(12)),
    room,
    sub,
    access,
    iat,
    exp: iat + ttlMs,
  };
  const body = b64(JSON.stringify(claims));
  const signature = crypto.sign(null, Buffer.from("vs1." + body), streamPrivateKey(privateKey));
  return { token: `vs1.${body}.${b64(signature)}`, claims };
}

// Stateless edge check: version, kind, signature, room and expiry. Revocation
// and seat loss are enforced by closing legs (seat-revoke), not here.
export function verifyStreamGrant(token, { publicKey, room, now = Date.now } = {}) {
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS || token.length < 20)
    return { ok: false, reason: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "vs1") return { ok: false, reason: "malformed" };
  let valid = false;
  try {
    valid = crypto.verify(null, Buffer.from("vs1." + parts[1]), streamPublicKey(publicKey), fromB64(parts[2]));
  } catch {}
  if (!valid) return { ok: false, reason: "bad signature" };
  let claims;
  try {
    claims = JSON.parse(fromB64(parts[1]).toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (claims?.v !== 1 || claims.t !== "voxl") return { ok: false, reason: "malformed" };
  if (claims.room !== room) return { ok: false, reason: "wrong room" };
  if (!STREAM_ACCESSES.includes(claims.access)) return { ok: false, reason: "malformed" };
  if (typeof claims.sub !== "string" || !SUB.test(claims.sub)) return { ok: false, reason: "malformed" };
  if (!(now() < claims.exp)) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}
