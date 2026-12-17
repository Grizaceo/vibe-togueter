// Squeak Kitchen — P1 prototype for Vibe Arena (design: .workshop/plans/2026-11-11-squeak-kitchen.md).
// The streamer seat is the head chef; every other seated player is a rat
// (RAT_CAP active, the rest queued). Chefs cook and serve; rats push the
// cart, chop on the mat and squeak. Chat: !menu vote, 🔥 fire burst,
// 🚨 alarm burst.

export const meta = {
  name: 'Squeak Kitchen',
  description:
    'Co-op kitchen chaos: you are a rat, the streamer is the head chef. ' +
    'Move with arrows or WASD. Rats: hold SPACE to work (push the cart, ' +
    'chop on the mat), click to squeak. Chefs: SPACE at a station to pick up, ' +
    'cook or serve, click the floor to ping the cart, click PROMOTE then a ' +
    'rat or sous-chef to promote/demote (max 2 sous-chefs; only the head ' +
    'chef serves). Chat: !menu bistro|picada|izakaya votes the next menu ' +
    '(intermission only). 🔥 x3 = burners cook 2x for 8s. 🚨 x5 = fake ' +
    'inspector alarm (60s cooldown).',
  world: { w: 1280, h: 720 },
  tickRate: 30,
};

export const manifest = {
  protocol: 'va-game/1',
  seats: { player: 80, spectator: null, streamer: 1 },
  input: {
    keys: ['up', 'down', 'left', 'right', 'w', 'a', 's', 'd', 'space'],
    pointer: true,
    actions: [
      { name: 'look', fields: { yaw: [-3.1416, 3.1416], pitch: [-1.4, 0.6] } },
    ],
  },
  chat: {
    commands: [
      {
        name: 'menu',
        args: [{ enum: ['bistro', 'picada', 'izakaya'] }],
        who: 'anyone',
        perActorMs: 5000,
      },
    ],
    bursts: [
      { name: 'fire', token: '🔥', distinct: 3, windowMs: 5000 },
      { name: 'alarm', token: '🚨', distinct: 5, windowMs: 8000 },
    ],
  },
  delivery: ['A'],
};

// ---------- world layout (1280x720 top-down kitchen) ----------
const W = 1280, H = 720;
const FLOOR = { x0: 14, y0: 14, x1: W - 14, y1: H - 14 };
const PANTRY = { x: 30, y: 270, w: 180, h: 180, cx: 120, cy: 360 };
const BURROW = { x: 30, y: 540, w: 180, h: 150, cx: 120, cy: 615 };
const CHOP = { x: 400, y: 270, w: 200, h: 180, cx: 500, cy: 360 };
const STOVE = { x: 790, y: 260, w: 240, h: 200, cx: 910, cy: 360 };
const BURNERS = [
  { x: 858, y: 352 },
  { x: 962, y: 352 },
];
const PASS = { x: 1140, y: 270, w: 124, h: 180, cx: 1202, cy: 360 };
const DOOR = { x: 1080, y: 18, w: 170, h: 64, cx: 1165, cy: 50 };
const HIDES = [
  { x: 620, y: 108, w: 230, h: 85 },
  { x: 930, y: 108, w: 220, h: 85 },
  { x: 640, y: 545, w: 250, h: 90 },
];
const CHOP_OUT = { x: 624, y: 360 }; // chopped-goods pickup point, mat right edge
const INSP_PATH = [
  { x: 1165, y: 62 }, { x: 1050, y: 200 }, { x: 905, y: 352 },
  { x: 640, y: 360 }, { x: 500, y: 360 }, { x: 250, y: 360 },
  { x: 120, y: 615 }, { x: 640, y: 645 }, { x: 1150, y: 130 },
];
const INSP_SPEED = 130, INSP_VISION = 160, INSP_WARN = 4, INSP_TIME = 10;

// ---------- tuning ----------
const RAT_CAP = 24, SOUS_CAP = 2, HANDS_MAX = 2;
const CHEF_SPEED = 220, RAT_SPEED = 180, CHEF_R = 22, RAT_R = 9;
const STATION_RANGE = 50, PROMOTE_RANGE = 20, STOMP_DIST = CHEF_R + RAT_R;
const CART_PUSH_R = 40, CART_MIN_EMPTY = 1, CART_MIN_LOADED = 2;
const CART_W = 84, CART_H = 56, CART_CAP = 3;
const CHOP_COOLDOWN = 0.3, CHOP_UNITS = 12, CHOP_MAT_RATS = 6;
const CHOP_OUT_MAX = 4, CHOP_QUEUE_MAX = 12;
const COOK_TIME = 4, BURN_TIME = 10, FIRE_TIME = 8, FIRE_RATE = 2;
const LOAD_TICK = 0.5;
const SPAWN_PROTECT = 2, SPLAT_TIME = 3, SQEAK_EVERY = 2, SQEAK_TIME = 1.5;
const SERVICE_LEN = 420, CRITIC_LAST = 60, INTER_LEN = 30;
const TICKET_EVERY = 35, FIRST_TICKET = 3, TICKET_TTL = 90, TICKET_MAX = 3;
const AFK_TIME = 45, ALARM_COOLDOWN = 60;
const PROMOTE_ZONE = { x: 16, y: 16, w: 150, h: 44 };
const TICKET_ZONE = { x: 8, y: 62, w: 292, h: 195 };
// First-person look: yaw/pitch bounds mirror manifest.input.actions.look.
// A look stays fresh for LOOK_TTL seconds; the client re-sends it on mouse
// move plus a heartbeat, so a dead FP client falls back to absolute 2D
// movement instead of sticking on a stale camera.
const LOOK_YAW_MAX = 3.1416, LOOK_PITCH_MIN = -1.4, LOOK_PITCH_MAX = 0.6;
const LOOK_TTL = 0.8;

// ---------- menu data (design doc §8) ----------
const INGREDIENTS = {
  tomato: { name: 'Tomato', color: '#e2554f' },
  zucchini: { name: 'Zucchini', color: '#7cb342' },
  eggplant: { name: 'Eggplant', color: '#8e6bbf' },
  onion: { name: 'Onion', color: '#d9b36a' },
  bread: { name: 'Bread', color: '#c98d4b' },
  cheese: { name: 'Cheese', color: '#f2c94c' },
  egg: { name: 'Egg', color: '#f5e6c8' },
  chives: { name: 'Chives', color: '#4caf50' },
  beef: { name: 'Beef', color: '#a0522d' },
  corn: { name: 'Corn', color: '#ffd54f' },
  carrot: { name: 'Carrot', color: '#ef8f3a' },
  sausage: { name: 'Sausage', color: '#b5651d' },
  avocado: { name: 'Avocado', color: '#4e7d3a' },
  chicken: { name: 'Chicken', color: '#e8c39e' },
  soy: { name: 'Soy', color: '#5b4a3f' },
  scallion: { name: 'Scallion', color: '#66bb6a' },
  miso: { name: 'Miso', color: '#8a5a2b' },
  tofu: { name: 'Tofu', color: '#f0ead6' },
  wakame: { name: 'Wakame', color: '#2e7d4f' },
  cabbage: { name: 'Cabbage', color: '#9ccc65' },
  flour: { name: 'Flour', color: '#efe6d0' },
  pork: { name: 'Pork', color: '#d98a8a' },
};
const MENUS = {
  bistro: {
    label: 'Bistro',
    recipes: [
      { name: 'Veggie Tian', ings: ['tomato', 'zucchini', 'eggplant'] },
      { name: 'Onion Soup',  ings: ['onion', 'bread', 'cheese'] },
      { name: 'Herb Omelette', ings: ['egg', 'chives', 'cheese'] },
    ],
  },
  picada: {
    label: 'Picada',
    recipes: [
      { name: 'Empanada',  ings: ['beef', 'onion', 'egg'] },
      { name: 'Cazuela',   ings: ['beef', 'corn', 'carrot'] },
      { name: 'Completo',  ings: ['bread', 'sausage', 'avocado'] },
    ],
  },
  izakaya: {
    label: 'Izakaya',
    recipes: [
      { name: 'Yakitori',   ings: ['chicken', 'soy', 'scallion'] },
      { name: 'Miso Soup',  ings: ['miso', 'tofu', 'wakame'] },
      { name: 'Okonomiyaki', ings: ['cabbage', 'flour', 'pork'] },
    ],
  },
};
const MENU_ORDER = ['bistro', 'picada', 'izakaya'];

// ---------- small helpers ----------
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const hypot = Math.hypot;
const insideRect = (x, y, r, m = 0) =>
  x >= r.x - m && x <= r.x + r.w + m && y >= r.y - m && y <= r.y + r.h + m;
const distToRect = (x, y, r) => {
  const dx = Math.max(r.x - x, 0, x - (r.x + r.w));
  const dy = Math.max(r.y - y, 0, y - (r.y + r.h));
  return hypot(dx, dy);
};
const fmtTime = (t) => {
  t = Math.max(0, Math.ceil(t));
  return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
};
const isActor = (p) => p.status === 'chef' || p.status === 'sous' || p.status === 'rat';
// Dead rats still hold their slot until they respawn at the burrow.
const countRats = (state) => {
  let n = 0;
  for (const p of state.__players.values()) {
    if (p.status === 'rat' || p.status === 'dead') n++;
  }
  return n;
};
const countSous = (state) => {
  let n = 0;
  for (const p of state.__players.values()) if (p.status === 'sous') n++;
  return n;
};
const placeAtBurrow = (p) => {
  p.x = BURROW.x + 14 + Math.random() * (BURROW.w - 28);
  p.y = BURROW.y + 14 + Math.random() * (BURROW.h - 28);
};
const inHudZone = (x, y) =>
  insideRect(x, y, PROMOTE_ZONE) || insideRect(x, y, TICKET_ZONE);
const inHideOrBurrow = (p) =>
  insideRect(p.x, p.y, BURROW, 4) || HIDES.some((h) => insideRect(p.x, p.y, h, 2));

// ---------- state ----------
function newPlayer(id, name, seat) {
  return {
    id, name, seat,
    status: 'queued', x: 0, y: 0, r: RAT_R, placed: false,
    keys: {}, ptrDown: false,
    yaw: 0, pitch: 0, lookUntil: -1,
    hands: [], work: false, moved: false, pushing: false,
    spawnT: 0, lastInput: -1e9, lastChop: -1e9,
    squeakAt: -1e9, squeakUntil: -1e9,
    pushT: 0, chopN: 0, cleanT: 0, activeT: 0, stomps: 0,
    deadT: 0, streak: 0,
  };
}

function genVisits() {
  const times = [45 + Math.random() * 320];
  if (Math.random() < 0.5) times.push(Math.min(405, times[0] + 40 + Math.random() * 80));
  return times.sort((a, b) => a - b);
}

function startService(state, menu) {
  state.phase = 'service';
  state.serviceT = 0;
  state.interT = 0;
  if (menu) state.menu = menu;
  state.tickets = [];
  state.nextTicketIn = FIRST_TICKET;
  state.svcServed = 0;
  state.svcExpired = 0;
  state.lastResult = null;
  state.inspQueue = genVisits();
  state.inspector = null;
  state.inspWarn = null;
  state.fireT = 0;
  for (const p of state.__players.values()) {
    p.pushT = 0; p.chopN = 0; p.cleanT = 0; p.stomps = 0; p.activeT = 0;
  }
}

export function createState() {
  const state = {
    __players: new Map(),
    queue: [],
    phase: 'service',
    serviceT: 0, serviceLen: SERVICE_LEN, interT: 0,
    menu: 'bistro', menuVotes: {},
    score: 0, reputation: 100,
    tickets: [], nextTicketIn: FIRST_TICKET,
    svcServed: 0, svcExpired: 0, lastResult: null,
    cart: { x: 330, y: 360, w: CART_W, h: CART_H, cargo: [], dest: null, loadT: 0, unloadT: 0, angle: 0 },
    chopQueue: [], chopOutput: [],
    burners: [{ item: null }, { item: null }],
    inspector: null, inspWarn: null, inspQueue: [], lastInspEvent: -1e9,
    fireT: 0,
    marks: [], pings: [],
    promoteMode: false,
    clock: 0, nextUid: 1,
  };
  startService(state, 'bistro');
  return state;
}

// ---------- seats / roles ----------
function admitRat(state, p) {
  if (countRats(state) < RAT_CAP) {
    p.status = 'rat';
    p.r = RAT_R;
    placeAtBurrow(p);
    p.spawnT = SPAWN_PROTECT;
    p.hands = [];
    p.placed = true;
  } else {
    p.status = 'queued';
    if (!state.queue.includes(p.id)) state.queue.push(p.id);
  }
}

function makeChef(state, p) {
  // The streamer seat is unique platform-side; demote any stray chef anyway.
  for (const q of state.__players.values()) {
    if (q !== p && q.status === 'chef') {
      admitRat(state, q);
      q.spawnT = Math.max(q.spawnT, 1);
    }
  }
  p.status = 'chef';
  p.r = CHEF_R;
  p.hands = [];
  if (!p.placed) { p.x = 1050; p.y = 380; p.placed = true; }
}

function fillRatSlot(state) {
  while (countRats(state) < RAT_CAP && state.queue.length) {
    const id = state.queue.shift();
    const p = state.__players.get(id);
    if (!p) continue;
    p.status = 'rat';
    p.r = RAT_R;
    placeAtBurrow(p);
    p.spawnT = SPAWN_PROTECT;
    p.hands = [];
    p.keys = {};
    p.work = false;
    p.placed = true;
  }
}

export function onJoin(state, player) {
  const id = player.id;
  const seat = player.role === 'streamer' ? 'streamer' : 'viewer';
  const existing = state.__players.get(id);
  if (existing) {
    // Idempotent upsert: claim-streamer fires onJoin a second time.
    existing.name = player.name || existing.name;
    existing.seat = seat;
    if (seat === 'streamer') makeChef(state, existing);
    else if (existing.status === 'chef') admitRat(state, existing);
    return;
  }
  const p = newPlayer(id, player.name || ('player-' + id), seat);
  p.lastInput = state.clock; // AFK grace starts at join
  state.__players.set(id, p);
  if (seat === 'streamer') makeChef(state, p);
  else admitRat(state, p);
}

export function onLeave(state, player) {
  const p = state.__players.get(player.id);
  if (!p) return;
  state.__players.delete(player.id);
  const qi = state.queue.indexOf(player.id);
  if (qi >= 0) state.queue.splice(qi, 1);
  state.pings = state.pings.filter((q) => q.id !== player.id);
  // Freeing a rat slot pulls the next queued player in (FIFO).
  fillRatSlot(state);
}

// ---------- chef actions ----------
function nearestActor(state, x, y, range, statuses) {
  let best = null, bd = range;
  for (const p of state.__players.values()) {
    if (!statuses.includes(p.status) || !p.placed) continue;
    const d = hypot(p.x - x, p.y - y);
    if (d <= bd) { bd = d; best = p; }
  }
  return best;
}

function togglePromote(state, target) {
  if (target.status === 'rat') {
    if (countSous(state) >= SOUS_CAP) return;
    target.status = 'sous';
    target.r = CHEF_R;
    target.hands = [];
    fillRatSlot(state); // the freed rat slot pulls from the queue
  } else if (target.status === 'sous') {
    if (countRats(state) < RAT_CAP) {
      target.status = 'rat';
      target.r = RAT_R;
      target.spawnT = Math.max(target.spawnT, 1);
    } else {
      target.status = 'queued';
      target.r = RAT_R;
      state.queue.push(target.id);
    }
  }
}

function serve(state, chef) {
  for (let i = chef.hands.length - 1; i >= 0; i--) {
    const it = chef.hands[i];
    if (it.state !== 'cooked') continue;
    chef.hands.splice(i, 1);
    const ticket = state.tickets.find((t) => t.needs[it.ing] > 0);
    if (!ticket) continue; // cooked goods with no open ticket are wasted
    ticket.needs[it.ing]--;
    if (Object.values(ticket.needs).every((c) => c <= 0)) {
      const tip = Math.max(0, Math.round(ticket.t));
      const pts = ticket.critic ? 300 + 3 * tip : 100 + tip;
      state.score += pts;
      state.svcServed++;
      state.marks.push({
        x: PASS.cx, y: PASS.cy - 40, kind: 'serve',
        uid: state.nextUid++, t: 1.6, txt: '+' + pts,
      });
      state.tickets.splice(state.tickets.indexOf(ticket), 1);
    }
  }
}

function chefAction(state, p) {
  let best = null, bd = STATION_RANGE + 1;
  const consider = (kind, ref, x, y) => {
    const d = hypot(p.x - x, p.y - y);
    if (d < bd) { bd = d; best = { kind, ref }; }
  };
  consider('out', null, CHOP_OUT.x, CHOP_OUT.y);
  consider('burner', 0, BURNERS[0].x, BURNERS[0].y);
  consider('burner', 1, BURNERS[1].x, BURNERS[1].y);
  consider('pass', null, PASS.cx, PASS.cy);
  if (!best) return;
  if (best.kind === 'out') {
    if (p.hands.length < HANDS_MAX && state.chopOutput.length) {
      const it = state.chopOutput.shift();
      p.hands.push({ uid: it.uid, ing: it.ing, state: 'chopped' });
    }
  } else if (best.kind === 'burner') {
    const b = state.burners[best.ref], it = b.item;
    if (!it) {
      const ci = p.hands.findIndex((h) => h.state === 'chopped');
      if (ci >= 0) {
        const h = p.hands.splice(ci, 1)[0];
        b.item = { uid: h.uid, ing: h.ing, phase: 'cook', t: 0 };
      }
    } else if (it.phase === 'done' && p.hands.length < HANDS_MAX) {
      b.item = null;
      p.hands.push({ uid: it.uid, ing: it.ing, state: 'cooked' });
    }
  } else if (best.kind === 'pass') {
    if (p.status === 'chef') serve(state, p);
  }
}

function pointerClick(state, p, x, y) {
  const chefLike = p.status === 'chef' || p.status === 'sous';
  if (chefLike) {
    if (p.status === 'chef' && insideRect(x, y, PROMOTE_ZONE)) {
      state.promoteMode = !state.promoteMode;
      return;
    }
    if (inHudZone(x, y)) return; // HUD zones never ping
    if (state.promoteMode && p.status === 'chef') {
      const t = nearestActor(state, x, y, PROMOTE_RANGE, ['rat', 'sous']);
      if (t) togglePromote(state, t);
      return; // promote mode swallows floor clicks
    }
    const cx = clamp(x, FLOOR.x0, FLOOR.x1), cy = clamp(y, FLOOR.y0, FLOOR.y1);
    state.cart.dest = { x: cx, y: cy };
    const ex = state.pings.find((q) => q.id === p.id);
    if (ex) { ex.x = cx; ex.y = cy; ex.until = state.clock + 4; }
    else state.pings.push({ id: p.id, x: cx, y: cy, until: state.clock + 4 });
    if (state.pings.length > 8) state.pings.splice(0, state.pings.length - 8);
  } else if (p.status === 'rat') {
    if (state.clock - p.squeakAt >= SQEAK_EVERY) {
      p.squeakAt = state.clock;
      p.squeakUntil = state.clock + SQEAK_TIME;
    }
  }
}

export function onInput(state, playerId, input) {
  const p = state.__players.get(playerId);
  if (!p || !input || typeof input !== 'object') return;
  p.lastInput = state.clock;
  if (input.kind === 'key') {
    if (input.key === 'space') {
      const was = !!p.keys.space;
      p.keys.space = !!input.down;
      if (input.down && !was) {
        if (p.status === 'rat') tryChop(state, p);
        else if (p.status === 'chef' || p.status === 'sous') chefAction(state, p);
      }
    } else {
      p.keys[input.key] = !!input.down;
    }
  } else if (input.kind === 'pointer') {
    if (input.down && !p.ptrDown) pointerClick(state, p, input.x, input.y);
    p.ptrDown = !!input.down;
  } else if (input.kind === 'action' && input.name === 'look' && input.fields) {
    const yaw = input.fields.yaw, pitch = input.fields.pitch;
    if (Number.isFinite(yaw) && Number.isFinite(pitch)) {
      p.yaw = clamp(yaw, -LOOK_YAW_MAX, LOOK_YAW_MAX);
      p.pitch = clamp(pitch, LOOK_PITCH_MIN, LOOK_PITCH_MAX);
      p.lookUntil = state.clock + LOOK_TTL;
    }
  }
}

export function onEffect(state, name, args) {
  if (name === 'menu') {
    const m = args && args[0];
    // The !menu vote only counts during intermission.
    if (MENUS[m] && state.phase === 'intermission') {
      state.menuVotes[m] = (state.menuVotes[m] || 0) + 1;
    }
  } else if (name === 'fire') {
    state.fireT = FIRE_TIME;
  } else if (name === 'alarm') {
    // Fake inspector alarm; ignored if any alarm or visit happened recently.
    if (state.clock - state.lastInspEvent < ALARM_COOLDOWN) return;
    if (state.inspector || state.inspWarn) return;
    state.inspWarn = { t: INSP_WARN, real: false };
    state.lastInspEvent = state.clock;
  }
}

// ---------- rat chores ----------
function tryChop(state, p) {
  if (p.status !== 'rat') return;
  if (!insideRect(p.x, p.y, CHOP, 6)) return;
  // The mat only seats CHOP_MAT_RATS working rats (join order breaks ties).
  const onMat = [];
  for (const q of state.__players.values()) {
    if (q.status === 'rat' && q.placed && insideRect(q.x, q.y, CHOP, 6)) onMat.push(q);
  }
  if (onMat.indexOf(p) >= CHOP_MAT_RATS) return;
  if (state.clock - p.lastChop < CHOP_COOLDOWN) return;
  const front = state.chopQueue[0];
  if (!front) return;
  p.lastChop = state.clock;
  front.units = Math.min(CHOP_UNITS, front.units + 1);
  p.chopN++;
}

// One rat leaves active play and a queued player takes the slot. The
// replacement is drawn BEFORE p joins the queue, so p can never re-enter
// on its own rotation. random=true for stomps, FIFO otherwise.
function swapOut(state, p, { random = false } = {}) {
  const nid = state.queue.length
    ? state.queue.splice(random ? Math.floor(Math.random() * state.queue.length) : 0, 1)[0]
    : null;
  p.status = 'queued';
  p.r = RAT_R;
  p.work = false;
  p.cleanT = 0;
  state.queue.push(p.id);
  const np = nid === null ? null : state.__players.get(nid);
  if (np && np !== p && np.status === 'queued') {
    np.status = 'rat';
    placeAtBurrow(np);
    np.spawnT = SPAWN_PROTECT;
    np.hands = [];
    np.keys = {};
    np.placed = true;
  }
}

function squash(state, p, stomper) {
  stomper.stomps++;
  state.marks.push({ x: p.x, y: p.y, kind: 'splat', uid: state.nextUid++, t: SPLAT_TIME });
  if (state.queue.length) {
    swapOut(state, p, { random: true });
  } else {
    p.status = 'dead';
    p.deadT = SPLAT_TIME;
    p.hands = [];
    p.keys = {};
    p.work = false;
  }
}

// ---------- orders ----------
// Ingredients already in the pipeline don't count as still needed, so the
// cart never reloads duplicates: cargo, chop queue/output, burners, hands.
function pipelineCounts(state) {
  const counts = {};
  const add = (ing) => { if (ing) counts[ing] = (counts[ing] || 0) + 1; };
  for (const c of state.cart.cargo) add(c.ing);
  for (const q of state.chopQueue) add(q.ing);
  for (const o of state.chopOutput) add(o.ing);
  for (const b of state.burners) if (b.item) add(b.item.ing);
  for (const p of state.__players.values()) {
    if (p.status === 'chef' || p.status === 'sous') for (const h of p.hands) add(h.ing);
  }
  return counts;
}

function neededIngredients(state) {
  const inFlight = pipelineCounts(state);
  const need = [];
  for (const t of state.tickets) {
    for (const [ing, c] of Object.entries(t.needs)) {
      const covered = Math.min(c, inFlight[ing] || 0);
      inFlight[ing] = (inFlight[ing] || 0) - covered;
      for (let i = 0; i < c - covered; i++) need.push(ing);
    }
  }
  return need;
}

function spawnTicket(state) {
  const menu = MENUS[state.menu];
  const r = menu.recipes[Math.floor(Math.random() * menu.recipes.length)];
  const needs = {};
  for (const ing of r.ings) needs[ing] = (needs[ing] || 0) + 1;
  state.tickets.push({
    recipe: r.name, needs, t: TICKET_TTL,
    critic: state.serviceT >= state.serviceLen - CRITIC_LAST,
  });
}

function ageTickets(state, dt) {
  for (let i = state.tickets.length - 1; i >= 0; i--) {
    const t = state.tickets[i];
    t.t -= dt;
    if (t.t <= 0) {
      state.tickets.splice(i, 1);
      state.svcExpired++;
      state.reputation = Math.max(0, state.reputation - 10);
      state.marks.push({
        x: W - 160, y: 120, kind: 'expire', uid: state.nextUid++, t: 1.6, txt: 'EXPIRED -10',
      });
    }
  }
}

// ---------- service / intermission ----------
function tallyMenu(state) {
  let best = null, bestN = 0, tie = false;
  for (const k of MENU_ORDER) {
    const n = state.menuVotes[k] || 0;
    if (n > bestN) { best = k; bestN = n; tie = false; }
    else if (n === bestN && n > 0) tie = true;
  }
  if (best && !tie) return best;
  return MENU_ORDER[(MENU_ORDER.indexOf(state.menu) + 1) % MENU_ORDER.length];
}

function computeMvp(state) {
  const pick = (fn) => {
    let best = null;
    for (const p of state.__players.values()) {
      const v = fn(p);
      if (v > 0 && (!best || v > fn(best))) best = p;
    }
    return best;
  };
  const mvp = {};
  const pusher = pick((p) => p.pushT);
  if (pusher) mvp.pusher = { name: pusher.name, value: Math.round(pusher.pushT * 10) / 10 };
  const chopper = pick((p) => p.chopN);
  if (chopper) mvp.chopper = { name: chopper.name, value: chopper.chopN };
  const survivor = pick((p) => p.cleanT);
  if (survivor) mvp.survivor = { name: survivor.name, value: Math.round(survivor.cleanT) };
  const stomper = pick((p) => p.stomps);
  if (stomper) mvp.stomper = { name: stomper.name, value: stomper.stomps };
  return mvp;
}

function endService(state) {
  const served = state.svcServed, expired = state.svcExpired;
  const stars = clamp(
    1, 5,
    Math.round(state.reputation / 20) + Math.min(2, served) - Math.min(2, expired),
  );
  state.lastResult = { stars, served, expired, menu: state.menu, mvp: computeMvp(state) };
  state.phase = 'intermission';
  state.interT = INTER_LEN;
  state.menuVotes = {};
  state.tickets = [];
  state.inspector = null;
  state.inspWarn = null;
  state.inspQueue = [];
  // Service streaks: rats that played two consecutive services rotate out.
  const rotators = [];
  for (const p of state.__players.values()) {
    if (p.status === 'rat' || p.status === 'dead') p.streak++;
    else p.streak = 0;
    if (p.status === 'rat' && p.streak >= 2) rotators.push(p);
  }
  const available = state.queue.length;
  let rotated = 0;
  for (const p of rotators) {
    if (rotated >= available) break;
    p.streak = 0;
    swapOut(state, p);
    rotated++;
  }
}

// ---------- inspector ----------
function scheduleInspector(state) {
  if (state.phase !== 'service' || state.inspector || state.inspWarn) return;
  if (state.inspQueue.length && state.serviceT >= state.inspQueue[0]) {
    state.inspQueue.shift();
    state.inspWarn = { t: INSP_WARN, real: true };
    state.lastInspEvent = state.clock;
  }
}

function inspectorWarnTick(state, dt) {
  if (!state.inspWarn) return;
  state.inspWarn.t -= dt;
  if (state.inspWarn.t > 0) return;
  if (state.inspWarn.real && state.phase === 'service') spawnInspector(state);
  state.inspWarn = null;
}

function spawnInspector(state) {
  state.inspector = {
    x: INSP_PATH[0].x, y: INSP_PATH[0].y, wp: 1, t: INSP_TIME,
    yaw: 0, seen: new Set(),
  };
}

function inspectorTick(state, dt) {
  const insp = state.inspector;
  if (!insp) return;
  insp.t -= dt;
  if (insp.t <= 0) { state.inspector = null; return; }
  const wp = INSP_PATH[insp.wp % INSP_PATH.length];
  const dx = wp.x - insp.x, dy = wp.y - insp.y, d = hypot(dx, dy);
  if (d < 8) insp.wp++;
  else {
    insp.x = clamp(insp.x + (dx / d) * INSP_SPEED * dt, FLOOR.x0, FLOOR.x1);
    insp.y = clamp(insp.y + (dy / d) * INSP_SPEED * dt, FLOOR.y0, FLOOR.y1);
    insp.yaw = Math.atan2(dx, -dy);
  }
  for (const p of state.__players.values()) {
    if (p.status !== 'rat' || insp.seen.has(p.id) || !p.placed) continue;
    if (inHideOrBurrow(p)) continue;
    if (hypot(p.x - insp.x, p.y - insp.y) <= INSP_VISION) {
      insp.seen.add(p.id);
      state.reputation = Math.max(0, state.reputation - 5);
    }
  }
}

// ---------- cart ----------
function cartRect(cart) {
  return { x: cart.x - cart.w / 2, y: cart.y - cart.h / 2, w: cart.w, h: cart.h };
}

function cartTick(state, dt) {
  const cart = state.cart;
  const cr = cartRect(cart);
  const pushers = [];
  for (const p of state.__players.values()) {
    p.pushing = false;
    if (p.status !== 'rat' || !p.work || !p.placed) continue;
    if (distToRect(p.x, p.y, cr) <= CART_PUSH_R) {
      pushers.push(p);
      p.pushing = true;
    }
  }
  const minPush = cart.cargo.length ? CART_MIN_LOADED : CART_MIN_EMPTY;
  let moved = false;
  if (cart.dest && pushers.length >= minPush) {
    const dx = cart.dest.x - cart.x, dy = cart.dest.y - cart.y;
    const d = hypot(dx, dy);
    if (d <= 7) {
      cart.x = cart.dest.x; cart.y = cart.dest.y; cart.dest = null;
    } else {
      const v = Math.min(220, 40 * Math.pow(pushers.length, 0.7));
      cart.x = clamp(cart.x + (dx / d) * v * dt, FLOOR.x0 + cart.w / 2, FLOOR.x1 - cart.w / 2);
      cart.y = clamp(cart.y + (dy / d) * v * dt, FLOOR.y0 + cart.h / 2, FLOOR.y1 - cart.h / 2);
      cart.angle = Math.atan2(dy, dx);
      moved = true;
    }
  }
  if (moved) for (const p of pushers) p.pushT += dt;
  // Auto-load needed ingredients while parked at the pantry (0.5s per item).
  // neededIngredients already excludes everything in flight, so `pending`
  // is exactly the list of units still missing — consume it in order.
  if (insideRect(cart.x, cart.y, PANTRY, 20) && cart.cargo.length < CART_CAP) {
    const pending = neededIngredients(state);
    if (pending.length) {
      cart.loadT += dt;
      while (cart.loadT >= LOAD_TICK && cart.cargo.length < CART_CAP && pending.length) {
        cart.loadT -= LOAD_TICK;
        cart.cargo.push({ uid: state.nextUid++, ing: pending.shift() });
      }
    }
  }
  // Unload into the chop queue while parked on the mat.
  if (insideRect(cart.x, cart.y, CHOP, 20) && cart.cargo.length && state.chopQueue.length < CHOP_QUEUE_MAX) {
    cart.unloadT += dt;
    while (cart.unloadT >= LOAD_TICK && cart.cargo.length && state.chopQueue.length < CHOP_QUEUE_MAX) {
      cart.unloadT -= LOAD_TICK;
      const it = cart.cargo.shift();
      state.chopQueue.push({ uid: it.uid, ing: it.ing, units: 0 });
    }
  }
}

// ---------- tick ----------
function actorTick(state, p, dt) {
  if (p.status === 'dead') {
    p.deadT -= dt;
    if (p.deadT <= 0) {
      p.status = 'rat';
      p.r = RAT_R;
      placeAtBurrow(p);
      p.spawnT = SPAWN_PROTECT;
      p.hands = [];
      p.placed = true;
    }
    return;
  }
  if (!isActor(p)) return;
  if (p.status === 'rat') {
    p.activeT += dt;
    p.cleanT += dt;
  }
  let anyKey = false;
  for (const k in p.keys) if (p.keys[k]) { anyKey = true; break; }
  if (anyKey) p.lastInput = state.clock;
  const sp = p.status === 'rat' ? RAT_SPEED : CHEF_SPEED;
  // Input space: fx = forward (up/w), sx = right (right/d). With a fresh
  // look the vector is rotated by the camera yaw (yaw=0 faces world -y,
  // the same direction the 2D "up" key moves); without look it stays
  // absolute so Mode A players are unaffected.
  let fx = 0, sx = 0;
  const k = p.keys;
  if (k.up || k.w) fx++;
  if (k.down || k.s) fx--;
  if (k.right || k.d) sx++;
  if (k.left || k.a) sx--;
  const lookFresh = state.clock < p.lookUntil;
  let dx = 0, dy = 0;
  if (fx || sx) {
    if (lookFresh) {
      const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
      dx = sy * fx + cy * sx;
      dy = -cy * fx + sy * sx;
    } else {
      dx = sx;
      dy = -fx;
    }
    const l = hypot(dx, dy);
    dx /= l; dy /= l;
  }
  const ox = p.x, oy = p.y;
  p.moved = false;
  if (dx || dy) {
    p.x = clamp(p.x + dx * sp * dt, FLOOR.x0 + p.r, FLOOR.x1 - p.r);
    p.y = clamp(p.y + dy * sp * dt, FLOOR.y0 + p.r, FLOOR.y1 - p.r);
    p.moved = p.x !== ox || p.y !== oy;
    // Facing: a fresh look already set yaw (you face where you look, even
    // while strafing); otherwise face the direction of travel.
    if (p.moved && !lookFresh) p.yaw = Math.atan2(dx, -dy);
  }
  p.work = p.status === 'rat' && !!k.space;
  if (p.spawnT > 0) p.spawnT = Math.max(0, p.spawnT - dt);
  // AFK rats rotate to the queue end when someone is waiting.
  if (p.status === 'rat' && state.clock - p.lastInput > AFK_TIME && state.queue.length) {
    swapOut(state, p);
  }
}

function stationTick(state, dt) {
  // A fully chopped front item moves to the output when there is room.
  const front = state.chopQueue[0];
  if (front && front.units >= CHOP_UNITS && state.chopOutput.length < CHOP_OUT_MAX) {
    state.chopQueue.shift();
    state.chopOutput.push({ uid: front.uid, ing: front.ing });
  }
  // Burners: cook 4s, then burn if left 10s (fire burst doubles cook speed).
  for (let i = 0; i < state.burners.length; i++) {
    const b = state.burners[i], it = b.item;
    if (!it) continue;
    if (it.phase === 'cook') {
      it.t += dt * (state.fireT > 0 ? FIRE_RATE : 1);
      if (it.t >= COOK_TIME) { it.phase = 'done'; it.t = 0; }
    } else {
      it.t += dt;
      if (it.t >= BURN_TIME) {
        b.item = null;
        const bn = BURNERS[i];
        state.marks.push({ x: bn.x, y: bn.y, kind: 'burn', uid: state.nextUid++, t: 2 });
      }
    }
  }
}

function stompCheck(state) {
  const rats = [];
  for (const p of state.__players.values()) {
    if (p.status === 'rat' && p.placed && p.spawnT <= 0) rats.push(p);
  }
  if (!rats.length) return;
  for (const c of state.__players.values()) {
    if ((c.status !== 'chef' && c.status !== 'sous') || !c.moved) continue;
    for (const r of rats) {
      if (r.status !== 'rat') continue; // may have been squashed already
      if (hypot(c.x - r.x, c.y - r.y) < STOMP_DIST) squash(state, r, c);
    }
  }
}

export function tick(state, dt) {
  if (!Number.isFinite(dt) || dt <= 0) return;
  dt = Math.min(dt, 0.25);
  state.clock += dt;
  state.fireT = Math.max(0, state.fireT - dt);
  if (state.phase === 'service') {
    state.serviceT += dt;
    state.nextTicketIn -= dt;
    if (state.nextTicketIn <= 0) {
      state.nextTicketIn = TICKET_EVERY;
      if (state.tickets.length < TICKET_MAX) spawnTicket(state);
    }
    ageTickets(state, dt);
    scheduleInspector(state);
    if (state.serviceT >= state.serviceLen) endService(state);
  } else {
    state.interT -= dt;
    if (state.interT <= 0) startService(state, tallyMenu(state));
  }
  inspectorWarnTick(state, dt);
  inspectorTick(state, dt);
  for (const p of state.__players.values()) actorTick(state, p, dt);
  cartTick(state, dt);
  stationTick(state, dt);
  stompCheck(state);
  for (let i = state.marks.length - 1; i >= 0; i--) {
    state.marks[i].t -= dt;
    if (state.marks[i].t <= 0) state.marks.splice(i, 1);
  }
  if (state.marks.length > 24) state.marks.splice(0, state.marks.length - 24);
  if (state.pings.length) state.pings = state.pings.filter((q) => q.until > state.clock);
  if (state.chopQueue.length > CHOP_QUEUE_MAX * 2) state.chopQueue.length = CHOP_QUEUE_MAX * 2;
}

// ---------- view (pure projection of state) ----------
function zonePrim(layers, r, color, label) {
  layers.push({ t: 'rect', x: r.x, y: r.y, w: r.w, h: r.h, color });
  layers.push({
    t: 'text', x: r.x + r.w / 2, y: r.y + r.h / 2,
    text: label, size: 13, color: '#e8dcc8',
  });
}

export function view(state) {
  const layers = [], hud = [];
  const clock = state.clock || 0;
  // floor + stations
  layers.push({ t: 'rect', x: 0, y: 0, w: W, h: H, color: '#3b2f26' });
  layers.push({ t: 'rect', x: 10, y: 10, w: W - 20, h: H - 20, color: '#4a3a2d' });
  zonePrim(layers, PANTRY, '#7d5f3f', 'PANTRY');
  zonePrim(layers, BURROW, '#33261d', 'BURROW');
  zonePrim(layers, CHOP, '#a97e3f', 'CHOP MAT');
  zonePrim(layers, STOVE, '#4c4c58', 'STOVE');
  zonePrim(layers, PASS, '#c8b088', 'PASS');
  zonePrim(layers, DOOR, '#3a3f4a', 'INSPECTOR');
  // burners base
  for (let i = 0; i < BURNERS.length; i++) {
    const b = BURNERS[i];
    layers.push({ t: 'circle', x: b.x, y: b.y, r: 26, color: '#26262e' });
    const it = state.burners[i].item;
    if (it) {
      const ing = INGREDIENTS[it.ing];
      layers.push({
        t: 'circle', id: 'burner-' + i, x: b.x, y: b.y, r: 15,
        color: it.phase === 'done' ? '#ffd166' : ing ? ing.color : '#999',
      });
      if (it.phase === 'done') {
        layers.push({ t: 'circle', x: b.x, y: b.y, r: 19, color: '#ffd166', fill: false, w: 2 });
      }
    }
  }
  // chop output (waiting chopped goods, max 4)
  state.chopOutput.slice(0, CHOP_OUT_MAX).forEach((it, i) => {
    const ing = INGREDIENTS[it.ing];
    layers.push({
      t: 'circle', id: 'chopout-' + it.uid, x: CHOP_OUT.x, y: CHOP_OUT.y - i * 20,
      r: 8, color: ing ? ing.color : '#ccc',
    });
  });
  const front = state.chopQueue[0];
  if (front) {
    layers.push({
      t: 'text', x: CHOP.cx, y: CHOP.y + CHOP.h + 16, size: 12, color: '#e8dcc8',
      text: `chop ${Math.min(CHOP_UNITS, front.units)}/${CHOP_UNITS} · queue ${state.chopQueue.length}`,
    });
  }
  // cart
  const cart = state.cart;
  layers.push({
    t: 'rect', id: 'cart', x: cart.x - cart.w / 2, y: cart.y - cart.h / 2,
    w: cart.w, h: cart.h, color: '#b3392f', rot: cart.angle || 0,
  });
  cart.cargo.slice(0, CART_CAP).forEach((it, i) => {
    const ing = INGREDIENTS[it.ing];
    layers.push({
      t: 'circle', id: 'cargo-' + it.uid, x: cart.x - 18 + i * 18, y: cart.y,
      r: 6, color: ing ? ing.color : '#ccc',
    });
  });
  // marks (splats, burns, serves, expiries)
  for (const m of state.marks) {
    if (m.kind === 'splat') {
      layers.push({ t: 'circle', id: 'mark-' + m.uid, x: m.x, y: m.y, r: 11, color: '#6e1f1f' });
      layers.push({ t: 'circle', x: m.x - 8, y: m.y - 5, r: 4, color: '#6e1f1f' });
      layers.push({ t: 'circle', x: m.x + 8, y: m.y + 4, r: 4, color: '#6e1f1f' });
    } else if (m.kind === 'serve' || m.kind === 'expire') {
      layers.push({
        t: 'text', id: 'mark-' + m.uid, x: m.x, y: m.y, size: 15,
        color: m.kind === 'serve' ? '#7CFC98' : '#ff5966', text: m.txt || '',
      });
    } else {
      layers.push({ t: 'circle', id: 'mark-' + m.uid, x: m.x, y: m.y, r: 8, color: '#555' });
    }
  }
  // actors
  const names = [];
  for (const p of state.__players.values()) {
    if (!p.placed && p.status !== 'queued') continue;
    if (p.status === 'queued' || p.status === 'dead') continue;
    const blink = p.spawnT > 0 && Math.floor(clock * 9) % 2 === 1;
    if (p.status === 'rat') {
      if (!blink) {
        layers.push({
          t: 'circle', id: 'rat-' + p.id, x: p.x, y: p.y, r: RAT_R,
          color: p.spawnT > 0 ? '#e8eef4' : '#8d99ae',
        });
      }
      if (clock < p.squeakUntil) {
        layers.push({ t: 'text', id: 'sq-' + p.id, x: p.x, y: p.y - 15, text: '♪', size: 14, color: '#ffe66d' });
      }
    } else {
      const isChef = p.status === 'chef';
      layers.push({
        t: 'circle', id: (isChef ? 'chef-' : 'sous-') + p.id, x: p.x, y: p.y, r: CHEF_R,
        color: isChef ? '#f8f9fa' : '#f4a259',
      });
      if (isChef) {
        layers.push({ t: 'rect', x: p.x - 10, y: p.y - CHEF_R - 8, w: 20, h: 8, color: '#f8f9fa' });
      }
      // carried ingredients beside the chef: colored dot, gold ring when cooked
      p.hands.slice(0, HANDS_MAX).forEach((h, i) => {
        const hx = p.x + CHEF_R + 12, hy = p.y - 9 + i * 18;
        const ing = INGREDIENTS[h.ing];
        layers.push({
          t: 'circle', id: 'hand-' + h.uid, x: hx, y: hy, r: 7,
          color: ing ? ing.color : '#ccc',
        });
        if (h.state === 'cooked') {
          layers.push({ t: 'circle', x: hx, y: hy, r: 10, color: '#ffd166', fill: false, w: 2 });
        }
      });
    }
    names.push({
      t: 'text', x: p.x, y: p.y - (p.status === 'rat' ? 16 : CHEF_R + 14),
      text: p.name + (p.status === 'sous' ? ' ★' : ''), size: 10, color: '#efe6d6',
    });
  }
  for (const n of names) layers.push(n);
  // hide zones dim actors that are under the counters (drawn after actors)
  for (const h of HIDES) {
    layers.push({ t: 'rect', x: h.x, y: h.y, w: h.w, h: h.h, color: '#140f0acc' });
  }
  // inspector + vision
  const insp = state.inspector;
  if (insp) {
    layers.push({ t: 'circle', x: insp.x, y: insp.y, r: INSP_VISION, color: '#e63946', fill: false, w: 1 });
    layers.push({ t: 'circle', id: 'inspector', x: insp.x, y: insp.y, r: 18, color: '#e63946' });
    layers.push({ t: 'text', x: insp.x, y: insp.y - 26, text: 'INSPECTOR', size: 12, color: '#ff5966' });
  }
  // chef pings
  for (const q of state.pings) {
    if (clock >= q.until) continue;
    layers.push({ t: 'circle', id: 'ping-' + q.id, x: q.x, y: q.y, r: 13, color: '#ffd166', fill: false, w: 3 });
    layers.push({ t: 'text', id: 'pingt-' + q.id, x: q.x, y: q.y - 20, text: '!', size: 16, color: '#ffd166' });
  }

  // ---------- HUD ----------
  hud.push({ t: 'rect', x: PROMOTE_ZONE.x, y: PROMOTE_ZONE.y, w: PROMOTE_ZONE.w, h: PROMOTE_ZONE.h, color: state.promoteMode ? '#ffd166' : '#4a5560', id: 'hud-promote' });
  hud.push({ t: 'text', x: PROMOTE_ZONE.x + PROMOTE_ZONE.w / 2, y: PROMOTE_ZONE.y + PROMOTE_ZONE.h / 2, text: state.promoteMode ? 'PROMOTE ✕' : 'PROMOTE', size: 15, color: '#111', id: 'hud-promote-label' });
  hud.push({ t: 'text', x: W / 2, y: 26, size: 17, color: '#f5ead2', text: `${MENUS[state.menu].label} · ${state.phase === 'service' ? fmtTime(state.serviceLen - state.serviceT) : 'break'} · Score ${state.score} · Rep ${Math.round(state.reputation)}` });
  const qnames = state.queue.slice(0, 4).map((id) => {
    const q = state.__players.get(id);
    return q ? q.name : '?';
  }).join(', ');
  hud.push({ t: 'text', x: W - 16, y: 100, align: 'right', size: 14, color: '#cbbfa8', text: `Queue ${state.queue.length}${qnames ? ' — ' + qnames : ''}` });
  // tickets stack top-left under the PROMOTE button, clear of the door
  state.tickets.forEach((t, i) => {
    const y = 78 + i * 56;
    hud.push({ t: 'rect', x: 16, y: y - 18, w: 252, h: 50, color: '#2c2620' });
    hud.push({
      t: 'text', x: 32, y: y - 4, align: 'left', size: 14,
      color: t.critic ? '#ffd166' : '#f5ead2',
      text: `${t.critic ? '★ CRITIC: ' : ''}${t.recipe} · ${Math.max(0, Math.ceil(t.t))}s`,
    });
    let dx = 32;
    for (const [ing, c] of Object.entries(t.needs)) {
      for (let k = 0; k < c; k++) {
        hud.push({ t: 'circle', x: dx, y: y + 12, r: 5, color: INGREDIENTS[ing] ? INGREDIENTS[ing].color : '#ccc' });
        dx += 13;
      }
    }
  });
  // inspector / alarm warnings
  if (state.inspWarn) {
    hud.push({
      t: 'text', x: W / 2, y: 110, size: 26,
      color: state.inspWarn.real ? '#ff5966' : '#ffd166',
      text: state.inspWarn.real ? '⚠ HEALTH INSPECTOR INCOMING' : '🚨 FALSE ALARM?',
    });
  }
  // fire burst indicator
  if (state.fireT > 0) {
    hud.push({ t: 'text', x: W / 2, y: 140, size: 15, color: '#ff9f43', text: `🔥 burners x2 (${state.fireT.toFixed(0)}s)` });
  }
  // stomp counter (the humorous splat-ometer)
  const stompers = [...state.__players.values()]
    .filter((p) => p.stomps > 0)
    .sort((a, b) => b.stomps - a.stomps)
    .slice(0, 3);
  if (stompers.length) {
    hud.push({
      t: 'text', x: 16, y: H - 20, align: 'left', size: 13, color: '#e8dcc8',
      text: 'SPLAT-ometer: ' + stompers.map((p) => `${p.name} ×${p.stomps}`).join(' · '),
    });
  }
  // intermission panel
  if (state.phase === 'intermission') {
    hud.push({ t: 'rect', x: W / 2 - 260, y: 150, w: 520, h: 380, color: '#241f1acc' });
    hud.push({ t: 'text', x: W / 2, y: 185, size: 30, color: '#ffd166', text: 'INTERMISSION' });
    hud.push({ t: 'text', x: W / 2, y: 220, size: 18, color: '#f5ead2', text: `Next service in ${Math.max(0, Math.ceil(state.interT))}s · menu vote open` });
    if (state.lastResult) {
      const r = state.lastResult;
      hud.push({ t: 'text', x: W / 2, y: 255, size: 26, color: '#ffd166', text: '★'.repeat(r.stars) + '☆'.repeat(5 - r.stars) });
      hud.push({ t: 'text', x: W / 2, y: 285, size: 15, color: '#cbbfa8', text: `${r.served} served · ${r.expired} expired · ${MENUS[r.menu].label}` });
      const m = r.mvp || {};
      const lines = [
        m.pusher && `Top pusher: ${m.pusher.name} (${m.pusher.value}s)`,
        m.chopper && `Top chopper: ${m.chopper.name} (${m.chopper.value} units)`,
        m.survivor && `Survivor: ${m.survivor.name} (${m.survivor.value}s clean)`,
        m.stomper && `Top splatter: ${m.stomper.name} (${m.stomper.value} stomps)`,
      ].filter(Boolean);
      lines.forEach((line, i) => hud.push({ t: 'text', x: W / 2, y: 315 + i * 20, size: 14, color: '#e8dcc8', text: line }));
    }
    const votes = MENU_ORDER.map((k) => `${MENUS[k].label} ${state.menuVotes[k] || 0}`).join(' · ');
    hud.push({ t: 'text', x: W / 2, y: 420, size: 15, color: '#cbbfa8', text: `!menu vote — ${votes}` });
    hud.push({ t: 'text', x: W / 2, y: 450, size: 13, color: '#8b7f6d', text: 'ties or no votes rotate to the next menu' });
  }
  if (!state.__players.size) {
    hud.push({ t: 'text', x: W / 2, y: H / 2, size: 30, color: '#666', text: 'Waiting for players…' });
  }
  hud.push({ t: 'text', x: W - 16, y: H - 20, align: 'right', size: 11, color: '#8b7f6d', text: 'arrows/WASD move · SPACE work · click = squeak/ping' });
  return { bg: '#3b2f26', layers, hud };
}

// ---------- snapshot (shared world state for 3D clients) ----------
// One compact, JSON-safe projection of the whole world, identical for every
// seat: world actors with id/role/x/y/yaw/pitch, the cart, burners, chop
// queue, tickets, inspector, pings, marks and the player roster (so each
// client can find its own seat id and status). Each 3D client derives its
// own camera; no per-seat frames are needed. Mode A keeps using view().
export function snapshot(state) {
  const clock = state.clock || 0;
  const players = [];
  const actors = [];
  let splatTotal = 0;
  for (const p of state.__players.values()) {
    players.push({ id: p.id, name: p.name, seat: p.seat, s: p.status, stomps: p.stomps || 0 });
    splatTotal += p.stomps || 0;
    if ((p.status !== 'chef' && p.status !== 'sous' && p.status !== 'rat') || !p.placed) continue;
    const a = {
      id: p.id, role: p.status,
      x: p.x, y: p.y, yaw: p.yaw, pitch: p.pitch,
      work: !!p.work, pushing: !!p.pushing,
      spawn: Math.max(0, p.spawnT), squeak: clock < p.squeakUntil,
      hide: p.status === 'rat' && inHideOrBurrow(p),
    };
    if ((p.status === 'chef' || p.status === 'sous') && p.hands.length) {
      a.hands = p.hands.slice(0, HANDS_MAX).map((h) => ({ ing: h.ing, state: h.state }));
    }
    actors.push(a);
  }
  const cart = state.cart;
  const insp = state.inspector;
  const warn = state.inspWarn;
  return {
    v: 1, w: W, h: H, clock,
    phase: state.phase,
    serviceT: state.serviceT, serviceLen: state.serviceLen, interT: state.interT,
    menu: state.menu, score: state.score, reputation: state.reputation,
    splat: splatTotal,
    promoteMode: !!state.promoteMode, fireT: state.fireT,
    players, queue: [...state.queue],
    actors,
    cart: {
      x: cart.x, y: cart.y, w: cart.w, h: cart.h, a: cart.angle || 0,
      cargo: cart.cargo.slice(0, CART_CAP).map((c) => ({ ing: c.ing })),
      dest: cart.dest ? { x: cart.dest.x, y: cart.dest.y } : null,
    },
    burners: state.burners.map((b) => ({
      item: b.item ? { ing: b.item.ing, phase: b.item.phase, t: b.item.t } : null,
    })),
    chop: {
      front: state.chopQueue[0]
        ? { ing: state.chopQueue[0].ing, units: state.chopQueue[0].units }
        : null,
      queue: state.chopQueue.length,
      out: state.chopOutput.slice(0, CHOP_OUT_MAX).map((o) => ({ ing: o.ing })),
    },
    tickets: state.tickets.map((t) => ({
      recipe: t.recipe, needs: { ...t.needs }, t: t.t, critic: !!t.critic,
    })),
    inspector: insp ? { x: insp.x, y: insp.y, yaw: insp.yaw || 0, t: insp.t } : null,
    warn: warn ? { t: warn.t, real: !!warn.real } : null,
    pings: state.pings
      .filter((q) => q.until > clock)
      .map((q) => ({ id: q.id, x: q.x, y: q.y, left: q.until - clock })),
    marks: state.marks.map((m) => ({ kind: m.kind, x: m.x, y: m.y, t: m.t, txt: m.txt })),
    last: state.lastResult,
    votes: { ...state.menuVotes },
  };
}
