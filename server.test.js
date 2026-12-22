'use strict';
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { start, VERSION, RECORD } = require('./server.js');

const quick = { awayFor: 250, loading: 400, lateFinish: 300, countdown: 100 };

// A player for the tests: remembers everything it hears.
async function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const c = { ws, heard: [], cars: [], send: (m) => ws.send(Buffer.isBuffer(m) ? m : JSON.stringify(m)) };
  ws.on('message', (d, binary) => (binary ? c.cars.push(Buffer.from(d)) : c.heard.push(JSON.parse(d.toString()))));
  c.next = async (t, ok = () => true) => {
    for (let i = 0; i < 300; i++) {
      const at = c.heard.findIndex((m) => m.t === t && ok(m));
      if (at >= 0) return c.heard.splice(at, 1)[0];
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`never heard "${t}", only ${c.heard.map((m) => m.t).join(' ')}`);
  };
  await new Promise((r, e) => { ws.on('open', r); ws.on('error', e); });
  return c;
}
async function room(port, n) {
  const host = await client(port);
  host.send({ t: 'new', v: VERSION, name: 'Ana', car: 1, paint: 2 });
  host.key = (await host.next('hello')).key;
  const code = (await host.next('room')).code;
  const all = [host];
  for (let i = 1; i < n; i++) {
    const c = await client(port);
    c.send({ t: 'join', v: VERSION, code: code.toLowerCase(), name: 'Ana', car: i, paint: i });
    c.key = (await c.next('hello')).key;
    all.push(c);
  }
  await host.next('room', (m) => m.players.length === n);
  return { all, code };
}
const state = (slot) => { const b = Buffer.alloc(RECORD, 7); b[0] = slot; return b; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('rooms: codes, names, limits, settings', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());              // also when the test fails
  const { all: [a, b], code } = await room(s.port, 2);
  assert.match(code, /^[A-Z]{4}$/);
  b.send({ t: 'set', track: 2, laps: 5 });                    // not the host, so ignored
  a.send({ t: 'set', track: 1, laps: 99, level: 2, ai: false, equal: false, police: true, rules: 7 });
  const r = await b.next('room', (m) => m.set.track !== 0);
  assert.deepStrictEqual(r.set, { track: 1, laps: 5, level: 2, ai: false, equal: false, police: true, rules: 3 });
  assert.deepStrictEqual(r.players.map((p) => p.name), ['Ana', 'Ana 2']);
  const c = await client(s.port);
  c.send({ t: 'join', v: VERSION, code: 'ZZZ' });
  assert.equal((await c.next('no')).why, 'code');
  c.send({ t: 'join', v: VERSION + 1, code });
  assert.equal((await c.next('no')).why, 'version');
  c.ws.send('{broken'); c.ws.send('null'); c.ws.send('{"t":"constructor"}'); c.send(Buffer.alloc(5));
  for (let i = 0; i < 8; i++) { const x = await client(s.port); x.send({ t: 'join', v: VERSION, code, name: `P${i}` }); await x.next('hello'); }
  c.send({ t: 'join', v: VERSION, code });
  assert.equal((await c.next('no')).why, 'full');
});

test('a race: start, states, hits, finish, back to the room', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());              // also when the test fails
  const { all: [a, b] } = await room(s.port, 2);
  a.send({ t: 'start', ai: [{ name: 'JUNO', car: 3, paint: 1 }, { name: 'KADE', car: 4, paint: 2 }] });
  const st = await b.next('start');
  assert.equal(st.slots.length, 4);
  assert.deepStrictEqual(st.slots.map((x) => x.slot), [0, 1, 2, 3]);
  const mine = (id) => st.slots.find((x) => x.owner === id && !x.ai).slot;
  const bot = st.slots.find((x) => x.ai);
  assert.equal(bot.owner, 1);
  a.send({ t: 'ready' }); b.send({ t: 'ready' });
  const ga = await a.next('go'); const gb = await b.next('go');
  assert.equal(ga.at, gb.at);
  // Everybody hears the others' cars, never their own, and nobody can move a car that is not theirs
  a.send(Buffer.concat([state(mine(1)), state(bot.slot)]));
  b.send(Buffer.concat([state(mine(2)), state(mine(1))]));
  await wait(150);
  const slots = (c) => new Set(c.cars.flatMap((d) => Array.from({ length: d.length / RECORD }, (_, i) => d[i * RECORD])));
  assert.deepStrictEqual([...slots(b)].sort(), [mine(1), bot.slot].sort());
  assert.deepStrictEqual([...slots(a)], [mine(2)]);
  a.send({ t: 'hit', slot: mine(2), push: [1, 2, 'x'], lift: 999, side: -1 });
  const h = await b.next('hit');
  assert.deepStrictEqual([h.by, h.push, h.lift], [mine(1), [1, 2, 0], 14]);
  b.send({ t: 'down', slot: mine(2), by: h.by });
  assert.equal((await a.next('down')).by, mine(1));
  a.send({ t: 'start' });
  assert.equal((await a.next('no')).why, 'busy');
  a.send({ t: 'done', slot: mine(1), time: 61.5 });
  assert.equal((await b.next('done')).time, 61.5);
  await b.next('end');                                        // b is too late
  a.send({ t: 'lobby' }); b.send({ t: 'lobby' });
  await a.next('room', (m) => m.state === 'room');
});

test('somebody leaves the race early: the car disappears, the AI cars move on', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());              // also when the test fails
  const { all: [a, b] } = await room(s.port, 2);
  a.send({ t: 'start', ai: [{ name: 'JUNO' }] });
  const st = await b.next('start');
  const bot = st.slots.find((x) => x.ai).slot;
  a.send({ t: 'ready' }); b.send({ t: 'ready' });
  await b.next('go');
  a.send({ t: 'lobby' });
  assert.equal((await b.next('left')).id, 1);
  assert.deepStrictEqual(await b.next('own'), { t: 'own', slot: bot, owner: 2 });
  a.send({ t: 'start' });                                     // b is still racing
  assert.equal((await a.next('no')).why, 'busy');
  // b loses the connection for a moment, and is told everything again
  b.ws.terminate();
  await a.next('room', (m) => m.players[1].where === 'away');
  const again = await client(s.port);
  again.send({ t: 'back', v: VERSION, key: b.key });
  assert.equal((await again.next('start')).n, st.n);
  await again.next('go');
  await again.next('own', (m) => m.slot === bot && m.owner === 2);
  again.send({ t: 'lobby' });
  await a.next('room', (m) => m.state === 'room');
  a.send({ t: 'start' });
  await a.next('start', (m) => m.n === st.n + 1);
});

test('the race starts without somebody who never loads', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());              // also when the test fails
  const { all: [a] } = await room(s.port, 2);
  a.send({ t: 'start' });
  a.send({ t: 'ready' });
  await a.next('go');
});

test('lost connections: coming back, and a new host who takes the AI cars', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());              // also when the test fails
  const { all: [a, b] } = await room(s.port, 2);
  a.send({ t: 'start', ai: [{ name: 'JUNO' }] });
  const bot = (await b.next('start')).slots.find((x) => x.ai).slot;
  a.ws.terminate();
  assert.deepStrictEqual(await b.next('own'), { t: 'own', slot: bot, owner: 2 });
  await b.next('room', (m) => m.host === 2 && m.players[0].where === 'away');
  const again = await client(s.port);
  again.send({ t: 'back', v: VERSION, key: a.key });
  assert.equal((await again.next('hello')).you, 1);
  assert.equal((await again.next('own', (m) => m.slot === bot)).owner, 2);
  await b.next('room', (m) => m.host === 1);                  // the host is the host again
  again.ws.terminate();
  assert.equal((await b.next('left')).id, 1);                 // gone for too long
  const late = await client(s.port);
  late.send({ t: 'back', v: VERSION, key: a.key });
  assert.equal((await late.next('no')).why, 'gone');
  b.send({ t: 'bye' });
  await wait(50);
  assert.equal(s.rooms.size, 0);
});

test('the police: places after the grid, the helicopter, older games', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());
  const { all: [a, b], code } = await room(s.port, 2);
  a.send({ t: 'start', ai: [{ name: 'JUNO', car: 3, paint: 1 }], cops: 3 });      // not switched on
  assert.equal((await b.next('start')).slots.length, 3);
  for (const c of [a, b]) { c.send({ t: 'ready' }); c.send({ t: 'lobby' }); }
  await a.next('room', (m) => m.state === 'room' && m.players.every((p) => p.where === 'room'));
  a.send({ t: 'set', track: 3, laps: 1, level: 1, ai: true, equal: true, police: true });
  a.send({ t: 'start', ai: [{ name: 'JUNO', car: 3, paint: 1 }], cops: 99 });
  const st = await b.next('start');
  assert.deepStrictEqual(st.slots.map((x) => !!x.cop), [false, false, false, true, true, true]);
  assert.ok(st.slots.slice(3).every((x) => x.ai && x.owner === 1 && x.name === 'POLICE'));
  // Only the one who drives the police may fire
  a.heard.length = 0;
  b.send({ t: 'fire', slot: 0, route: -1, list: [[1, 2, 3]] });
  a.send({ t: 'fire', slot: 1, route: -1, list: [[500.5, -3, 20.5], ['x', 99, null], [1, 2, 3], [4, 5, 6]] });
  const f = await b.next('fire');
  assert.deepStrictEqual(f, { t: 'fire', slot: 1, route: -1, list: [[500.5, -3, 20.5], [0, 20, 0], [1, 2, 3]] });
  a.send(Buffer.concat([3, 4, 5].map(state)));                // and its cars are passed on
  await wait(150);
  assert.ok(b.cars.some((d) => d[0] === 3 && d.length === RECORD * 3));
  assert.ok(!a.heard.some((m) => m.t === 'fire'));
  const hit = { t: 'hit', slot: 4, push: [1, 0, 0], lift: 7, side: 1 };
  b.send(hit);                                                // a police car can be knocked out
  assert.equal((await a.next('hit')).slot, 4);
  a.send({ t: 'bye' });                                       // the police goes on with the next player
  assert.equal((await b.next('own', (m) => m.slot === 4)).owner, 2);
  // Version 1 is no longer served, version 2 has rooms of its own
  const old = await client(s.port);
  old.send({ t: 'new', v: 1, name: 'Old' });
  assert.equal((await old.next('no')).why, 'version');
  old.send({ t: 'join', v: 2, code });
  assert.equal((await old.next('no')).why, 'version');
  old.send({ t: 'new', v: 2, name: 'Old' });
  const r = await old.next('room');
  assert.deepStrictEqual(Object.keys(r.set).sort(), ['ai', 'equal', 'laps', 'level', 'police', 'track']);
  const other = await client(s.port);
  other.send({ t: 'join', v: VERSION, code: r.code });
  assert.equal((await other.next('no')).why, 'version');
  other.send({ t: 'join', v: 2, code: r.code, name: 'Old 2' });
  await other.next('hello');
  old.send({ t: 'set', track: 2, laps: 1, level: 1, ai: true, equal: true, police: true });
  old.send({ t: 'start', ai: [], cops: 3 });
  assert.equal((await other.next('start')).slots.length, 5);
});

test('car styles: passed on at the start, cleaned, and never to older versions', async (t) => {
  const s = await start(0, quick);
  t.after(() => s.stop());
  const { all: [a, b] } = await room(s.port, 2);
  a.send({ t: 'me', name: 'Ana', car: 1, paint: 2, style: [4, 7, 3, 27, 1, 2, 0, 5] });
  b.send({ t: 'me', name: 'Ben', car: 2, paint: 3, style: [1, 'x', 999, -4, null, 2.4, 0, 5] });
  await a.next('room', (m) => m.players.some((p) => p.name === 'Ben'));
  a.send({ t: 'set', track: 4, laps: 1, level: 1, ai: true, equal: true, police: false });
  a.send({ t: 'start', ai: [{ name: 'JUNO', car: 3, paint: 1 }] });
  const r = await b.next('start');
  assert.equal(r.set.track, 4);                               // the fifth track
  const of = (name) => r.slots.find((x) => x.name === name);
  assert.deepStrictEqual(of('Ana').style, [4, 7, 3, 27, 1, 2, 0, 5]);
  assert.deepStrictEqual(of('Ben').style, [1, 0, 99, 0, 0, 2, 0, 5]);
  assert.ok(!('style' in of('JUNO')));
  for (const v of [2]) {
    const old = await client(s.port);
    old.send({ t: 'new', v, name: 'Old', car: 1, paint: 1, style: [4, 7, 3, 27, 1, 2, 0, 5] });
    await old.next('room');
    old.send({ t: 'start', ai: [] });
    const x = (await old.next('start')).slots[0];
    assert.equal(x.name, 'Old');
    assert.ok(!('style' in x));
  }
  for (const bad of [[1, 2], 'abc', { length: 8 }, Array(400).fill(1)]) a.send({ t: 'me', name: 'Ana', car: 1, paint: 2, style: bad });
  a.send({ t: 'me', name: 'Still', car: 1, paint: 2 });
  await b.next('room', (m) => m.players.some((p) => p.name === 'Still'));
});
