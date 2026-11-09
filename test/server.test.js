'use strict';

// End-to-end test of the game server over real WebSockets (the protocol public/net.js speaks).
// By default it starts server.js on a spare port. TEST_URL runs the same checks against a server
// that's already running, e.g. the Cloudflare version:
//   npx wrangler@4 dev        then   TEST_URL=http://127.0.0.1:8787 npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const PORT = 3997;
let BASE = process.env.TEST_URL || `http://127.0.0.1:${PORT}`;
let server = null;

class Client {
  constructor(token = crypto.randomBytes(16).toString('hex')) {
    this.token = token;
    this.state = undefined;
    this.notice = null;
    this.fatal = null;
    this.acks = new Map();
    this.nextId = 1;
    this.waiters = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws?token=${this.token}`);
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
      this.ws.on('message', (data) => {
        const text = String(data);
        if (text === 'pong') { this.pong = true; this.waiters = this.waiters.filter((w) => !w()); return; }
        const msg = JSON.parse(text);
        if (msg.ack != null) { this.acks.get(msg.ack)?.(msg.d); this.acks.delete(msg.ack); return; }
        if (msg.e === 'state') { this.state = msg.a[0]; this.notice = msg.a[1] ?? null; }
        if (msg.e === 'fatal') this.fatal = msg.a[0];
        this.waiters = this.waiters.filter((w) => !w());
      });
    });
  }

  send(event, payload = {}) {
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.acks.set(id, resolve);
      this.ws.send(JSON.stringify({ e: event, d: payload, id }));
    });
  }

  until(check, what, ms = 8000) {
    if (check()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for: ${what}`)), ms);
      this.waiters.push(() => { if (!check()) return false; clearTimeout(timer); resolve(); return true; });
    });
  }

  close() { this.ws.close(); }
}

test.before(async () => {
  if (process.env.TEST_URL) return;
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve) => server.stdout.once('data', resolve));
});

test.after(() => server?.kill());

test('health check answers', async () => {
  const res = await fetch(`${BASE}/healthz`);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
});

test('an invalid token is turned away', async () => {
  const c = new Client('not-a-token');
  await c.open();
  await c.until(() => c.fatal, 'fatal message');
  assert.match(c.fatal, /Invalid session/);
});

test('a full game flow over WebSockets', async () => {
  const host = new Client();
  const guest = new Client();
  await host.open();
  await host.until(() => host.state === null, 'home screen');

  // keep-alive ping
  host.ws.send('ping');
  await host.until(() => host.pong, 'pong');

  // create + join
  assert.deepEqual(await host.send('room:create', { name: 'Asha' }), { ok: true });
  await host.until(() => host.state?.phase === 'lobby', 'host in lobby');
  const code = host.state.code;
  assert.match(code, /^[A-Z]{4}$/);

  await guest.open();
  assert.deepEqual(await guest.send('room:join', { code, name: 'Bilal' }), { ok: true });
  await host.until(() => host.state.players.length === 2, 'host sees guest');

  // errors come back in the reply, not as crashes
  const bad = await guest.send('game:start');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /host/i);
  const unknown = await guest.send('nope:nope');
  assert.equal(unknown.ok, false);

  // no secret tokens in anything players receive
  assert.ok(!JSON.stringify(host.state).includes(host.token));
  assert.ok(!JSON.stringify(host.state).includes(guest.token));

  // start: 2 people + 2 bots, everyone sees only their own cards
  assert.deepEqual(await host.send('game:start'), { ok: true });
  await host.until(() => host.state.phase === 'playing', 'game started');
  await guest.until(() => guest.state?.phase === 'playing', 'guest sees game');
  assert.equal(host.state.players.length, 4);
  assert.equal(host.state.players.filter((p) => p.bot).length, 2);
  assert.equal(host.state.round.yourHand.length > 0, true);
  assert.equal(host.state.round.revealedHands, null); // other hands stay hidden mid-round

  // play: whoever's turn it is passes their first passable card; bots move on their own
  const players = [host, guest];
  const startPasses = host.state.round.passCount;
  const autoplay = setInterval(async () => {
    for (const p of players) {
      const r = p.state?.round;
      if (!r || p.state.phase !== 'playing' || r.turnPlayerId !== p.state.youId) continue;
      if (p.busy === r.passCount) continue;
      p.busy = r.passCount;
      const card = r.yourHand.find((c) => c.id !== r.lockedCardId);
      if (card) await p.send('game:pass', { cardId: card.id });
    }
  }, 50);
  try {
    await host.until(() => host.state.phase !== 'playing' || host.state.round.passCount >= startPasses + 8, '8 passes', 30000);
  } finally {
    clearInterval(autoplay);
  }

  // reconnect: the guest's phone drops and comes back with the same token, and gets the game back
  guest.close();
  await host.until(() => host.state.players.some((p) => p.name === 'Bilal' && !p.connected), 'guest shown offline');
  const guest2 = new Client(guest.token);
  await guest2.open();
  await guest2.until(() => guest2.state?.code === code, 'guest resumed');
  await host.until(() => host.state.players.find((p) => p.name === 'Bilal').connected, 'guest shown online');

  // back to the lobby, then everyone leaves and the room is gone
  assert.deepEqual(await host.send('game:toLobby'), { ok: true });
  await host.until(() => host.state.phase === 'lobby', 'back in lobby');
  assert.equal(host.state.players.filter((p) => p.bot).length, 0);
  await guest2.send('room:leave');
  await guest2.until(() => guest2.state === null, 'guest home');
  await host.send('room:leave');
  await host.until(() => host.state === null, 'host home');
  const late = new Client();
  await late.open();
  const gone = await late.send('room:join', { code, name: 'Late' });
  assert.equal(gone.ok, false);

  for (const c of [host, guest2, late]) c.close();
});
