// RSJM on Cloudflare (free plan). The Worker serves public/ and sends /ws to one Durable Object that
// runs every room with the unchanged src/rooms.js and the same connection logic as server.js (src/hub.js).
//
// What's different from the Node server:
// - The object sleeps ("hibernates") whenever nothing is going on, e.g. everyone sitting in a lobby, and
//   wakes up for the next message. Memory is lost when it sleeps or restarts, so every room is saved to
//   the object's storage after each change and everything is loaded back when it wakes. A game in
//   progress always has a turn timer, so the object stays awake while people are playing.
// - Rooms survive deploys and restarts. After one, players' phones reconnect and carry on.
// - Phones send "ping" every 20 s and Cloudflare answers "pong" without waking the object. A connection
//   with no ping for STALE_MS counts as gone (the Node server pings phones itself instead).
import { DurableObject } from 'cloudflare:workers';
import roomsModule from './src/rooms.js';
import hubModule from './src/hub.js';

const { RoomStore } = roomsModule;
const { createHub } = hubModule;

const MAX_MESSAGE = 4096;
// No ping for this long = the phone went away. Generous, because browsers slow background tabs'
// timers down to about once a minute.
const STALE_MS = 150_000;
const SWEEP_EVERY_MS = 10 * 60_000;

// /live: how many rooms and people are playing right now, plus the waiting rooms whose host chose
// "Let anyone join" (`open`), for the Friend's Night hub's cards (any site may read it). Kept for 15 s per Worker instance so the hub's once-a-minute checks rarely wake the game object.
const LIVE_HEADERS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
let liveCache = { at: 0, body: null };

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/healthz') return new Response('ok', { headers: { 'Cache-Control': 'no-store' } });
    if (pathname === '/live') {
      if (!liveCache.body || Date.now() - liveCache.at > 15_000) {
        const stub = env.GAME.get(env.GAME.idFromName('rsjm'), { locationHint: 'apac' });
        liveCache = { at: Date.now(), body: await (await stub.fetch(new Request(new URL('/live', request.url)))).text() };
      }
      return new Response(liveCache.body, { headers: LIVE_HEADERS });
    }
    if (pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      // One object runs every room. It's created near the first player (asia-pacific hint) and stays there.
      const stub = env.GAME.get(env.GAME.idFromName('rsjm'), { locationHint: 'apac' });
      return stub.fetch(request);
    }
    return new Response('Not found', { status: 404 }); // files in public/ are served before this runs
  },
};

// Rooms with at least one person connected, and how many people are connected (bots don't count).
function liveCounts(store) {
  let rooms = 0, players = 0;
  for (const room of store.rooms.values()) {
    const online = room.players.filter((p) => !p.bot && p.connected).length;
    if (online) { rooms++; players += online; }
  }
  return { rooms, players };
}

export class Game extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.store = new RoomStore();
    this.saved = new Map(); // room code -> JSON last written to storage
    this.hub = createHub({
      store: this.store,
      emit: (token, event, ...args) => {
        const text = JSON.stringify({ e: event, a: args });
        for (const ws of this.socketsOf(token)) {
          try { ws.send(text); } catch { /* closing */ }
        }
      },
      // Turn and vote timers (bot moves, auto-passes, vote deadlines) change rooms too: save after each.
      setTimer: (fn, ms) => setTimeout(() => {
        this.reap();
        fn();
        this.save();
      }, ms),
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // Load every saved room before handling anything.
    ctx.blockConcurrencyWhile(async () => {
      const rows = await ctx.storage.list({ prefix: 'room:' });
      const live = new Set(this.openSockets().map((ws) => this.tokenOf(ws)));
      for (const [key, room] of rows) {
        this.saved.set(room.code, JSON.stringify(room));
        // A sleep keeps connections open, a restart closes them: whoever has no connection now is offline.
        for (const p of room.players) {
          if (p.bot) continue;
          const online = live.has(p.token);
          if (p.connected && !online) { p.connected = false; p.offlineSince = Date.now(); }
          if (!p.connected && online) { p.connected = true; p.offlineSince = null; }
          this.store.tokens.set(p.token, room.code);
        }
        this.store.rooms.set(room.code, room);
        if (key !== `room:${room.code}`) await ctx.storage.delete(key);
      }
      this.hub.resumeTimers();
      this.save();
    });
  }

  // ---------- connections ----------

  async fetch(request) {
    if (new URL(request.url).pathname === '/live') {
      this.reap();
      return Response.json({ ...liveCounts(this.store), open: this.store.openRooms() });
    }
    const token = new URL(request.url).searchParams.get('token');
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    if (!this.hub.validToken(token)) {
      server.send(JSON.stringify({ e: 'fatal', a: ['Invalid session. Reload the page.'] }));
      server.close(1008, 'Invalid session');
      return new Response(null, { status: 101, webSocket: client });
    }
    server.serializeAttachment({ token, since: Date.now() });
    this.reap();
    this.hub.connected(token);
    this.save();
    return new Response(null, { status: 101, webSocket: client });
  }

  tokenOf(ws) {
    return (ws.deserializeAttachment() || {}).token || null;
  }

  openSockets() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN && this.tokenOf(ws));
  }

  socketsOf(token) {
    return this.openSockets().filter((ws) => this.tokenOf(ws) === token);
  }

  alive(ws) {
    const pinged = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
    const since = (ws.deserializeAttachment() || {}).since ?? 0;
    return Date.now() - Math.max(pinged, since) < STALE_MS;
  }

  // Close connections from phones that vanished without saying goodbye; tokens left with no connection go offline.
  reap() {
    const gone = new Set();
    for (const ws of this.openSockets()) {
      if (this.alive(ws)) continue;
      const token = this.tokenOf(ws);
      ws.serializeAttachment({ token: null });
      try { ws.close(1001, 'Gone quiet'); } catch {}
      gone.add(token);
    }
    for (const token of gone) if (this.socketsOf(token).length === 0) this.hub.disconnected(token);
  }

  async webSocketMessage(ws, data) {
    const token = this.tokenOf(ws);
    if (!token || typeof data !== 'string' || data.length > MAX_MESSAGE) return;
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg.e !== 'string') return;
    this.reap();
    const reply = this.hub.message(token, msg.e, msg.d);
    if (msg.id != null) {
      try { ws.send(JSON.stringify({ ack: msg.id, d: reply })); } catch {}
    }
    this.save();
  }

  async webSocketClose(ws) {
    const token = this.tokenOf(ws);
    if (!token) return;
    ws.serializeAttachment({ token: null });
    if (this.socketsOf(token).length === 0) this.hub.disconnected(token);
    this.save();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }

  // ---------- storage ----------

  // Write every room that changed since the last save and delete rooms that are gone.
  // (Writes are confirmed before any reply leaves the object, so nothing is lost on a crash.)
  save() {
    for (const [code, room] of this.store.rooms) {
      const json = JSON.stringify(room);
      if (this.saved.get(code) === json) continue;
      this.saved.set(code, json);
      this.ctx.storage.put(`room:${code}`, room);
    }
    for (const code of this.saved.keys()) {
      if (this.store.rooms.has(code)) continue;
      this.saved.delete(code);
      this.ctx.storage.delete(`room:${code}`);
    }
    if (this.store.rooms.size) this.ensureSweep();
  }

  async ensureSweep() {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }

  // Every 10 minutes while rooms exist: forget rooms that have been empty and quiet for 2 hours
  // (same rule as the Node server).
  async alarm() {
    this.reap();
    this.store.sweep();
    this.save();
    if (this.store.rooms.size) await this.ctx.storage.setAlarm(Date.now() + SWEEP_EVERY_MS);
  }
}
