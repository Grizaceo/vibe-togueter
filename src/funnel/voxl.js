// Mode-C edge for one funnel room (docs/platform/MODE_C_VOXL.md §4-§5).
// Viewers never reach VM3 or voxl: the funnel terminates their leg WebSocket
// and HTTP asset requests, verifies short-lived signed stream grants with
// the room's seat public key, and splices each viewer leg to a guest leg
// that the in-VM bridge dials back to /ws/voxl-leg. The guest bridge holds
// the only voxl client socket; voxl itself binds localhost inside the VM.
//
// Wire layout:
//   browser -> GET /voxl/<roomKey>/...        (assets, via guest http conduit)
//   browser -> WS  /voxl/<roomKey>/ws?token=  (viewer leg, grant-verified)
//   bridge  -> WS  /ws/voxl-ctl?room&token    (control + http conduit)
//   bridge  -> WS  /ws/voxl-leg?room&leg&token (one guest leg per viewer leg)
import crypto from "node:crypto";
import { verifyStreamGrant } from "../voxl/grant.js";
import { legMessageAllowed, VOXL_HTTP_ALLOW } from "../voxl/protocol.js";

const LEG_ATTACH_MS = 8000;
const HTTP_TIMEOUT_MS = 10000;
const MAX_HTTP_PENDING = 16;
const MAX_HTTP_BODY = 4 * 1024 * 1024;
const VIEWER_BUFFER_CAP = 4 * 1024 * 1024;
const LEG_RATE_PER_SEC = 500;
const SAFE_HEADERS = new Set(["content-type", "cache-control"]);
const MAX_LEG_TOKEN = 200;

const hmac = (secret, s) => crypto.createHmac("sha256", secret).update(s).digest("base64url");
const legTokenFor = (secret, room, leg, access, exp) =>
  hmac(secret, `voxl-leg|${room}|${leg}|${access}|${exp}`);
const viewTicketFor = (secret, room, exp) =>
  `${exp}.${hmac(secret, `voxl-view|${room}|${exp}`)}`;

export class VoxlEdge {
  constructor({ room, secret, now = Date.now, log = () => {} }) {
    Object.assign(this, { room, secret, now, log });
    this.ctl = null;              // guest bridge control socket (ws)
    this.pendingLegs = new Map(); // leg id -> viewer side awaiting guest dial
    this.legs = new Map();        // leg id -> {viewer, guest, access, sub, rate}
    this.httpPending = new Map(); // conduit request id -> {resolve, timer}
    this.httpSeq = 0;
    this.renderer = null;         // capability announced by bridge hello
  }

  // ---- guest control channel ----------------------------------------------
  attachCtl(ws) {
    if (this.ctl && this.ctl !== ws && this.ctl.readyState === 1)
      this.ctl.close(4000, "replaced");
    this.ctl = ws;
  }
  detachCtl(ws) {
    if (this.ctl !== ws) return;
    this.ctl = null;
    // The bridge is gone: every leg's guest side is dead or dying. Close
    // viewers cleanly instead of leaving frozen pages.
    for (const leg of [...this.pendingLegs.keys()]) this._dropLeg(leg, "bridge gone");
    for (const leg of [...this.legs.keys()]) this._dropLeg(leg, "bridge gone");
  }
  sendToGuest(obj) {
    if (this.ctl?.readyState === 1) {
      this.ctl.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }
  ctlMessage(ws, data) {
    let msg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "hello":
        this.renderer = typeof msg.renderer === "string" ? msg.renderer.slice(0, 40) : null;
        break;
      case "http-res": {
        const p = this.httpPending.get(msg.id);
        if (!p) return;
        this.httpPending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve({
          status: Number(msg.status) || 502,
          headers: msg.headers && typeof msg.headers === "object" ? msg.headers : {},
          body: typeof msg.body === "string" ? msg.body : "",
        });
        break;
      }
      case "stream-state":
      case "log":
        // Forwarded to the vault; the host decides whether a dead stream
        // changes delivery or triggers fallback.
        this.room.sendVault({ t: "voxl-event", room: this.room.id, msg });
        break;
      default:
        this.log("voxl-ctl-unknown", { t: String(msg.t).slice(0, 40) });
    }
  }

  // ---- viewer leg (browser -> funnel) --------------------------------------
  // `token` is the signed stream grant from the vault (?token= on the leg
  // URL). The leg only exists while a bridge control socket is attached.
  acceptViewer(ws, { token } = {}) {
    const r = this.room;
    const checked = r.seatKey
      ? verifyStreamGrant(token, { publicKey: r.seatKey, room: r.id, now: this.now })
      : { ok: false, reason: "seats unavailable" };
    if (!checked.ok) return ws.close(4003, "bad stream grant");
    if (!this.ctl || this.ctl.readyState !== 1) return ws.close(4503, "mode C unavailable");
    const { sub, access, exp } = checked.claims;
    const leg = crypto.randomBytes(9).toString("base64url");
    const legToken = legTokenFor(this.secret, r.id, leg, access, exp);
    const pending = {
      ws, access, sub, exp, queue: [], rate: { count: 0, at: this.now() },
      timer: setTimeout(() => this._dropLeg(leg, "stream attach timeout"), LEG_ATTACH_MS),
    };
    pending.timer.unref?.();
    this.pendingLegs.set(leg, pending);
    ws.on("message", (data, isBinary) => this._viewerMessage(leg, data, isBinary));
    ws.on("close", () => this._dropLeg(leg, "viewer gone"));
    this.sendToGuest({ t: "leg-attach", leg, access, sub, exp, token: legToken });
    this.log("voxl-leg-pending", { room: r.id, leg, access });
  }

  // ---- guest leg (bridge -> funnel) -----------------------------------------
  // The bridge dials /ws/voxl-leg?room&leg&token after leg-attach. The token
  // is an HMAC over room|leg|access|exp — proof the funnel authorized it.
  acceptGuest(ws, { leg, token } = {}) {
    const p = this.pendingLegs.get(leg);
    if (!p) return ws.close(4003, "unknown leg");
    clearTimeout(p.timer);
    this.pendingLegs.delete(leg);
    const expected = legTokenFor(this.secret, this.room.id, leg, p.access, p.exp);
    const a = Buffer.from(String(token || ""));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || !(this.now() < p.exp)) {
      p.ws.close(4003, "bad leg token");
      return ws.close(4003, "bad leg token");
    }
    const rec = {
      viewer: p.ws, guest: ws, access: p.access, sub: p.sub, exp: p.exp,
      rate: { count: 0, at: this.now() },
    };
    this.legs.set(leg, rec);
    ws.on("message", (data, isBinary) => this._guestMessage(leg, data, isBinary));
    ws.on("close", () => this._dropLeg(leg, "guest gone"));
    // Flush viewer commands queued while the guest leg was being dialed.
    for (const queued of p.queue.splice(0)) this._viewerMessage(leg, queued.data, queued.binary);
    this.log("voxl-leg-open", { room: this.room.id, leg, access: p.access });
  }

  _viewerMessage(leg, data, isBinary) {
    const rec = this.legs.get(leg);
    if (!rec) {
      // Before the guest leg attaches, keep a small command queue so the
      // client's initial video/audio toggles are not lost.
      const p = this.pendingLegs.get(leg);
      if (p && !isBinary && p.queue.length < 64 && String(data).length < 4096)
        p.queue.push({ data: String(data), binary: false });
      return;
    }
    const now = this.now();
    if (now - rec.rate.at > 1000) rec.rate = { count: 0, at: now };
    if (++rec.rate.count > LEG_RATE_PER_SEC) return this._dropLeg(leg, "input flood");
    if (!legMessageAllowed(rec.access, isBinary ? data : String(data))) return;
    if (rec.guest.readyState === 1) rec.guest.send(data, { binary: isBinary });
  }
  _guestMessage(leg, data, isBinary) {
    const rec = this.legs.get(leg);
    if (!rec || rec.viewer.readyState !== 1) return;
    if (rec.viewer.bufferedAmount > VIEWER_BUFFER_CAP)
      return this._dropLeg(leg, "viewer too slow");
    rec.viewer.send(data, { binary: isBinary });
  }

  _dropLeg(leg, reason) {
    const p = this.pendingLegs.get(leg);
    if (p) {
      clearTimeout(p.timer);
      this.pendingLegs.delete(leg);
      try {
        p.ws.close(4004, String(reason).slice(0, 40));
      } catch {}
      return;
    }
    const rec = this.legs.get(leg);
    if (!rec) return;
    this.legs.delete(leg);
    try {
      rec.viewer.close(4004, String(reason).slice(0, 40));
    } catch {}
    try {
      rec.guest.close(1000, "leg closed");
    } catch {}
    this.log("voxl-leg-closed", { room: this.room.id, leg, reason: String(reason).slice(0, 60) });
  }

  // Vault seat revocation also kills matching stream legs.
  revokeSub(sub) {
    for (const [leg, p] of this.pendingLegs)
      if (p.sub === sub) this._dropLeg(leg, "seat revoked");
    for (const [leg, rec] of this.legs)
      if (rec.sub === sub) this._dropLeg(leg, "seat revoked");
  }

  // ---- HTTP asset conduit -----------------------------------------------------
  // GET /voxl/<roomKey>/<asset> is proxied through the bridge's http conduit.
  // "/" requires a live stream grant and plants a path-scoped view ticket so
  // the client's subresource requests (which carry no query) stay authorized.
  async proxyHttp(req, res, url, roomKey) {
    const rest = url.pathname.slice("/voxl/".length + roomKey.length) || "/";
    if (!VOXL_HTTP_ALLOW.has(rest)) {
      res.writeHead(404);
      return res.end("not found");
    }
    const grantToken = url.searchParams.get("token");
    let grant = null;
    if (grantToken && this.room.seatKey) {
      const checked = verifyStreamGrant(grantToken, {
        publicKey: this.room.seatKey,
        room: this.room.id,
        now: this.now,
      });
      if (checked.ok) grant = checked.claims;
    }
    const entry = rest === "/" || rest === "/index.html";
    if (entry ? !grant : !(grant || this._viewTicketOk(req))) {
      res.writeHead(403);
      return res.end("stream grant required");
    }
    if (this.httpPending.size >= MAX_HTTP_PENDING) {
      res.writeHead(429);
      return res.end("busy");
    }
    if (!this.ctl || this.ctl.readyState !== 1) {
      res.writeHead(503);
      return res.end("mode C unavailable");
    }
    const id = ++this.httpSeq;
    let pendingEntry;
    const answer = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.httpPending.delete(id);
        resolve(null);
      }, HTTP_TIMEOUT_MS);
      timer.unref?.();
      pendingEntry = { resolve, timer };
      this.httpPending.set(id, pendingEntry);
    });
    if (!this.sendToGuest({ t: "http", id, method: "GET", path: rest })) {
      this.httpPending.delete(id);
      clearTimeout(pendingEntry.timer);
      res.writeHead(503);
      return res.end("mode C unavailable");
    }
    const upstream = await answer;
    if (!upstream) {
      res.writeHead(504);
      return res.end("stream gateway timeout");
    }
    const headers = {};
    for (const [k, v] of Object.entries(upstream.headers))
      if (SAFE_HEADERS.has(k.toLowerCase()) && typeof v === "string") headers[k.toLowerCase()] = v;
    if (entry && grant) {
      const ticket = viewTicketFor(this.secret, this.room.id, grant.exp);
      const secure =
        req.socket.encrypted || String(req.headers["x-forwarded-proto"] || "") === "https"
          ? "; Secure"
          : "";
      headers["set-cookie"] =
        `va_voxl=${ticket}; Path=/voxl/${roomKey}; HttpOnly; SameSite=Lax; Max-Age=${Math.max(
          1,
          Math.floor((grant.exp - this.now()) / 1000),
        )}${secure}`;
    }
    const body = Buffer.from(upstream.body || "", "base64");
    if (body.length > MAX_HTTP_BODY) {
      res.writeHead(502);
      return res.end("upstream too large");
    }
    headers["content-length"] = String(body.length);
    res.writeHead(upstream.status >= 200 && upstream.status < 600 ? upstream.status : 502, headers);
    res.end(body);
  }

  _viewTicketOk(req) {
    const cookie = String(req.headers.cookie || "");
    const match = /(?:^|;\s*)va_voxl=([^;]+)/.exec(cookie);
    if (!match) return false;
    const [expText, sig] = decodeURIComponent(match[1]).split(".");
    const exp = Number(expText);
    if (!Number.isFinite(exp) || !(this.now() < exp)) return false;
    const expected = hmac(this.secret, `voxl-view|${this.room.id}|${expText}`);
    const a = Buffer.from(String(sig || ""));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  stats() {
    return {
      ctl: this.ctl?.readyState === 1,
      renderer: this.renderer,
      pendingLegs: this.pendingLegs.size,
      legs: this.legs.size,
      access: [...this.legs.values()].map((l) => l.access),
    };
  }

  close() {
    if (this.ctl && this.ctl.readyState === 1) this.ctl.close(1001, "room closed");
    this.ctl = null;
    for (const leg of [...this.pendingLegs.keys()]) this._dropLeg(leg, "room closed");
    for (const leg of [...this.legs.keys()]) this._dropLeg(leg, "room closed");
    for (const p of this.httpPending.values()) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.httpPending.clear();
  }
}
