import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as game from '../games/squeak-kitchen/game.js';
import { IsolatedGameHost } from '../src/isolated-gamehost.js';

const DT = 1 / 30;
const advance = (s, sec) => { for (let i = 0; i < Math.round(sec / DT); i++) game.tick(s, DT); };
const join = (s, id, name, role = 'viewer') => game.onJoin(s, { id, name, role });
const key = (s, id, k, down = true) => game.onInput(s, id, { kind: 'key', key: k, down });
const tap = (s, id, k) => { key(s, id, k, true); key(s, id, k, false); };
const ptr = (s, id, x, y, down = true) => game.onInput(s, id, { kind: 'pointer', x, y, down });
const click = (s, id, x, y) => { ptr(s, id, x, y, true); ptr(s, id, x, y, false); };
const P = (s, id) => s.__players.get(id);
const rats = (s) => [...s.__players.values()].filter((p) => p.status === 'rat');
const queued = (s) => [...s.__players.values()].filter((p) => p.status === 'queued');
const effect = (s, name, args = []) => game.onEffect(s, name, args, null);
const promoteBtn = (s) => {
  const v = game.view(s);
  const b = v.hud.find((h) => h.id === 'hud-promote');
  assert.ok(b, 'PROMOTE hud zone exists');
  return b;
};

test('streamer is head chef (idempotent), viewers fill 24 rat slots then queue', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  assert.equal(P(s, 1).status, 'chef');
  join(s, 1, 'Boss', 'streamer'); // claim-streamer fires onJoin twice
  assert.equal(P(s, 1).status, 'chef');
  for (let i = 2; i <= 30; i++) join(s, i, 'Fan' + i); // 29 viewers
  assert.equal(rats(s).length, 24);
  assert.equal(queued(s).length, 5);
  assert.equal(s.queue.length, 5);
  const q = game.view(s).hud.find((h) => /^Queue 5/.test(h.text || ''));
  assert.ok(q, 'HUD shows queue length');
  assert.match(q.text, /Fan2\d/, 'HUD shows first queued names');
});

test('cart: needs pushers, scales with n, loaded cart needs 2, follows ping', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 5; i++) join(s, i, 'R' + i);
  const cart = s.cart;
  cart.x = 500; cart.y = 360; cart.dest = null;
  // 0 pushers: no movement even with a destination
  cart.dest = { x: 900, y: 360 };
  advance(s, 0.5);
  assert.equal(cart.x, 500, 'no pushers, no move');
  // 1 pusher moves it
  const r1 = P(s, 2);
  r1.x = cart.x; r1.y = cart.y; r1.spawnT = 0;
  key(s, 2, 'space', true);
  advance(s, 1);
  assert.ok(cart.x > 530, 'one pusher moves the cart');
  // speed scales with pusher count
  const measure = (n) => {
    const s2 = game.createState();
    join(s2, 1, 'Boss', 'streamer');
    for (let i = 2; i < 2 + n; i++) join(s2, i, 'R' + i);
    const c = s2.cart;
    c.x = 400; c.y = 360; c.dest = { x: 900, y: 360 };
    for (const p of rats(s2)) { p.x = c.x; p.y = c.y; p.spawnT = 0; key(s2, p.id, 'space', true); }
    advance(s2, 1);
    return c.x - 400;
  };
  const d1 = measure(1), d4 = measure(4);
  assert.ok(d4 > d1 * 1.5, `4 pushers (${d4.toFixed(0)}px) faster than 1 (${d1.toFixed(0)}px)`);
  // loaded cart refuses a single pusher
  const s3 = game.createState();
  join(s3, 1, 'Boss', 'streamer');
  join(s3, 2, 'R1'); join(s3, 3, 'R2');
  const c3 = s3.cart;
  c3.x = 400; c3.y = 360; c3.dest = { x: 900, y: 360 };
  c3.cargo.push({ uid: 77, ing: 'tomato' });
  const a = P(s3, 2); a.x = c3.x; a.y = c3.y; a.spawnT = 0;
  key(s3, 2, 'space', true);
  advance(s3, 0.5);
  assert.equal(c3.x, 400, 'loaded cart needs 2 pushers');
  const b = P(s3, 3); b.x = c3.x; b.y = c3.y; b.spawnT = 0;
  key(s3, 3, 'space', true);
  advance(s3, 0.5);
  assert.ok(c3.x > 410, 'loaded cart moves with 2 pushers');
  // ping sets destination and shows a marker
  click(s, 1, 700, 300);
  assert.deepEqual(s.cart.dest, { x: 700, y: 300 });
  const pv = game.view(s);
  assert.ok(pv.layers.some((l) => l.id === 'ping-1'), 'ping marker drawn');
});

test('chop: more rats chop faster; per-rat 0.3s cooldown counts bursts once', () => {
  const setup = () => {
    const s = game.createState();
    join(s, 1, 'Boss', 'streamer');
    return s;
  };
  const rate = (nRats, seconds) => {
    const s = setup();
    for (let i = 2; i < 2 + nRats; i++) join(s, i, 'R' + i);
    s.chopQueue.push({ uid: 1, ing: 'tomato', units: 0 });
    for (const p of rats(s)) { p.x = 500; p.y = 360; p.spawnT = 0; }
    const taps = Math.floor(seconds / 0.35);
    for (let t = 0; t < taps; t++) {
      for (const p of rats(s)) tap(s, p.id, 'space');
      advance(s, 0.35);
    }
    return s.chopQueue[0] ? s.chopQueue[0].units : -1;
  };
  const u1 = rate(1, 1.4), u2 = rate(2, 1.4);
  assert.ok(u2 > u1, `2 rats (${u2}) chop faster than 1 (${u1})`);
  // cooldown: 5 press-downs in the same instant count once
  const s = setup();
  join(s, 2, 'R1');
  s.chopQueue.push({ uid: 1, ing: 'tomato', units: 0 });
  const r = P(s, 2);
  r.x = 500; r.y = 360; r.spawnT = 0;
  for (let i = 0; i < 5; i++) tap(s, 2, 'space');
  assert.equal(s.chopQueue[0].units, 1, 'burst within 0.3s counts once');
  advance(s, 0.35);
  tap(s, 2, 'space');
  assert.equal(s.chopQueue[0].units, 2, 'next press after cooldown counts');
  // 12 units move the item to the chop output
  advance(s, 0.35); // let the per-rat cooldown lapse
  s.chopQueue[0].units = 11;
  tap(s, 2, 'space');
  advance(s, 0.05);
  assert.equal(s.chopQueue.length, 0);
  assert.equal(s.chopOutput.length, 1);
  assert.equal(s.chopOutput[0].ing, 'tomato');
});

test('stomp: moving chef squashes rat into queue rotation; protection, stationary, respawn, AFK', () => {
  const origRandom = Math.random;
  try {
    Math.random = () => 0; // deterministic queue draw
    // --- rotation case: queue non-empty ---
    const s = game.createState();
    join(s, 1, 'Boss', 'streamer');
    for (let i = 2; i <= 26; i++) join(s, i, 'R' + i); // 24 rats + 1 queued
    const chef = P(s, 1), rat = P(s, 2), waiter = P(s, 26);
    assert.equal(waiter.status, 'queued');
    chef.x = 500; chef.y = 360;
    rat.x = 512; rat.y = 360; rat.spawnT = 0;
    key(s, 1, 'right', true);
    advance(s, 0.3);
    key(s, 1, 'right', false);
    assert.equal(rat.status, 'queued', 'squashed rat goes to queue end');
    assert.equal(s.queue.length, 1);
    assert.equal(s.queue[0], 2);
    assert.equal(waiter.status, 'rat', 'queued player entered at burrow');
    assert.ok(waiter.spawnT > 0, 'entrant is spawn-protected');
    assert.ok(s.marks.some((m) => m.kind === 'splat'), 'splat left behind');
    assert.equal(chef.stomps, 1);
    // --- stationary chef overlapping does not stomp ---
    const s2 = game.createState();
    join(s2, 1, 'Boss', 'streamer');
    join(s2, 2, 'R1');
    const c2 = P(s2, 1), r2 = P(s2, 2);
    c2.x = 500; c2.y = 360; r2.x = 505; r2.y = 360; r2.spawnT = 0;
    advance(s2, 0.4);
    assert.equal(r2.status, 'rat', 'stationary chef does not stomp');
    // --- spawn-protected rat is not stomped ---
    const s3 = game.createState();
    join(s3, 1, 'Boss', 'streamer');
    join(s3, 2, 'R1');
    const c3 = P(s3, 1), r3 = P(s3, 2);
    c3.x = 500; c3.y = 360;
    r3.x = 515; r3.y = 360; r3.spawnT = 2;
    key(s3, 1, 'right', true);
    advance(s3, 0.5); // protection lasts 2s
    key(s3, 1, 'right', false);
    assert.equal(r3.status, 'rat', 'spawn-protected rat survives');
    // --- empty queue: respawns at burrow after 3s ---
    const s4 = game.createState();
    join(s4, 1, 'Boss', 'streamer');
    join(s4, 2, 'R1');
    const c4 = P(s4, 1), r4 = P(s4, 2);
    c4.x = 500; c4.y = 360;
    r4.x = 512; r4.y = 360; r4.spawnT = 0;
    key(s4, 1, 'right', true);
    advance(s4, 0.3);
    key(s4, 1, 'right', false);
    assert.equal(r4.status, 'dead');
    assert.equal(r4.deadT > 2.5 && r4.deadT <= 3, true);
    advance(s4, 3.1);
    assert.equal(r4.status, 'rat', 'respawned after 3s');
    assert.ok(r4.x > 20 && r4.x < 230 && r4.y > 550, 'respawned at burrow');
    // --- AFK rat rotates to queue end ---
    const s5 = game.createState();
    join(s5, 1, 'Boss', 'streamer');
    for (let i = 2; i <= 26; i++) join(s5, i, 'R' + i);
    const idle = P(s5, 3);
    idle.lastInput = s5.clock - 46;
    const before = rats(s5).length;
    advance(s5, 0.2);
    assert.equal(idle.status, 'queued', 'AFK rat rotated out');
    assert.equal(rats(s5).length, before, 'slot refilled from queue');
    assert.equal(s5.queue.length, 1);
  } finally {
    Math.random = origRandom;
  }
});

test('stomp draw never re-picks the squashed rat (50 fresh states)', () => {
  const origRandom = Math.random;
  try {
    for (let iter = 0; iter < 50; iter++) {
      Math.random = () => (iter % 7) / 7; // vary the draw, never 0/1 edge luck
      const s = game.createState();
      join(s, 1, 'Boss', 'streamer');
      for (let i = 2; i <= 26; i++) join(s, i, 'R' + i); // 24 rats + 1 queued
      const chef = P(s, 1), rat = P(s, 2), waiter = P(s, 26);
      chef.x = 500; chef.y = 360;
      rat.x = 512; rat.y = 360; rat.spawnT = 0;
      key(s, 1, 'right', true);
      advance(s, 0.3);
      key(s, 1, 'right', false);
      assert.equal(rat.status, 'queued', `iter ${iter}: squashed rat must stay queued`);
      assert.deepEqual(s.queue, [2], `iter ${iter}: queue holds only the squashed rat`);
      assert.equal(waiter.status, 'rat', `iter ${iter}: the other queued player entered`);
      assert.equal(rats(s).length, 24);
    }
  } finally {
    Math.random = origRandom;
  }
});

test('tick ignores NaN, Infinity and negative dt', () => {
  const s = game.createState();
  advance(s, 1);
  const clock = s.clock;
  assert.ok(Number.isFinite(clock) && clock > 0);
  game.tick(s, NaN);
  game.tick(s, Infinity);
  game.tick(s, -1);
  assert.equal(s.clock, clock, 'clock untouched by invalid dt');
});

test('cart does not reload ingredients already in the pipeline', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  s.nextTicketIn = 0.01;
  advance(s, 0.2);
  assert.equal(s.tickets.length, 1);
  const total = Object.values(s.tickets[0].needs).reduce((a, b) => a + b, 0);
  // park at the pantry until the cart is full (or all needs loaded)
  s.cart.x = 120; s.cart.y = 360; s.cart.dest = null;
  advance(s, 0.6 * Math.min(3, total) + 0.4);
  assert.equal(s.cart.cargo.length, Math.min(3, total), 'cart loaded needed goods');
  // move to the chop mat and unload
  s.cart.x = 500; s.cart.y = 360;
  advance(s, 0.6 * s.cart.cargo.length + 0.4);
  assert.equal(s.cart.cargo.length, 0, 'cart unloaded at the mat');
  assert.equal(s.chopQueue.length, Math.min(3, total), 'goods sit in the chop queue');
  // back to the pantry: nothing new loads for the same ticket
  s.cart.x = 120; s.cart.y = 360;
  advance(s, 2.5);
  assert.equal(s.cart.cargo.length, 0, 'no duplicate reload while pipeline holds the goods');
});

test('dead rat still occupies its slot until it respawns', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 25; i++) join(s, i, 'R' + i); // 24 rats, queue empty
  const chef = P(s, 1), rat = P(s, 2);
  chef.x = 500; chef.y = 360;
  rat.x = 512; rat.y = 360; rat.spawnT = 0;
  key(s, 1, 'right', true);
  advance(s, 0.3);
  key(s, 1, 'right', false);
  assert.equal(rat.status, 'dead', 'squashed with empty queue -> dead');
  join(s, 99, 'Late');
  assert.equal(P(s, 99).status, 'queued', '25th rat waits while a dead rat holds the slot');
  assert.equal(rats(s).length, 23);
  advance(s, 3.1);
  assert.equal(rat.status, 'rat', 'dead rat respawned');
  assert.equal(rats(s).length, 24);
});

test('serve: only head chef serves; promote/demote via HUD zone + click, max 2 sous', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 6; i++) join(s, i, 'R' + i);
  s.nextTicketIn = 0.01;
  advance(s, 0.2);
  assert.equal(s.tickets.length, 1);
  const ticket = s.tickets[0];
  // promote rat 2 via the real click path
  const b = promoteBtn(s);
  click(s, 1, b.x + b.w / 2, b.y + b.h / 2);
  assert.equal(s.promoteMode, true);
  const r2 = P(s, 2);
  click(s, 1, r2.x, r2.y);
  assert.equal(r2.status, 'sous');
  // a second click on the same avatar demotes back to rat
  click(s, 1, r2.x, r2.y);
  assert.equal(r2.status, 'rat');
  // promote two rats -> sous cap
  click(s, 1, P(s, 3).x, P(s, 3).y);
  click(s, 1, P(s, 4).x, P(s, 4).y);
  assert.equal(P(s, 3).status, 'sous');
  assert.equal(P(s, 4).status, 'sous');
  click(s, 1, P(s, 5).x, P(s, 5).y); // third promote rejected
  assert.equal(P(s, 5).status, 'rat', 'max 2 sous-chefs');
  // sous-chef cannot serve
  const sous = P(s, 3);
  const needs = Object.entries(ticket.needs);
  const [ing, cnt] = needs[0];
  sous.x = 1202; sous.y = 360;
  sous.hands.push({ uid: 900, ing, state: 'cooked' });
  for (let i = 0; i < cnt; i++) tap(s, 3, 'space'); // ensure single edge
  tap(s, 3, 'space');
  assert.equal(s.score, 0, 'sous-chef serve does nothing');
  assert.equal(ticket.needs[ing], cnt, 'ticket untouched by sous-chef');
  // head chef serves: fill all needs then complete the ticket
  const chef = P(s, 1);
  chef.x = 1202; chef.y = 360;
  let uid = 1000;
  for (const [ing2, c2] of Object.entries(ticket.needs)) {
    for (let i = 0; i < c2; i++) {
      chef.hands.push({ uid: uid++, ing: ing2, state: 'cooked' });
      if (chef.hands.length === 2) { tap(s, 1, 'space'); } // serve partial loads
    }
  }
  tap(s, 1, 'space');
  assert.equal(s.tickets.length, 0, 'ticket completed and cleared');
  assert.equal(s.svcServed, 1);
  assert.ok(s.score > 100, `score awarded (${s.score})`);
  // a cooked item with no matching ticket is wasted, not delivered
  s.tickets.length = 0;
  s.nextTicketIn = 0.01;
  advance(s, 0.2);
  assert.equal(s.tickets.length, 1);
  const lone = { uid: 2000, ing: 'wakame', state: 'cooked' };
  const before2 = s.score;
  chef.hands.push(lone);
  tap(s, 1, 'space');
  assert.equal(chef.hands.length, 0, 'unmatched cooked item wasted');
  assert.equal(s.score, before2);
});

test('inspector: seen rat outside hide costs 5 rep once per visit; hidden rat safe', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  join(s, 2, 'R1'); join(s, 3, 'R2');
  s.inspQueue = [0]; // force a visit on the next ticks
  advance(s, 4.6); // 4s warning then inspector spawns
  assert.ok(s.inspector, 'inspector spawned after warning');
  const r1 = P(s, 2), r2 = P(s, 3);
  r1.x = 740; r1.y = 300; r1.spawnT = 0; // open floor
  r2.x = 740; r2.y = 150; r2.spawnT = 0; // inside hide zone 1 (620-850 x 108-193)
  const pin = () => { s.inspector.x = 700; s.inspector.y = 250; };
  pin();
  advance(s, 0.12);
  assert.equal(s.reputation, 95, 'visible rat costs 5 reputation');
  pin();
  advance(s, 0.8);
  assert.equal(s.reputation, 95, 'once per rat per visit');
  // end this visit, force another: penalty applies again
  s.inspector.t = 0.01;
  advance(s, 0.1);
  assert.equal(s.inspector, null);
  s.inspQueue = [0];
  advance(s, 4.6);
  assert.ok(s.inspector, 'second visit spawned');
  pin();
  advance(s, 0.12);
  assert.equal(s.reputation, 90, 'new visit penalizes again');
});

test('effects: fire doubles cooking, alarm warns with 60s cooldown, !menu picks next menu', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  // fire burst: burners cook at 2x for 8s
  s.burners[0].item = { uid: 1, ing: 'tomato', phase: 'cook', t: 0 };
  effect(s, 'fire');
  assert.equal(s.fireT, 8);
  advance(s, 2.1); // 4s cook at 2x finishes in ~2s
  assert.equal(s.burners[0].item.phase, 'done', 'fire sped up cooking');
  // alarm burst: warning with no inspector, 60s cooldown
  effect(s, 'alarm');
  assert.ok(s.inspWarn && !s.inspWarn.real, 'alarm shows fake warning');
  advance(s, 4.5);
  assert.equal(s.inspector, null, 'alarm spawns no inspector');
  effect(s, 'alarm');
  assert.equal(s.inspWarn, null, 'second alarm inside 60s ignored');
  s.lastInspEvent = s.clock - 61;
  effect(s, 'alarm');
  assert.ok(s.inspWarn, 'alarm works again after cooldown');
  advance(s, 4.5);
  // !menu vote counts only in intermission and picks the next menu
  s.phase = 'intermission'; s.interT = 0.2; s.menuVotes = {};
  game.onEffect(s, 'menu', ['picada'], { name: 'fan', platform: 'web' });
  assert.equal(s.menuVotes.picada, 1);
  s.phase = 'service';
  game.onEffect(s, 'menu', ['izakaya'], { name: 'fan2', platform: 'web' });
  assert.equal(s.menuVotes.izakaya, undefined, 'service-phase votes ignored');
  s.phase = 'intermission'; s.interT = 0.2;
  advance(s, 0.3);
  assert.equal(s.phase, 'service');
  assert.equal(s.menu, 'picada', 'winning menu starts next service');
  // no votes -> rotate to next menu in order
  s.phase = 'intermission'; s.interT = 0.2; s.menuVotes = {};
  advance(s, 0.3);
  assert.equal(s.menu, 'izakaya', 'no votes rotates bistro->picada->izakaya order');
});

test('view: JSON under 512KiB and unique ids with 24 rats + 50 queued + 2 sous', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 82; i++) join(s, i, 'V' + i); // 81 viewers -> 24 rats, rest queued
  // promote two rats through the real click path
  const b = promoteBtn(s);
  click(s, 1, b.x + b.w / 2, b.y + b.h / 2);
  for (const id of [2, 3]) { click(s, 1, P(s, id).x, P(s, id).y); }
  assert.equal(P(s, 2).status, 'sous');
  assert.equal(P(s, 3).status, 'sous');
  assert.equal(rats(s).length, 24, 'promoted slots refilled from queue');
  assert.ok(s.queue.length >= 50, `queue holds ${s.queue.length}`);
  // give the world some life: tickets, cargo, marks, pings
  s.nextTicketIn = 0.01;
  advance(s, 4);
  click(s, 1, 600, 400);
  const v = game.view(s);
  const json = JSON.stringify(v);
  assert.ok(json.length < 512 * 1024, `view is ${json.length} bytes`);
  const ids = [...v.layers, ...v.hud].filter((p) => p.id !== undefined).map((p) => String(p.id));
  assert.equal(new Set(ids).size, ids.length, 'primitive ids are unique');
  const colorRe = /^#[0-9a-f]{3,8}$/i;
  for (const p of [...v.layers, ...v.hud]) {
    if (p.color !== undefined) assert.match(p.color, colorRe, `bad color ${p.color}`);
  }
});

test('soak: full service + intermission with scripted bots: no NaN, bounded, no throws', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 32; i++) join(s, i, 'Bot' + i);
  const DIRS = ['up', 'down', 'left', 'right'];
  let n = 0;
  const bots = () => {
    for (const p of s.__players.values()) {
      if (!['chef', 'sous', 'rat'].includes(p.status)) continue;
      const r = Math.random();
      if (p.status === 'rat') {
        if (r < 0.45) {
          for (const d of DIRS) key(s, p.id, d, false);
          key(s, p.id, DIRS[Math.floor(Math.random() * 4)], true);
        } else if (r < 0.62) {
          tap(s, p.id, 'space');
        } else if (r < 0.7) {
          click(s, p.id, p.x, p.y);
        }
      } else {
        if (r < 0.4) {
          for (const d of DIRS) key(s, p.id, d, false);
          key(s, p.id, DIRS[Math.floor(Math.random() * 4)], true);
        } else if (r < 0.52) {
          tap(s, p.id, 'space');
        } else if (r < 0.6) {
          click(s, p.id, 200 + Math.random() * 800, 150 + Math.random() * 450);
        }
      }
    }
    if (n % 300 === 0) effect(s, 'fire');
    if (n % 700 === 0) effect(s, 'alarm');
    if (s.phase === 'intermission' && n % 45 === 0) {
      game.onEffect(s, 'menu', ['picada'], { name: 'bot' + n, platform: 'web' });
    }
  };
  const total = Math.round((420 + 30 + 12) * 30); // service + intermission + next service start
  for (let i = 0; i < total; i++) { bots(); game.tick(s, DT); n++; }
  for (const p of s.__players.values()) {
    if ((p.status === 'chef' || p.status === 'sous' || p.status === 'rat') && p.placed) {
      assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y), `${p.name} position is finite`);
    }
  }
  assert.ok(s.tickets.length <= 3, 'tickets bounded');
  assert.ok(s.queue.length <= 80, 'queue bounded');
  assert.ok(s.chopQueue.length <= 24, 'chop queue bounded');
  assert.ok(s.chopOutput.length <= 4, 'chop output bounded');
  assert.ok(s.marks.length <= 24, 'marks bounded');
  assert.ok(s.cart.cargo.length <= 3, 'cart cargo bounded');
  assert.ok(s.burners.every((b) => !b.item || Number.isFinite(b.item.t)), 'burner timers finite');
  assert.equal(s.phase, 'service', 'returned to service after intermission');
  const json = JSON.stringify(game.view(s));
  assert.ok(json.length < 512 * 1024, 'soak view stays small');
});

test('look action: camera-relative WASD while fresh, absolute after TTL, yaw/pitch stored', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  const chef = P(s, 1);
  chef.x = 500; chef.y = 360;
  // baseline: no look -> 'w' moves up (absolute -y)
  key(s, 1, 'w', true);
  advance(s, 0.2);
  key(s, 1, 'w', false);
  assert.ok(chef.y < 360 && Math.abs(chef.x - 500) < 1, 'absolute up without look');
  chef.x = 500; chef.y = 360;
  // look yaw = pi/2 (facing +x/east): 'w' now moves east
  game.onInput(s, 1, { kind: 'action', name: 'look', fields: { yaw: Math.PI / 2, pitch: -0.3 } });
  assert.equal(chef.yaw, Math.PI / 2);
  assert.equal(chef.pitch, -0.3);
  assert.ok(chef.lookUntil > s.clock, 'look stays fresh');
  key(s, 1, 'w', true);
  advance(s, 0.2);
  key(s, 1, 'w', false);
  assert.ok(chef.x > 500 && Math.abs(chef.y - 360) < 1, 'camera-relative: w moves along look yaw');
  // strafe: 'd' with yaw=pi/2 moves south (+y)
  chef.x = 500; chef.y = 360;
  game.onInput(s, 1, { kind: 'action', name: 'look', fields: { yaw: Math.PI / 2, pitch: 0 } });
  key(s, 1, 'd', true);
  advance(s, 0.2);
  key(s, 1, 'd', false);
  assert.ok(chef.y > 360 && Math.abs(chef.x - 500) < 1, 'camera-relative: d strafes right of yaw');
  // yaw=0 look degenerates to the same absolute directions as 2D
  chef.x = 500; chef.y = 360;
  game.onInput(s, 1, { kind: 'action', name: 'look', fields: { yaw: 0, pitch: 0 } });
  key(s, 1, 'w', true);
  advance(s, 0.2);
  key(s, 1, 'w', false);
  assert.ok(chef.y < 360 && Math.abs(chef.x - 500) < 1, 'yaw=0 look == absolute up');
  // after LOOK_TTL without a new look, movement reverts to absolute
  chef.x = 500; chef.y = 360;
  advance(s, 1.0); // > 0.8s TTL, no new look sent
  key(s, 1, 'w', true);
  advance(s, 0.2);
  key(s, 1, 'w', false);
  assert.ok(chef.y < 360 && Math.abs(chef.x - 500) < 1, 'expired look -> absolute movement again');
});

test('look: works for rats and sous-chefs, ignores malformed fields, yaw faces travel', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  join(s, 2, 'R1');
  const rat = P(s, 2);
  rat.x = 500; rat.y = 360; rat.spawnT = 0;
  // malformed look inputs are ignored
  game.onInput(s, 2, { kind: 'action', name: 'look' });
  game.onInput(s, 2, { kind: 'action', name: 'look', fields: { yaw: NaN, pitch: 0 } });
  game.onInput(s, 2, { kind: 'action', name: 'look', fields: { yaw: 1 } });
  assert.equal(rat.yaw, 0, 'bad look left yaw untouched');
  assert.ok(rat.lookUntil < 0, 'bad look did not arm camera-relative');
  // rat with look yaw=pi (facing south/+y): 'w' moves +y
  game.onInput(s, 2, { kind: 'action', name: 'look', fields: { yaw: Math.PI, pitch: 0 } });
  key(s, 2, 'w', true);
  advance(s, 0.2);
  key(s, 2, 'w', false);
  assert.ok(rat.y > 360 && Math.abs(rat.x - 500) < 1, 'rat look-relative movement');
  // without look, moving right sets facing yaw ~ pi/2
  const s2 = game.createState();
  join(s2, 1, 'Boss', 'streamer');
  join(s2, 2, 'R1');
  const r2 = P(s2, 2);
  r2.x = 500; r2.y = 360; r2.spawnT = 0; r2.yaw = 0;
  key(s2, 2, 'right', true);
  advance(s2, 0.2);
  key(s2, 2, 'right', false);
  assert.ok(Math.abs(r2.yaw - Math.PI / 2) < 0.01, `moving east faces east (yaw=${r2.yaw.toFixed(3)})`);
  // moving up faces north (yaw ~ 0)
  r2.x = 500; r2.y = 360; r2.yaw = 1;
  key(s2, 2, 'up', true);
  advance(s2, 0.2);
  key(s2, 2, 'up', false);
  assert.ok(Math.abs(r2.yaw) < 0.01 || Math.abs(Math.abs(r2.yaw) - 2 * Math.PI) < 0.01, `moving north faces north (yaw=${r2.yaw.toFixed(3)})`);
});

test('manifest declares the look action with bounded fields', () => {
  const a = game.manifest.input.actions.find((x) => x.name === 'look');
  assert.ok(a, 'look action declared');
  assert.deepEqual(a.fields.yaw, [-3.1416, 3.1416]);
  assert.deepEqual(a.fields.pitch, [-1.4, 0.6]);
});

test('snapshot: shared JSON world state with actors, cart, stations, roster', () => {
  const s = game.createState();
  join(s, 1, 'Boss', 'streamer');
  for (let i = 2; i <= 28; i++) join(s, i, 'V' + i); // 24 rats + 3 queued
  s.nextTicketIn = 0.01;
  advance(s, 1);
  click(s, 1, 700, 300); // ping marker
  const snap = game.snapshot(s);
  const json = JSON.stringify(snap);
  assert.ok(json.length < 256 * 1024, `snapshot is ${json.length} bytes`);
  assert.equal(snap.v, 1);
  assert.equal(snap.w, 1280);
  assert.equal(snap.h, 720);
  assert.ok(snap.clock > 0);
  assert.equal(snap.phase, 'service');
  // roster covers everyone; actors only placed world actors
  assert.equal(snap.players.length, 28);
  assert.equal(snap.queue.length, 3);
  assert.equal(snap.actors.length, 25, 'chef + 24 rats, queued excluded');
  const chef = snap.actors.find((a) => a.id === 1);
  assert.ok(chef, 'chef actor present');
  assert.equal(chef.role, 'chef');
  for (const k of ['x', 'y', 'yaw', 'pitch', 'work', 'pushing', 'spawn', 'squeak', 'hide']) {
    assert.ok(k in chef, `actor has ${k}`);
  }
  const rat = snap.actors.find((a) => a.role === 'rat');
  assert.ok(rat && rat.id !== 1);
  // stations
  assert.ok(snap.cart && typeof snap.cart.x === 'number' && Array.isArray(snap.cart.cargo));
  assert.equal(snap.burners.length, 2);
  assert.ok(snap.chop && 'queue' in snap.chop && 'out' in snap.chop);
  assert.ok(Array.isArray(snap.tickets));
  assert.ok(snap.pings.length === 1 && snap.pings[0].id === 1, 'ping in snapshot');
  assert.ok(Array.isArray(snap.marks));
  assert.ok('inspector' in snap && 'warn' in snap);
  // dead/queued never appear as actors
  const s2 = game.createState();
  join(s2, 1, 'Boss', 'streamer');
  join(s2, 2, 'Only');
  const c2 = P(s2, 1), r = P(s2, 2);
  c2.x = 500; c2.y = 360; r.x = 512; r.y = 360; r.spawnT = 0;
  key(s2, 1, 'right', true);
  advance(s2, 0.3);
  key(s2, 1, 'right', false);
  assert.equal(r.status, 'dead');
  const snap2 = game.snapshot(s2);
  assert.ok(!snap2.actors.some((a) => a.id === 2), 'dead rat not an actor');
  assert.ok(snap2.players.some((p) => p.id === 2 && p.s === 'dead'), 'dead rat still in roster');
  // inspector appears with position + yaw once spawned
  const s3 = game.createState();
  join(s3, 1, 'Boss', 'streamer');
  s3.inspQueue = [0];
  advance(s3, 4.6);
  assert.ok(s3.inspector);
  const snap3 = game.snapshot(s3);
  assert.ok(snap3.inspector && typeof snap3.inspector.x === 'number' && 'yaw' in snap3.inspector);
});

test('sandbox: the real isolated host loads squeak-kitchen and accepts its manifest', async (t) => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'games', 'squeak-kitchen');
  const h = new IsolatedGameHost({ gameDir: dir });
  t.after(() => h.stop());
  assert.equal(await h.load(), true, h.error || 'sandbox load failed');
  assert.equal(h.game.name, 'Squeak Kitchen');
  assert.equal(h.game.manifest.protocol, 'va-game/1');
  assert.equal(h.game.manifest.seats.player, 80);
  assert.equal(h.game.manifest.seats.streamer, 1);
  assert.equal(h.join({ id: 1, name: 'viewer', role: 'viewer' }), true);
  assert.equal(h.join({ id: 2, name: 'boss', role: 'streamer' }), true);
  await new Promise((r) => setTimeout(r, 300));
  const v = h.getView();
  assert.ok(v && Array.isArray(v.layers) && Array.isArray(v.hud), 'frames flow');
  h.stop();
});
