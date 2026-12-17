// Mode-C guest bridge: runs INSIDE VM3 (and later VM1 for the Codex view).
// It is the only process that talks to voxl. Viewers never reach this VM:
// the funnel splices each viewer leg to a bridge-dialed leg socket, and the
// funnel's http conduit fetches voxl's static client assets through here.
//
// Trust boundaries (docs/platform/MODE_C_VOXL.md §3, §6):
//   - voxl binds 127.0.0.1 inside the guest with a per-incarnation password
//     that never leaves the VM.
//   - voxl runs WITHOUT --read-only because the elected driver seat needs
//     input; per-viewer filtering happens twice: at the funnel edge AND here
//     (watch legs re-checked before bytes reach voxl).
//   - --enable-clipboard=false and --allowed-origins=<funnel origin> are
//     always passed; tests assert the argv, real runs verify behavior.
//
// Env: VA_FUNNEL_URL, VA_ROOM, VA_STREAM_TOKEN, VA_VIEW_FEED (optional
//      renderer feed URL), VA_VOXL_PORT (default 6901),
//      VA_FEED_PORT (default 7777), VA_WEB_DIR (default /app/public),
//      VA_VOXL_BIN / VA_XVFB_BIN / VA_BROWSER_BIN (command overrides).
import crypto from "node:crypto";
import http from "node:http";
import { spawn as nodeSpawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { legMessageAllowed, VOXL_HTTP_ALLOW } from "../voxl/protocol.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// The voxl argv is a pure function so tests can assert the mandated flags.
// NOTE: --read-only is deliberately absent — it is server-wide in voxl and
// would also block the driver seat's input. Spectator filtering is enforced
// per leg at the funnel edge and again here before bytes reach voxl.
export function voxlArgs({ addr = "127.0.0.1:6901", password, allowedOrigin }) {
  if (!password) throw Error("voxlArgs needs a password");
  const args = [
    "--addr", addr,
    "--password", password,
    "--enable-clipboard=false",
  ];
  if (allowedOrigin) args.push("--allowed-origins", allowedOrigin);
  return args;
}

const MAX_VIEW_BYTES = 512 * 1024;
const MAX_FEED_BODY = 1024 * 1024;
const HTTP_BODY_CAP = 4 * 1024 * 1024;

export class VoxlBridge {
  constructor({
    env = process.env,
    spawn = nodeSpawn,
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = globalThis.fetch,
    createServer = http.createServer,
    now = Date.now,
    log = () => {},
    password = null,
  } = {}) {
    this.env = env;
    this.spawn = spawn;
    this.WS = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.createServer = createServer;
    this.now = now;
    this.log = log;
    this.password = password || crypto.randomBytes(24).toString("base64url");
    this.funnel = String(env.VA_FUNNEL_URL || "").replace(/\/+$/, "");
    this.room = String(env.VA_ROOM || "");
    this.streamToken = String(env.VA_STREAM_TOKEN || "");
    this.viewFeed = String(env.VA_VIEW_FEED || "");
    this.voxlPort = Number(env.VA_VOXL_PORT || 6901);
    this.feedPort = Number(env.VA_FEED_PORT || 7777);
    this.webDir = env.VA_WEB_DIR || "/app/public";
    this.children = new Map(); // name -> child
    this.legs = new Map();     // leg id -> {viewer, local, access}
    this.ctl = null;
    this.feedServer = null;
    this.latestView = null;
    this.stopped = false;
    this._reconnect = null;
  }

  get enabled() {
    return Boolean(this.funnel && this.room && this.streamToken);
  }
  get voxlHttp() {
    return `http://127.0.0.1:${this.voxlPort}`;
  }
  get funnelOrigin() {
    try {
      const u = new URL(this.funnel.replace(/^ws/, "http"));
      return u.origin;
    } catch {
      return "";
    }
  }

  // ---- lifecycle ------------------------------------------------------------
  async start() {
    if (!this.enabled) {
      this.log("voxl-bridge disabled (missing funnel/room/stream token)");
      return false;
    }
    this._startFeedServer();
    this._connectCtl();
    return true;
  }

  stop() {
    this.stopped = true;
    if (this._reconnect) clearTimeout(this._reconnect);
    try {
      this.ctl?.close();
    } catch {}
    for (const leg of [...this.legs.keys()]) this._dropLeg(leg);
    for (const child of this.children.values()) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    this.children.clear();
    try {
      this.feedServer?.close();
    } catch {}
  }

  // ---- feed server: renderer posts views, page pulls them --------------------
  _startFeedServer() {
    if (this.feedServer) return;
    const server = this.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://feed");
      try {
        if (req.method === "POST" && url.pathname === "/view") {
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_FEED_BODY) {
              res.writeHead(413);
              return res.end();
            }
            chunks.push(chunk);
          }
          const body = Buffer.concat(chunks);
          if (body.length <= MAX_VIEW_BYTES) this.latestView = body;
          res.writeHead(204);
          return res.end();
        }
        if (req.method === "GET" && url.pathname === "/view") {
          if (!this.latestView) {
            res.writeHead(204);
            return res.end();
          }
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(this.latestView);
        }
        if (req.method === "GET" && url.pathname === "/healthz") {
          res.writeHead(200, { "content-type": "text/plain" });
          return res.end("ok");
        }
        if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
          const html = await readFile(path.join(HERE, "mode-c.html"));
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          return res.end(html);
        }
        if (req.method === "GET" && url.pathname === "/render.js") {
          const js = await readFile(path.join(this.webDir, "render.js"));
          res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
          return res.end(js);
        }
        res.writeHead(404);
        res.end();
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    server.listen(this.feedPort, "127.0.0.1");
    this.feedServer = server;
  }

  // ---- processes ---------------------------------------------------------------
  _spawn(name, cmd, args, extraEnv = {}) {
    const existing = this.children.get(name);
    if (existing) return existing;
    const child = this.spawn(cmd, args, {
      env: { PATH: process.env.PATH || "/usr/bin:/bin", ...extraEnv },
      stdio: ["ignore", "inherit", "inherit"],
    });
    this.children.set(name, child);
    child.on?.("exit", (code) => {
      this.children.delete(name);
      // Deliberate stops (stream stop / shutdown) are not failures.
      if (this._expectedExit?.delete(name)) return;
      if (!this.stopped && name !== "xvfb")
        this._report({ t: "stream-state", state: "failed", detail: `${name} exited ${code}` });
    });
    return child;
  }

  ensureVoxl() {
    if (this.children.has("voxl")) return;
    const args = voxlArgs({
      addr: `127.0.0.1:${this.voxlPort}`,
      password: this.password,
      allowedOrigin: this.funnelOrigin || undefined,
    });
    this._spawn(
      "voxl",
      this.env.VA_VOXL_BIN || "voxl",
      args,
      { DISPLAY: ":77" },
    );
  }

  ensureRenderer() {
    if (!this.viewFeed || this.children.has("xvfb")) return;
    const w = Number(this.env.VA_RENDER_W || 1280);
    const h = Number(this.env.VA_RENDER_H || 720);
    this._spawn(
      "xvfb",
      this.env.VA_XVFB_BIN || "Xvfb",
      [":77", "-screen", "0", `${w}x${h}x24`],
    );
    this._spawn(
      "browser",
      this.env.VA_BROWSER_BIN || "chromium",
      [
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--autoplay-policy=no-user-gesture-required",
        `http://127.0.0.1:${this.feedPort}/`,
      ],
      { DISPLAY: ":77" },
    );
  }

  stopStream() {
    this._expectedExit = this._expectedExit || new Set();
    for (const name of ["browser", "xvfb", "voxl"]) {
      const child = this.children.get(name);
      if (child) {
        this._expectedExit.add(name);
        try {
          child.kill("SIGTERM");
        } catch {}
        this.children.delete(name);
      }
    }
  }

  // ---- control channel ---------------------------------------------------------
  _connectCtl() {
    if (this.stopped || !this.WS) return;
    const wsUrl =
      this.funnel.replace(/^http/, "ws") +
      `/ws/voxl-ctl?room=${encodeURIComponent(this.room)}&token=${encodeURIComponent(this.streamToken)}`;
    let ws;
    try {
      ws = new this.WS(wsUrl);
    } catch (error) {
      this._report({ t: "stream-state", state: "failed", detail: "ctl connect: " + error.message });
      return this._scheduleReconnect();
    }
    this.ctl = ws;
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          t: "hello",
          renderer: this.viewFeed ? "xvfb+browser" : "native",
        }),
      );
    };
    ws.onmessage = (event) => this._ctlMessage(event.data);
    ws.onclose = () => {
      if (this.ctl === ws) this.ctl = null;
      for (const leg of [...this.legs.keys()]) this._dropLeg(leg);
      if (!this.stopped) this._scheduleReconnect();
    };
    ws.onerror = () => {};
  }
  _scheduleReconnect() {
    if (this._reconnect || this.stopped) return;
    this._reconnect = setTimeout(() => {
      this._reconnect = null;
      this._connectCtl();
    }, 1000);
    this._reconnect.unref?.();
  }
  _report(msg) {
    try {
      this.ctl?.readyState === 1 && this.ctl.send(JSON.stringify(msg));
    } catch {}
  }

  _ctlMessage(data) {
    let msg;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    switch (msg.t) {
      case "leg-attach":
        this._attachLeg(msg);
        break;
      case "leg-detach":
        this._dropLeg(msg.leg);
        break;
      case "http":
        this._serveHttp(msg);
        break;
      case "stream":
        if (msg.op === "start") {
          this.ensureVoxl();
          this.ensureRenderer();
        } else if (msg.op === "stop") {
          this.stopStream();
        }
        break;
      default:
        break;
    }
  }

  // ---- legs ---------------------------------------------------------------------
  async _attachLeg({ leg, access, token } = {}) {
    if (!leg || typeof leg !== "string") return;
    if (this.legs.has(leg)) return this._dropLeg(leg);
    this.ensureVoxl();
    const wsUrl = `ws://127.0.0.1:${this.voxlPort}/ws?token=${encodeURIComponent(this.password)}`;
    let local;
    try {
      local = new this.WS(wsUrl);
    } catch {
      return;
    }
    const rec = { local, access: access === "input" ? "input" : "watch", viewer: null, queue: [] };
    this.legs.set(leg, rec);
    const openLocal = new Promise((resolve) => {
      local.onopen = resolve;
      local.onerror = resolve;
    });
    await Promise.race([openLocal, new Promise((r) => setTimeout(r, 5000).unref?.())]);
    if (local.readyState !== 1) return this._dropLeg(leg);
    let viewer;
    try {
      viewer = new this.WS(legUrlFor(this.funnel, this.room, leg, token));
    } catch {
      return this._dropLeg(leg);
    }
    rec.viewer = viewer;
    viewer.binaryType = "arraybuffer";
    local.binaryType = "arraybuffer";
    viewer.onopen = () => {
      for (const q of rec.queue.splice(0)) this._viewerToLocal(leg, q.data, q.binary);
    };
    viewer.onmessage = (event) => this._viewerToLocal(leg, event.data, isBinary(event));
    viewer.onclose = () => this._dropLeg(leg);
    viewer.onerror = () => {};
    local.onmessage = (event) => {
      if (rec.viewer?.readyState === 1) rec.viewer.send(event.data);
    };
    local.onclose = () => this._dropLeg(leg);
    local.onerror = () => {};
  }

  _viewerToLocal(leg, data, isBinary) {
    const rec = this.legs.get(leg);
    if (!rec) return;
    // Second enforcement layer: watch legs can never push input/clipboard/
    // mic bytes toward voxl, even if the funnel edge were bypassed.
    if (!legMessageAllowed(rec.access, isBinary ? data : String(data))) return;
    if (rec.local.readyState !== 1) {
      if (rec.queue.length < 64 && !isBinary) rec.queue.push({ data: String(data), binary: false });
      return;
    }
    rec.local.send(data, { binary: isBinary });
  }

  _dropLeg(leg) {
    const rec = this.legs.get(leg);
    if (!rec) return;
    this.legs.delete(leg);
    try {
      rec.viewer?.close();
    } catch {}
    try {
      rec.local?.close();
    } catch {}
  }

  // ---- http conduit ---------------------------------------------------------------
  async _serveHttp({ id, method, path: reqPath } = {}) {
    const reply = (msg) => this._report({ t: "http-res", id, ...msg });
    if (method !== "GET" || !VOXL_HTTP_ALLOW.has(reqPath))
      return reply({ status: 404, headers: {}, body: "" });
    if (!this.children.has("voxl")) this.ensureVoxl();
    const sep = reqPath.includes("?") ? "&" : "?";
    const url = `${this.voxlHttp}${reqPath}${sep}token=${encodeURIComponent(this.password)}`;
    try {
      const res = await this.fetchImpl(url);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > HTTP_BODY_CAP) return reply({ status: 502, headers: {}, body: "" });
      const headers = {};
      const ct = res.headers.get("content-type");
      if (ct) headers["content-type"] = ct;
      reply({
        status: res.status,
        headers,
        body: buf.toString("base64"),
      });
    } catch (error) {
      reply({ status: 502, headers: {}, body: "" });
      this.log("voxl-http", { path: reqPath, error: String(error?.message || error).slice(0, 120) });
    }
  }
}

function isBinary(event) {
  return typeof event.data !== "string";
}
function legUrlFor(funnel, room, leg, token) {
  return (
    funnel.replace(/^http/, "ws") +
    `/ws/voxl-leg?room=${encodeURIComponent(room)}&leg=${encodeURIComponent(leg)}&token=${encodeURIComponent(token || "")}`
  );
}

// Direct-execution entry: the VM image runs this file as a process.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const bridge = new VoxlBridge();
  bridge.start().then((ok) => {
    if (!ok) process.exit(0);
  });
  const bye = () => bridge.stop();
  process.on("SIGTERM", bye);
  process.on("SIGINT", bye);
}
