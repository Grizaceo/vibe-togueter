// Chat bridge for the prenda-arena pawnshop remote game.
// The game runs as a separate runtime; its arena-bridge exposes:
//   POST /chat  {user:{name,source,id}, text}  -> arena command / customer speech
//   GET  /events (SSE)                          -> arena-line, deal-*, customer-spawn
//   GET  /health                                -> {ok, connected}
// This module forwards viewer chat into /chat and relays game-side customer
// lines back to the stream chat. It holds no game credentials and never
// proxies anything but the public chat surface.
import { ChatGate } from "./traffic.js";

const KNOWN_GAME_COMMANDS = new Set([
  "sell", "vender", "join", "leave", "salir", "status", "estado",
  "offer", "oferta", "accept", "aceptar", "decline", "rechazar", "no",
  "say", "di", "habla",
]);
const RELAYED_EVENTS = new Set([
  "arena-line", "deal-open", "deal-closed", "customer-spawn",
]);

export class PrendaChatBridge {
  constructor({
    fetchImpl = fetch,
    now = Date.now,
    commandCooldownMs = 700,
    sseRetryMs = 3000,
    requestTimeoutMs = 8000,
  } = {}) {
    this.fetch = fetchImpl;
    this.now = now;
    this.commandCooldownMs = commandCooldownMs;
    this.sseRetryMs = sseRetryMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.gate = new ChatGate();
    this.cooldowns = new Map();
    this.state = {
      connected: false,
      reason: "disabled",
      commands: 0,
      lines: 0,
      startedAt: null,
    };
    this.abort = null;
    this.onLine = null; // (event) => void, wired by server.js
  }

  status() {
    return {
      ...this.state,
      enabled: !!this.abort,
      participation: "pawnshop-chat-customers",
    };
  }

  _checkURL(raw, { allowLoopbackHttp = true } = {}) {
    const url = new URL(raw);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(allowLoopbackHttp && url.protocol === "http:" && loopback))
      throw Error("Pawnshop bridge requires HTTPS (or loopback HTTP for local dev).");
    if (url.username || url.password || url.search || url.hash)
      throw Error("Invalid pawnshop bridge URL.");
    return url.origin;
  }

  async start(bridgeURL) {
    if (this.abort) throw Error("Pawnshop bridge already running.");
    const origin = this._checkURL(bridgeURL);
    this.state = {
      connected: false, reason: "connecting", commands: 0, lines: 0,
      startedAt: this.now(), bridgeURL: origin,
    };
    this.cooldowns.clear();
    this.abort = new AbortController();
    // health probe first so a dead bridge fails fast instead of SSE-spinning
    const health = await this._json(`${origin}/health`);
    if (health?.ok !== true)
      throw Error("Pawnshop bridge health check failed.");
    this._openEvents(origin);
    return this.status();
  }

  stop(reason = "disabled") {
    this.abort?.abort();
    this.abort = null;
    this.state.connected = false;
    this.state.reason = reason;
    return this.status();
  }

  async _json(url, options = {}) {
    const response = await this.fetch(url, {
      ...options,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
      headers: { Accept: "application/json", ...(options.headers || {}) },
    });
    if (!response.ok) throw Error(`bridge HTTP ${response.status}`);
    return response.json();
  }

  _openEvents(origin) {
    const run = async () => {
      while (this.abort && !this.abort.signal.aborted) {
        try {
          const response = await this.fetch(`${origin}/events`, {
            signal: this.abort.signal,
            headers: { Accept: "text/event-stream" },
          });
          if (!response.ok || !response.body) throw Error(`SSE HTTP ${response.status}`);
          this.state.connected = true;
          this.state.reason = "ready";
          await this._readSSE(response.body);
        } catch {
          if (!this.abort || this.abort.signal.aborted) break;
        }
        this.state.connected = false;
        this.state.reason = "reconnecting";
        await new Promise((r) => setTimeout(r, this.sseRetryMs));
      }
    };
    run().catch(() => {});
  }

  async _readSSE(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = frame.split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n");
        if (!data) continue;
        let msg;
        try { msg = JSON.parse(data); } catch { continue; }
        this._onEvent(msg);
      }
    }
  }

  _onEvent(msg) {
    if (!msg || !RELAYED_EVENTS.has(msg.kind)) return;
    this.state.lines++;
    try { this.onLine?.(msg); } catch {}
  }

  // Forward one viewer chat message. Returns the game reply or null when the
  // message was dropped locally (rate limit / bridge down). Game-side errors
  // (e.g. "no tienes puesto") come back as {ok:false} and are swallowed here —
  // only relayed events reach the chat.
  async command(text, { source, user, id } = {}) {
    // /chat works whenever the bridge process is up; SSE gaps must not drop commands.
    if (!this.abort) return null;
    text = String(text || "").trim().slice(0, 200);
    if (!text) return null;
    const key = `${source}:${String(id || user).toLowerCase()}`;
    const now = this.now();
    if (now - (this.cooldowns.get(key) ?? -Infinity) < this.commandCooldownMs) return null;
    if (this.cooldowns.size > 10000) {
      for (const [k, at] of this.cooldowns) if (now - at > 60000) this.cooldowns.delete(k);
      if (this.cooldowns.size > 10000) return null;
    }
    this.cooldowns.set(key, now);
    this.state.commands++;
    try {
      return await this._json(`${this.state.bridgeURL}/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          user: { name: String(user || "viewer").slice(0, 24), source: String(source || "chat").slice(0, 16), id: id || undefined },
          text,
        }),
      });
    } catch {
      return null;
    }
  }

  // Name of a known pawnshop game command in this text, or null.
  // "!offer 500" -> "offer"; "hola" -> null; "!idea x" -> null.
  commandName(text) {
    const t = String(text || "").trim();
    if (!t.startsWith("!")) return null;
    const cmd = t.slice(1).split(/\s+/)[0].toLowerCase();
    return KNOWN_GAME_COMMANDS.has(cmd) ? cmd : null;
  }

  // Should this chat text be forwarded to the pawnshop? Known game commands
  // and plain speech (a viewer with a customer slot talks through it).
  accepts(text) {
    const t = String(text || "").trim();
    if (!t) return false;
    if (!t.startsWith("!")) return true;
    return this.commandName(t) !== null;
  }
}
