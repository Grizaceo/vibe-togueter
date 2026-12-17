// Stream grant tokens (src/voxl/grant.js): signed, short-lived, room- and
// access-bound. The funnel verifies them statelessly with the seat public
// key; revocation happens by closing legs, not by re-checking here.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  issueStreamGrant,
  verifyStreamGrant,
  streamPrivateKey,
  streamPublicKey,
  STREAM_GRANT_TTL_MS,
} from "../src/voxl/grant.js";
import { SeatAuthority, generateSeatKey } from "../src/seats.js";

const ROOM = "room-grant";

function keys() {
  const seats = new SeatAuthority({ room: ROOM, key: generateSeatKey() });
  return { priv: seats.privateKey, pub: seats.publicKey };
}

test("grant round-trips with claims", () => {
  const { priv, pub } = keys();
  const { token, claims } = issueStreamGrant(priv, {
    room: ROOM, sub: "twitch:viewer1", access: "watch", ttlMs: 60000, now: () => 1000,
  });
  assert.equal(claims.room, ROOM);
  assert.equal(claims.access, "watch");
  assert.equal(claims.exp, 1000 + 60000);
  const checked = verifyStreamGrant(token, { publicKey: pub, room: ROOM, now: () => 2000 });
  assert.equal(checked.ok, true);
  assert.equal(checked.claims.sub, "twitch:viewer1");
});

test("grant rejects wrong room, expiry, bad signature and tampering", () => {
  const { priv, pub } = keys();
  const other = new SeatAuthority({ room: "other", key: generateSeatKey() });
  const { token } = issueStreamGrant(priv, {
    room: ROOM, sub: "web:abc", access: "input", ttlMs: 1000, now: () => 0,
  });
  assert.equal(
    verifyStreamGrant(token, { publicKey: pub, room: "other", now: () => 500 }).reason,
    "wrong room",
  );
  assert.equal(verifyStreamGrant(token, { publicKey: pub, room: ROOM, now: () => 1001 }).reason, "expired");
  assert.equal(verifyStreamGrant(token, { publicKey: other.publicKey, room: ROOM, now: () => 500 }).reason, "bad signature");
  // Flip one character in the signature body.
  const forged = token.slice(0, -2) + (token.endsWith("a") ? "b" : "a") + token.slice(-1);
  assert.equal(verifyStreamGrant(forged, { publicKey: pub, room: ROOM, now: () => 500 }).ok, false);
  // Garbage inputs fail closed.
  for (const bad of ["", "x", "vs1..", "v1.abc.def", 42, null])
    assert.equal(verifyStreamGrant(bad, { publicKey: pub, room: ROOM }).ok, false);
});

test("grant access classes and key formats", () => {
  const { priv } = keys();
  const derPriv = priv.export({ type: "pkcs8", format: "der" }).toString("base64url");
  const derPub = crypto.createPublicKey(priv).export({ type: "spki", format: "der" }).toString("base64url");
  const { token, claims } = issueStreamGrant(streamPrivateKey(derPriv), {
    room: ROOM, sub: "overlay:main", access: "watch",
  });
  const checked = verifyStreamGrant(token, { publicKey: streamPublicKey(derPub), room: ROOM });
  assert.equal(checked.ok, true);
  assert.equal(claims.access, "watch");
  assert.throws(() => issueStreamGrant(priv, { room: ROOM, sub: "bad sub!", access: "watch" }));
  assert.throws(() => issueStreamGrant(priv, { room: ROOM, sub: "ok", access: "admin" }));
  assert.ok(STREAM_GRANT_TTL_MS <= 10 * 60 * 1000);
});
