'use strict';
// The online server of Tarmac Apex. It knows rooms and who owns which car, and passes messages on.
// It does not simulate anything: every device drives its own car, the host's device also the AI cars.
// Text messages are JSON: {t: what, ...}. Binary messages are car states, RECORD bytes each, the first byte is the slot.

const http = require('http');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const VERSION = 3;            // has to match NET_VERSION in scripts/net.gd
const OLDEST = 1;             // older games may still play, in rooms of their own: 1 = up to 0.10.1, without police; 2 = 0.11.0, with the old roads
const RECORD = 34;
const MAX_CARS = 10;
const MAX_COPS = 3;
const STYLE = 8;              // finish, design, second colour, number, rims, calipers, glass, glow (from version 3 on)
const MAX_ROOMS = 40;
const MAX_SOCKETS = 150;
const TICK = 50;              // ms between two bundles of car states
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ';

const defaults = {
  awayFor: 45000,             // a lost player keeps the place this long
  quietRace: 20000,           // no word for this long: the connection is dead
  quietRoom: 150000,          // longer in the room, phones sleep while the code is being sent to friends
  loading: 40000,             // the race starts without those who take longer to load
  lateFinish: 60000,          // after the first one, the others have this long
  countdown: 3800,
};

function start(port, options = {}) {
  const cfg = { ...defaults, ...options };
  const born = Date.now();
  const clock = () => Date.now() - born;
  const rooms = new Map();
  const keys = new Map();     // secret key -> player, to come back after a lost connection

  const web = http.createServer((req, res) => {
    let n = 0;
    for (const r of rooms.values()) n += r.players.size;
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Tarmac Apex server ${VERSION}: ${n} players in ${rooms.size} rooms\n`);
  });
  const wss = new WebSocketServer({ server: web, maxPayload: 4096, perMessageDeflate: false });

  // --- small helpers ------------------------------------------------------
  const num = (v, lo, hi, or) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or);
  const int = (v, lo, hi, or) => Math.round(num(v, lo, hi, or));
  const style = (v) => (Array.isArray(v) && v.length === STYLE ? v.map((n) => int(n, 0, 99, 0)) : null);
  const label = (v, or) => {
    const s = String(v ?? '').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 12);
    return s || or;
  };
  const say = (p, msg) => { if (p.ws && p.ws.readyState === 1) p.ws.send(JSON.stringify(msg)); };
  const tell = (room, msg, but) => { for (const p of room.players.values()) if (p !== but) say(p, msg); };
  const here = (room) => [...room.players.values()].filter((p) => p.ws);

  function newCode() {
    for (;;) {
      let c = '';
      for (let i = 0; i < 4; i++) c += LETTERS[crypto.randomInt(LETTERS.length)];
      if (!rooms.has(c)) return c;
    }
  }

  function describe(room) {
    return {
      t: 'room', v: room.version, code: room.code, host: room.host, state: room.state, set: room.set,
      players: [...room.players.values()].map((p) => ({
        id: p.id, name: p.name, car: p.car, paint: p.paint,
        where: !p.ws ? 'away' : p.racing ? (p.finished ? 'finished' : 'racing') : 'room',
      })),
    };
  }
  const update = (room) => { for (const p of room.players.values()) say(p, { ...describe(room), you: p.id }); };

  function dress(p, m) {
    p.name = label(m.name, 'Driver');
    p.car = int(m.car, 0, 99, 0);
    p.paint = int(m.paint, 0, 99, 0);
    p.style = style(m.style);
  }

  // --- rooms --------------------------------------------------------------
  function enter(ws, room, m) {
    const p = { id: ++room.last, key: crypto.randomBytes(12).toString('hex'), room, ws, racing: false, finished: false, ready: false, gone: null };
    dress(p, m);
    const taken = new Set([...room.players.values()].map((o) => o.name));
    for (let n = 2, base = p.name; taken.has(p.name); n++) p.name = `${base.slice(0, 10)} ${n}`;
    room.players.set(p.id, p);
    keys.set(p.key, p);
    ws.player = p;
    if (!room.host) room.host = p.id;
    say(p, { t: 'hello', key: p.key, you: p.id });
    update(room);
  }

  function leave(p) {
    const room = p.room;
    clearTimeout(p.gone);
    keys.delete(p.key);
    if (p.ws) p.ws.player = null;
    p.ws = null;
    if (!room.players.delete(p.id)) return;
    tell(room, { t: 'left', id: p.id, name: p.name });
    room.slots = room.slots.filter((s) => s.ai || s.owner !== p.id);
    if (room.players.size === 0) {
      clearTimeout(room.wait);
      clearTimeout(room.late);
      rooms.delete(room.code);
      return;
    }
    if (room.host === p.id) newHost(room);
    moveBots(room);
    settle(room);
    update(room);
  }

  function newHost(room) {
    const next = here(room)[0];
    if (next) room.host = next.id;
  }

  // The AI cars are driven by the device of one player. When it is no longer in the race, another one takes over.
  function moveBots(room) {
    const racing = here(room).filter((p) => p.racing);
    const next = racing.find((p) => !p.finished) || racing[0];
    if (!next) return;
    for (const s of room.slots) {
      if (!s.ai || racing.some((p) => p.id === s.owner)) continue;
      s.owner = next.id;
      tell(room, { t: 'own', slot: s.slot, owner: next.id });
    }
  }

  function lost(p) {
    p.ws = null;
    if (p.room.host === p.id) {
      newHost(p.room);
      p.wasHost = true;                                // and is again, when it comes back in time
    }
    moveBots(p.room);
    p.gone = setTimeout(() => leave(p), cfg.awayFor);
    settle(p.room);
    update(p.room);
  }

  // --- races --------------------------------------------------------------
  function begin(room, m) {
    const humans = here(room);
    const ai = (Array.isArray(m.ai) ? m.ai : []).slice(0, Math.max(0, MAX_CARS - humans.length));
    const list = [
      ...humans.map((p) => ({ owner: p.id, ai: false, name: p.name, car: p.car, paint: p.paint, style: p.style })),
      ...ai.map((a) => ({ owner: room.host, ai: true, name: label(a?.name, 'AI'), car: int(a?.car, 0, 99, 0), paint: int(a?.paint, 0, 99, 0) })),
    ];
    for (let i = list.length - 1; i > 0; i--) {      // the grid is drawn by lot
      const j = crypto.randomInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
    // The police is not on the grid: its places come after all the others
    const cops = room.version >= 2 && room.set.police ? int(m.cops, 0, MAX_COPS, 0) : 0;
    for (let i = 0; i < cops; i++) list.push({ owner: room.host, ai: true, cop: true, name: 'POLICE', car: 0, paint: 0 });
    room.slots = list.map((s, i) => ({ ...s, slot: i, state: null, fresh: false, time: 0 }));
    room.state = 'loading';
    clearTimeout(room.late);
    room.late = null;
    for (const p of room.players.values()) {
      p.racing = humans.includes(p);
      p.finished = false;
      p.ready = false;
    }
    room.races++;
    tell(room, startOf(room));
    clearTimeout(room.wait);
    room.wait = setTimeout(() => go(room), cfg.loading);
    update(room);
  }

  const startOf = (room) => ({
    t: 'start', n: room.races, set: room.set,
    slots: room.slots.map(({ slot, owner, ai, cop, name, car, paint, style: s }) => ({ slot, owner, ai, ...(cop && { cop }), name, car, paint, ...(s && room.version >= 3 && { style: s }) })),
  });

  function go(room) {
    if (room.state !== 'loading') return;
    clearTimeout(room.wait);
    room.state = 'race';
    room.goAt = clock() + cfg.countdown;
    tell(room, { t: 'go', at: room.goAt });
  }

  function end(room) {
    clearTimeout(room.late);
    room.late = null;
    for (const p of room.players.values()) if (p.racing) p.finished = true;
    tell(room, { t: 'end' });
    update(room);
  }

  // Something changed that may start or end the race.
  function settle(room) {
    const racing = [...room.players.values()].filter((p) => p.racing);
    if (room.state === 'loading' && racing.length > 0 && racing.every((p) => p.ready || !p.ws)) go(room);
    if (room.state === 'race' && room.late && racing.every((p) => p.finished || !p.ws)) end(room);
    if (room.state !== 'room' && racing.length === 0) {
      room.state = 'room';
      clearTimeout(room.wait);
      clearTimeout(room.late);
      room.late = null;
      room.slots = [];
    }
  }

  const slotOf = (p, n) => p.room.slots.find((s) => s.slot === n && s.owner === p.id);

  const handlers = {
    me(p, m) { dress(p, m); update(p.room); },
    set(p, m) {
      if (p.room.host !== p.id) return;
      p.room.set = { track: int(m.track, 0, 20, 0), laps: int(m.laps, 1, 5, 2), level: int(m.level, 0, 2, 1), ai: !!m.ai, equal: !!m.equal };
      if (p.room.version >= 2) p.room.set.police = !!m.police;
      if (p.room.version >= 3) p.room.set.rules = int(m.rules, 0, 3, 0);      // classic, ghost, slipstream or both
      update(p.room);
    },
    start(p, m) {
      if (p.room.host !== p.id) return;
      if (here(p.room).some((o) => o.racing && !o.finished)) return say(p, { t: 'no', why: 'busy' });
      begin(p.room, m);
    },
    ready(p) { p.ready = true; settle(p.room); },
    done(p, m) {
      const s = slotOf(p, m.slot);
      if (!s || s.time) return;
      s.time = num(m.time, 0.1, 36000, 0);
      tell(p.room, { t: 'done', slot: s.slot, time: s.time }, p);
      if (s.ai) return;
      p.finished = true;
      if (!p.room.late) p.room.late = setTimeout(() => end(p.room), cfg.lateFinish);
      settle(p.room);
      update(p.room);
    },
    hit(p, m) {                                        // "I have knocked out your car"
      const s = p.room.slots.find((o) => o.slot === m.slot);
      const mine = p.room.slots.find((o) => o.owner === p.id && !o.ai);
      const owner = s && p.room.players.get(s.owner);
      if (!owner || !mine || owner === p) return;
      const push = Array.isArray(m.push) ? [0, 1, 2].map((i) => num(m.push[i], -40, 40, 0)) : [0, 0, 0];
      say(owner, { t: 'hit', slot: s.slot, by: mine.slot, push, lift: num(m.lift, 0, 14, 7), side: num(m.side, -1, 1, 1) });
    },
    down(p, m) {
      if (slotOf(p, m.slot)) tell(p.room, { t: 'down', slot: m.slot, by: int(m.by, 0, MAX_CARS + MAX_COPS, 0) }, p);
    },
    fire(p, m) {                                       // the police helicopter, which the one who drives the police aims
      if (!p.room.slots.some((s) => s.cop && s.owner === p.id) || !Array.isArray(m.list)) return;
      const list = m.list.slice(0, 3).map((e) => [num(e?.[0], 0, 1e5, 0), num(e?.[1], -20, 20, 0), num(e?.[2], 0, 36000, 0)]);
      tell(p.room, { t: 'fire', slot: int(m.slot, 0, MAX_CARS, 0), route: int(m.route, -1, 60, -1), list }, p);
    },
    lobby(p) {                                         // back to the room, perhaps in the middle of the race
      const room = p.room;
      if (p.racing && !p.finished) {
        room.slots = room.slots.filter((s) => s.ai || s.owner !== p.id);
        tell(room, { t: 'left', id: p.id, name: p.name }, p);
      }
      p.racing = false;
      moveBots(room);
      settle(room);
      update(room);
    },
    bye(p) { leave(p); },
  };

  // --- connections --------------------------------------------------------
  function refuse(ws, why) {
    ws.send(JSON.stringify({ t: 'no', why }));
    if (++ws.refused > 12) ws.close();
  }

  function greet(ws, m) {
    if (m.t !== 'new' && m.t !== 'join' && m.t !== 'back') return;
    if (!Number.isInteger(m.v) || m.v < OLDEST || m.v > VERSION) return refuse(ws, 'version');
    if (m.t === 'new') {
      if (rooms.size >= MAX_ROOMS) return refuse(ws, 'crowded');
      const room = { version: m.v, code: newCode(), players: new Map(), last: 0, host: 0, races: 0, goAt: 0, state: 'room', slots: [], wait: null, late: null, set: { track: 0, laps: 2, level: 1, ai: true, equal: true, ...(m.v >= 2 && { police: false }), ...(m.v >= 3 && { rules: 0 }) } };
      rooms.set(room.code, room);
      return enter(ws, room, m);
    }
    if (m.t === 'join') {
      const room = rooms.get(String(m.code ?? '').toUpperCase());
      if (!room) return refuse(ws, 'code');
      if (room.version !== m.v) return refuse(ws, 'version');
      if (room.players.size >= MAX_CARS) return refuse(ws, 'full');
      return enter(ws, room, m);
    }
    const p = keys.get(String(m.key ?? ''));
    if (!p) return refuse(ws, 'gone');
    if (p.ws) { p.ws.player = null; p.ws.close(); }
    clearTimeout(p.gone);
    p.ws = ws;
    ws.player = p;
    say(p, { t: 'hello', key: p.key, you: p.id });
    if (p.wasHost || !p.room.players.get(p.room.host)?.ws) p.room.host = p.id;
    p.wasHost = false;
    if (p.racing) {                                    // it may have missed the start
      say(p, startOf(p.room));
      if (p.room.state === 'race') say(p, { t: 'go', at: p.room.goAt });
    }
    for (const s of p.room.slots) say(p, { t: 'own', slot: s.slot, owner: s.owner });
    for (const s of p.room.slots) if (s.time) say(p, { t: 'done', slot: s.slot, time: s.time });
    update(p.room);
  }

  function states(p, data) {
    if (data.length === 0 || data.length % RECORD !== 0 || data.length > RECORD * (MAX_CARS + MAX_COPS)) return;
    for (let i = 0; i < data.length; i += RECORD) {
      const s = slotOf(p, data[i]);
      if (!s) continue;
      s.state = data.subarray(i, i + RECORD);
      s.fresh = true;
    }
  }

  wss.on('connection', (ws) => {
    if (wss.clients.size > MAX_SOCKETS) return ws.close();
    ws.player = null;
    ws.heard = Date.now();
    ws.refused = 0;
    ws.budget = 200;                                   // messages it may send, refilled below
    ws.on('error', () => {});
    ws.on('message', (data, binary) => {
      ws.heard = Date.now();
      if (--ws.budget < 0) return;
      if (binary) { if (ws.player) states(ws.player, data); return; }
      let m;
      try { m = JSON.parse(data.toString()); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'ping') return ws.send(JSON.stringify({ t: 'pong', c: num(m.c, 0, 1e15, 0), s: clock() }));
      if (!ws.player) return greet(ws, m);
      if (Object.hasOwn(handlers, m.t)) handlers[m.t](ws.player, m);
    });
    ws.on('close', () => { if (ws.player) lost(ws.player); });
  });

  const tick = setInterval(() => {
    for (const room of rooms.values()) {
      const fresh = room.slots.filter((s) => s.fresh);
      if (fresh.length === 0) continue;
      for (const p of room.players.values()) {
        if (!p.ws || !p.racing || p.ws.bufferedAmount > 60000) continue;      // a slow line gets the next bundle instead
        const parts = fresh.filter((s) => s.owner !== p.id).map((s) => s.state);
        if (parts.length) p.ws.send(Buffer.concat(parts));
      }
      for (const s of fresh) s.fresh = false;
    }
  }, TICK);
  const watch = setInterval(() => {
    for (const ws of wss.clients) {
      ws.budget = Math.min(200, ws.budget + 80);
      const quiet = Date.now() - ws.heard;
      const racing = ws.player?.racing && ws.player.ready;      // while a phone loads the track it says nothing
      if (quiet > (racing ? cfg.quietRace : cfg.quietRoom)) ws.terminate();
    }
  }, 1000);

  return new Promise((done) => {
    web.listen(port, '0.0.0.0', () => done({
      port: web.address().port, rooms,
      stop() {
        clearInterval(tick);
        clearInterval(watch);
        for (const r of rooms.values()) {
          clearTimeout(r.wait);
          clearTimeout(r.late);
          for (const p of r.players.values()) clearTimeout(p.gone);
        }
        for (const ws of wss.clients) { ws.player = null; ws.terminate(); }
        wss.close();
        web.close();
      },
    }));
  });
}

module.exports = { start, VERSION, RECORD };

if (require.main === module) {
  start(Number(process.env.PORT) || 8080).then(({ port }) => {
    console.log(`Tarmac Apex server ${VERSION} is running.`);
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list) if (a.family === 'IPv4' && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address)) console.log(`On this Wi-Fi the address is ${a.address}:${port}`);
    }
  });
}
