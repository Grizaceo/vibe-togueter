# Mode C (voxl pixel stream) and the live Codex view (phase 5)

Status: **plan, written 2026-11-10 before the code**, as the roadmap asks. It
implements roadmap phase 5 ("Mode C and a live view of Codex") on top of the
phase-4 runtime in [VM3_RUNTIME](VM3_RUNTIME.md). The game protocol contract
stays [GAME_PROTOCOL](GAME_PROTOCOL.md); mode C is already a declared delivery
mode there (`manifest.delivery` accepts `"C"`).

## 1. What phase 5 must deliver

- **Fallback A→C inside VM3.** When mode A delivery fails, the room switches to
  a pixel stream without dropping players: a headless browser on Xvfb inside
  VM3 draws the same display list and voxl streams the screen. This also covers
  native games that have no mode-A adapter (their own UI is already on the
  display; no renderer is needed).
- **A read-only voxl view of VM1** in Studio and in the overlay, so viewers can
  watch Codex build.
- **Done when:** a forced A failure switches the room to C without dropping
  players.

## 2. voxl facts this design relies on (verified 2026-11-10)

Source: [tembo/voxl](https://github.com/tembo/voxl) (`main`, Rust; MIT code,
binary links GPL-2.0 x264 — see §9).

- **Transport.** One WebSocket per client carries everything. Binary messages
  have a type byte: server→client `0x01` video (H.264 Annex-B stripes, 16-byte
  header), `0x02` audio, `0x03` cursor, `0x04` clipboard image; client→server
  `0x11` clipboard image, `0x12`/`0x13` microphone. Text client→server messages
  are comma commands; server→client text is JSON (`hello`, `ping`, `clip`,
  `mic`, `close`).
- **Multi-viewer is native.** `src/hub.rs` keeps `clients: Vec<Client>`; one
  encoder feeds all of them and each client has independent flow control
  (per-client ack tracking, keyframe requests, delivered-rate estimate). The
  README does not document a viewer cap; the design here treats "one voxl
  server, N viewer legs" as supported and keeps a configurable cap at the
  funnel anyway.
- **`--read-only` is server-wide**, enforced at command dispatch
  (`READ_ONLY_COMMANDS = a, v, au, kf, po`): input commands (`m`, `b`, `s`,
  `sp`, `k`, `r`, `c`, `mi`, `sz`) and every binary message are dropped. There
  is no per-connection read-only, so per-viewer policy lives at the funnel
  (§5.4); `--read-only` is still used wherever the *whole* stream is
  watch-only (the VM1 view).
- **Auth.** voxl requires a password on every request except its public assets
  (`/client.js`, `/worker.js`, `/audio.js`, `/mic.js`, `/favicon.ico`,
  `/inter.woff2`, `/healthz`). It travels as `?token=` (the printed sign-in
  link), `Authorization: Bearer`, or Basic. The platform **never** uses
  voxl's generated/default password: the guest generates a random
  per-incarnation password that never leaves the VM (§4.2).
- **Host/origin checks.** voxl answers only IP/localhost hosts and its own
  page's origin unless `--allowed-hosts`/`--allowed-origins` name others.
  Non-browser clients (our guest bridge) send no `Origin` and pass. The
  mandated flags still set `--allowed-origins` to the funnel origin as
  defense in depth (§6.3).
- **The web client is servable under a subpath.** `main.ts` builds the socket
  as `new URL('ws', location.href)` and copies `location.search` into it;
  `worker.js`, `favicon.ico` and `inter.woff2` resolve relative to the page
  URL. Serving voxl's page at `/voxl/<roomKey>/` therefore makes the stock
  client connect to `/voxl/<roomKey>/ws?<page query>` — no voxl patch, no
  vendored build artifacts (§5.3).
- **Cost.** x264 on CPU, no GPU path yet: the README reports ~1.3–1.7 cores
  for a busy 2560×1600 desktop including the X server. Our renderer targets
  the mode-A world size (1280×720 by default), which is a quarter of that
  area; the VM3 image size is an open question (§9).
- **License.** voxl's code is MIT but it links GPL-2.0 x264, so a distributed
  voxl binary — and a VM image bundling one — is distributed under the GPL.
  Owner decision required (§9.1).

## 3. Topology additions

Phase 4's three zones are unchanged. Mode C adds one leg type and one guest
component; nothing new is publicly reachable.

```
viewer browser ──WSS──▶ FUNNEL ──WSS(out)──▶ guest bridge (in VM3/VM1)
   /voxl/<key>/            │                     │ spawn/supervise
   page + assets           │  leg splice         ▼
   /voxl/<key>/ws          │              voxl @127.0.0.1:6901
   (grant in ?token=)      │              Xvfb :<n> + renderer page
                           │              (adapter games) or native UI
```

- **Guest bridge** (`src/vm3/voxl-bridge.js`, platform code baked into the
  image next to `guest-agent.js`): owns the voxl process, the renderer feed,
  the HTTP conduit to voxl's public assets, and one outbound leg socket per
  authorized viewer. It dials out only; VM3/VM1 still accept no inbound.
- **Funnel** (`src/funnel/voxl.js`): serves the voxl page/assets by proxying
  them through the guest conduit, terminates viewer leg sockets, verifies
  stream grants, filters watch legs, and splices each viewer leg to a guest
  leg socket.
- **Vault**: mints short-lived signed stream grants (ed25519, same key as
  seat tokens — the funnel already holds the public key), decides each
  grant's `access` class, and tells the guest when to start/stop the stream.

## 4. Guest side

### 4.1 Process layout inside the image

```
guest-agent.js ──JSON lines──▶ /ws/game (unchanged, mode A control+frames)
      │ on frame/ready: POST view ──▶ bridge feed (127.0.0.1)
      ▼
voxl-bridge.js ──spawn──▶ voxl --addr=127.0.0.1:6901 <mandated flags>
                ──spawn──▶ Xvfb :<n>            (mode C only)
                ──spawn──▶ <browser> mode-c page (adapter games only)
                ──dial out──▶ funnel /ws/voxl-ctl   (control + HTTP conduit)
                ──dial out──▶ funnel /ws/voxl-leg   (one per viewer leg)
                ──dial in?? no: local WS client ──▶ ws://127.0.0.1:6901/ws
```

- The **bridge** is the only process that talks to voxl and to the funnel's
  video endpoints. It is trusted platform code; the game stays untrusted.
- For **adapter games** (va-game/1), the display list still arrives as
  `frame`/`ready` game lines. `guest-agent.js` additionally POSTs each `view`
  to the bridge feed when `VA_VIEW_FEED` is set (§4.3). Input is *not*
  routed through the desktop: viewers keep using the existing
  viewer→funnel→vault→game input path, already seat- and schema-checked.
  Every video leg is therefore watch-only in this mode.
- For **native games** (phase 6 artifacts, no mode-A adapter), the game
  draws its own UI on the X display; no renderer runs. Input, when the
  manifest/session designates an active seat, flows through an `access:
  "input"` leg (§5.4). Phase 5 ships the machinery; no native game exists
  yet to exercise it end to end.

### 4.2 The voxl process (mandated flags)

The bridge spawns voxl with an injected `spawn` (tests fake it; the real
binary path comes from image config). The flag set is fixed by the bridge —
operators cannot widen it:

```
voxl --addr=127.0.0.1 --port=<p>
     --enable-basic-auth --basic-auth-password=<random per incarnation>
     --enable-clipboard=false
     --audio-enabled=false --microphone-enabled=false
     --file-transfers=none
     --enable-resize=false
     --allowed-origins=<funnel origin>
     [--read-only]            # only for always-watch streams (VM1 view)
     [--framerate=30]         # mode C default; world is 1280x720
```

- The password is `crypto.randomBytes(16)` per bridge start, passed via env
  or flag, used only in the bridge's own local WS URLs. It is never sent to
  the funnel or a viewer, and it is **not** voxl's generated-and-printed
  default — the printed link is discarded.
- `--read-only` is used when the whole stream is watch-only (the VM1 Codex
  view). Game rooms run read-write so an `access:"input"` leg can drive the
  desktop; per-viewer read-only is enforced at the funnel (§5.4), which is
  the only path to voxl anyway.
- Clipboard is off entirely (`--enable-clipboard=false`): no `clip` messages,
  no clipboard binary frames, nothing to filter.
- No audio, no microphone, no file transfers, no dynamic resize (a `sz`
  command would change the desktop for every viewer).

### 4.3 The renderer (adapter games)

A small platform page (`mode-c.html` + `render.js`, shipped in the image)
shows the game exactly as a mode-A browser would:

- The bridge runs a `node:http` server on `127.0.0.1` serving the page and:
  - `POST /view` — `guest-agent.js` pushes each `frame`/`ready` `view`
    (fire-and-forget; `VA_VIEW_FEED=http://127.0.0.1:<p>/view`);
  - `GET /view` — the page polls (~30 Hz) and `drawFrame()`s onto a
    fullscreen canvas sized to `view.world`;
  - `GET /healthz` — liveness for the bridge supervisor.
- Polling over localhost needs no WebSocket server and no extra dependency;
  a missed poll just shows the previous frame. Latency added is ≤ one poll
  interval plus voxl's own pipeline — acceptable for a fallback path, and
  documented as such.
- The browser is a normal (non-headless) browser window on the Xvfb display,
  so voxl captures it like any other window. Which browser ships in the
  image is an open question (§9.3); the bridge takes the command from config.

### 4.4 The bridge (`voxl-bridge.js`)

Env (injected by the backend like the guest agent's): `VA_FUNNEL_URL`,
`VA_ROOM`, `VA_STREAM_TOKEN`, `VA_VOXL_ADDR` (default `127.0.0.1:6901`),
`VA_VIEW_FEED_PORT` (0 = renderer off), `VA_VOXL_BIN`, `VA_DISPLAY`,
`VA_ALLOWED_ORIGINS`.

- Connects out to `/ws/voxl-ctl?room=…&token=…` (the stream token is
  single-use, minted per incarnation beside the game token — §6.2).
- On `{t:"http", id, method, path}` from the funnel: fetches
  `http://<voxl><path>` **with the local password appended**, and replies
  `{t:"http-res", id, status, headers, body(b64)}`. Path allowlist only —
  the page shell and its public assets (§5.3); `/screenshot`, `/record`,
  `/wait`, `/files/*`, `/stats` and `/ws` are never proxied.
- On `{t:"leg-attach", leg, access}`: opens a local voxl client
  (`ws://<voxl>/ws?token=<local pw>`) **and** dials
  `/ws/voxl-leg?room=…&token=<legToken>`; once both are open it splices them
  byte-for-byte in both directions until either closes, then cleans up both.
  Text and binary WS messages pass through untouched — the voxl protocol is
  end-to-end; the funnel's filtering happens on the viewer side (§5.4).
- On `{t:"stream", cmd:"start"|"stop"}` (or first leg attach): spawns
  voxl (+ Xvfb + browser for adapter games). On `stop`, socket close or
  incarnation end: kills children, exits — a VM reset means a new bridge.

## 5. Funnel side

### 5.1 New endpoints

| Endpoint | Peer | Auth | Carries |
|---|---|---|---|
| `GET /voxl/<roomKey>/` and assets | viewer browser | none (public voxl assets) | proxied voxl page + client files via the room's ctl conduit |
| `GET /voxl/<roomKey>/ws` (upgrade) | viewer browser | `?token=<stream grant>` | one voxl protocol leg, filtered by grant `access` |
| `/ws/voxl-ctl` (upgrade) | guest bridge | per-incarnation stream token (single use) | `{t:"http"}` conduit, `{t:"leg-attach"/"leg-detach"}`, `{t:"stream"}` cmds |
| `/ws/voxl-leg` (upgrade) | guest bridge | funnel-minted leg token (HMAC, exp) | raw splice to the matching viewer leg |

`roomKey` is `encodeURIComponent(room)`; the grant's `room` claim must match
the path room or the leg is refused. Room ids are not secrets (viewer sockets
already take `?room=`); the grant is the credential.

### 5.2 Stream grants

`src/voxl/grant.js`: `vs1.<b64 claims>.<b64 ed25519 sig>` — same construction
as seat tokens (`v1.`), different prefix and claims:

```json
{"v":1,"t":"voxl","room":"…","sub":"twitch:…","access":"watch|input","exp":…,"jti":"…"}
```

- **Minted by the vault only**, signed with the seat private key; the funnel
  verifies statelessly with the room's `seatKey` (signature, `t`, `room`,
  `exp`). TTL is short (default 10 min, configurable); grants are bearer
  credentials — replay inside the TTL only re-opens the same watch stream,
  and seat revocation (`seat-revoke`) closes legs by `sub` exactly like it
  closes viewer sockets today.
- **Requested on demand**: a seated viewer sends `{t:"stream-request"}` on
  its existing `/ws` viewer socket (funnel `viewer-event` → vault
  `FunnelViewers`). The vault answers `{t:"stream-grant", token, exp,
  access, url}` where `url` is `<funnel>/voxl/<roomKey>/?token=<token>`.
  Requests are refused when the room's delivery is not `"c"` or the viewer
  is `pending`.
- **`access` is decided by the vault**: `"watch"` for spectators, extra
  players and every leg of an adapter-game mode-C room (input stays on the
  protocol channel); `"input"` only for the session's designated active seat
  of a native mode-C game (phase 6). Phase 5 exercises `watch` everywhere
  and tests `input` as a grant class.

### 5.3 Serving the voxl page

The stock client needs `/`, `client.js`, `worker.js`, `audio.js`, `mic.js`,
`favicon.ico`, `inter.woff2` under the page's directory. The funnel proxies
exactly that allowlist through the room's ctl conduit (`{t:"http"}`), caches
per room+incarnation (assets are identical for every viewer), and never
proxies anything else. If no conduit is attached the routes answer 503 —
mode A rooms simply have no `/voxl/` surface.

The page URL a viewer opens is the grant `url` plus `&stats`-free defaults;
the client copies the whole query into the WS URL, so `token` arrives
without extra plumbing.

### 5.4 Viewer leg policy

Each `/voxl/<roomKey>/ws` connection is bound to `{room, sub, access, exp}`
from its grant. The funnel splices it to a guest leg. On the
viewer→guest direction it enforces:

- **`access:"watch"`** — text commands are filtered to voxl's own
  `READ_ONLY_COMMANDS` (`a`, `v`, `au`, `kf`, `po`); **all binary messages
  are dropped** (clipboard/mic). This mirrors `--read-only` per leg even
  though voxl's flag is server-wide. Server→viewer traffic passes
  untouched (video, cursor; clipboard is already off by flag).
- **`access:"input"`** — commands and binary pass through (still under the
  viewer rate limit and `bufferedAmount` cap). Only the vault can mint this
  class, for the active seat only.
- Grant expiry mid-leg: the leg is closed when `exp` passes; the viewer
  re-requests a grant (the play page does this on `close`).

This is the funnel's only new per-message inspection; everything else stays
a byte pipe.

## 6. Vault side and the A→C path

### 6.1 Delivery state

Room delivery (`"a"` | `"c"`) is vault state pushed to the funnel as
`{t:"room", msg:{t:"delivery", mode}}` — the same room-message channel as
`waiting`/`game`/`fallback`. The funnel stores it per room, includes it in
the viewer `welcome`/`seat` envelope, and broadcasts changes. `play.js`
keeps the canvas for `"a"` and embeds the grant `url` in an iframe for `"c"`.

### 6.2 Tokens per incarnation

`GameVmManager._activate` mints **two** tokens per incarnation: the game
token (existing, `/ws/game`) and a stream token (new, `/ws/voxl-ctl`), both
registered through the same `game-token` funnel messages and both injected
into the guest as env (`VA_GAME_TOKEN`, `VA_STREAM_TOKEN`). Backends pass
`agent.streamToken` through unchanged; images that lack mode C simply never
use it.

### 6.3 Triggering C

`host.js` gains a small `DeliveryController` (`src/vm3/delivery.js`):

- **Explicit**: `setDelivery("c")` (streamer button / Studio / tests).
- **Automatic — delivery stall**: the funnel already reports frame liveness
  separately from protocol health. When `health` traffic is fresh but no
  `frame` has fanned out for `stallMs` (default ~3 s, configurable), the
  funnel sends `{t:"delivery-stall", room}`; the host switches to C if mode C
  is enabled for the session (`modeC: {enabled, stallMs, …}` in host config).
  A game that is actually dead still produces `game-error` → the existing
  reset fallback; mode C cannot revive a dead game, only a dead display
  path.
- **Start/stop plumbing**: on entering `"c"` the host sends
  `{t:"stream-cmd", cmd:"start"}` through the vault channel (funnel forwards
  it to the room's ctl conduit); the bridge spawns voxl (+ renderer). On
  `"a"`/close it sends `cmd:"stop"`. If the bridge reports the stream cannot
  start (`{t:"stream-state", state:"failed"}` upstream), the host falls back
  to the classic reset — C is an upgrade path, never a new way to strand
  players.

**Why players don't drop:** seats, input, chat, effects and the viewer
sockets are untouched. `GameSession` keeps running against the same game
incarnation; only the pixel source changes (canvas display list → voxl
iframe). The funnel simply stops sending `k`/`d`/`state` frames to viewers
once `delivery==="c"` (they would be dead bytes), while seat/chat/waiting
traffic continues on the same sockets.

### 6.4 `createVm3Host` wiring

Phase 5 does **not** wire `createVm3Host` into `server.js`: the funnel+VM3
composition is exercised by tests and the conformance suite, and the production
cutover (which backend, which images, real provider sessions) remains an
owner-approved deployment step, exactly as in phase 4. Mode C lands as
library + spec + tests inside the VM3/funnel modules; the VM1 view helper
(§7) is likewise library-level until the builder image supports it.

## 7. The VM1 read-only view (live Codex)

VM1 is the builder VM (CreateOS today). The view reuses every piece above —
only the room and the trust level differ:

- **Room**: a synthetic funnel room `view-<leaseOrSessionId>` per active
  builder lease. The vault opens a `FunnelChannel` for it (same HMAC auth —
  the room string is arbitrary) and registers a stream token for the
  builder's bridge exactly like §6.2.
- **Guest side**: the builder image runs the same `voxl-bridge.js` plus
  voxl with `--read-only` (nobody may ever drive the builder desktop through
  this view) and `--enable-clipboard=false` etc. Codex runs inside a
  terminal on the Xvfb display — image work, §9.3. The bridge dials
  `/ws/voxl-ctl` outbound, same as VM3.
- **Grants**: always `access:"watch"`, TTL as configured. Two consumers:
  - **Studio** (private): a vault endpoint behind the existing owner auth
    returns `{url}` for the active build view; Studio embeds it.
  - **Overlay** (public broadcast): the controller includes the grant URL in
    the overlay payload only while a build is live; the overlay embeds it.
    The grant *is* the access control — short-lived, watch-only, closed on
    lease end or `seat-revoke`-equivalent teardown.
- **Egress policy change**: the builder VM's allowlist gains the funnel host
  (today: key broker only). Required by the task ("voxl reachable only
  through the funnel") and consistent with the three-zone rule — flagged
  for owner confirmation (§9.4).

## 8. Implementation slices

Each slice lands with `node:test` coverage and `npm test` + `vitrina check`
before commit; voxl/Xvfb/QEMU are always faked or absent — tests prove
routing, auth, filtering and lifecycle, never pixels.

1. `docs/platform/MODE_C_VOXL.md` (this file) + roadmap/platform README.
2. `src/voxl/grant.js` + `src/voxl/protocol.js` — grant issue/verify and the
   voxl command/binary classification shared by funnel and tests.
3. `src/funnel/voxl.js` — ctl conduit, leg sockets, HTTP asset proxy,
   grant verification, watch-leg filtering; wired into `createFunnel`.
   Tests: real localhost WS, fake guest legs; forged/expired/wrong-room
   grants refused; watch legs cannot emit input commands or binary; input
   legs pass; assets proxied only through the allowlist; no conduit → 503.
4. `src/vm3/voxl-bridge.js` — spawn supervision with mandated flags, local
   password, feed server, leg splicing, HTTP conduit allowlist. Tests:
   injected spawn/WebSocket/fetch; flag set asserted; password never leaves
   the guest; splice both directions; allowlist enforced.
5. `guest-agent.js` view forwarding (`VA_VIEW_FEED`) + `host.js`
   `DeliveryController` + funnel `delivery`/`stream-cmd`/`delivery-stall`
   messages + `FunnelViewers` `stream-request`→grant. Tests: forced stall →
   `delivery:"c"` broadcast, session/seats/input unaffected, grant minted
   and verifiable at the edge, stream start/stop commands reach the conduit.
6. `src/voxl/build-view.js` — vault helper for the VM1 view (channel per
   build room, watch-grant minting for Studio/overlay consumers). Tests
   against the real funnel with fakes.

## 9. Open questions for the owner

1. **x264/GPL.** voxl links GPL-2.0 x264: any distributed binary or VM image
   bundling it is GPL. Options: (a) accept GPL for the image artifact and
   publish corresponding source offers; (b) build voxl against a non-GPL
   H.264 encoder (x264 has no such build; would need a different encoder —
   out of scope); (c) treat the VM image as a deployed artifact, not
   distributed — confirm which applies before images ship.
2. **Multi-viewer cap.** voxl fans out natively; the funnel still needs a
   policy number (per-room leg cap, per-sub leg cap). Proposal: 32 legs/room,
   2 legs/sub, legs auto-close on grant expiry — confirm.
3. **Base images.** VM3 mode-C image needs Xvfb (+ the patched Xvfb voxl
   recommends for smooth scroll), a browser for the renderer page, voxl
   itself, and the bridge/agent. VM1's image needs the same minus the
   renderer, plus whatever runs Codex in a terminal. Both are build
   artifacts to produce and review; this phase defines interfaces only.
4. **Builder→funnel egress.** VM1's allowlist gains the funnel host for the
   Codex view. Confirm against the "key broker only" rule in
   SESSION_FLOW.md.
5. **Input legs.** Phase 5 ships watch legs only; `access:"input"` activates
   with native-game artifacts (phase 6). Confirm the active-seat rule (first
   player seat? streamer-designated?) when that lands.
6. **Studio/overlay wiring.** The endpoints and payload fields are defined
   here; wiring them into `server.js`/broadcast is a deployment slice that
   also depends on §9.4.
