'use strict';

// Node server: serves public/ and runs the game over plain WebSockets at /ws.
// The game logic lives in src/rooms.js and the connection logic in src/hub.js, which
// worker.mjs (the Cloudflare version) shares.

const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const { RoomStore } = require('./src/rooms');
const { createHub } = require('./src/hub');

const PORT = process.env.PORT || 3000;
const MAX_MESSAGE = 4096;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/healthz', (req, res) => res.send('ok'));
// how many rooms and people are playing right now, and the waiting rooms whose host chose
// "Let anyone join" (read by the Friend's Night hub, from any site)
app.get('/live', (req, res) => {
  let rooms = 0, players = 0;
  for (const room of store.rooms.values()) {
    const online = room.players.filter((p) => !p.bot && p.connected).length;
    if (online) { rooms++; players += online; }
  }
  res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }).json({ rooms, players, open: store.openRooms() });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE });
const store = new RoomStore();
const sockets = new Map(); // token -> Set of open sockets (a player's tabs share one view)

const send = (ws, msg) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg)); };

const hub = createHub({
  store,
  emit: (token, event, ...args) => {
    for (const ws of sockets.get(token) || []) send(ws, { e: event, a: args });
  },
});

wss.on('connection', (ws, req) => {
  const token = new URL(req.url, 'http://localhost').searchParams.get('token');
  if (!hub.validToken(token)) {
    send(ws, { e: 'fatal', a: ['Invalid session. Reload the page.'] });
    ws.close();
    return;
  }
  if (!sockets.has(token)) sockets.set(token, new Set());
  sockets.get(token).add(ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  hub.connected(token);

  ws.on('message', (data) => {
    const text = String(data);
    if (text === 'ping') return ws.send('pong'); // keep-alive from public/net.js
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg.e !== 'string') return;
    const reply = hub.message(token, msg.e, msg.d);
    if (msg.id != null) send(ws, { ack: msg.id, d: reply });
  });

  ws.on('close', () => {
    const set = sockets.get(token);
    if (!set) return;
    set.delete(ws);
    if (set.size > 0) return;
    sockets.delete(token);
    hub.disconnected(token);
  });
});

// Drop connections from phones that went away without saying goodbye (checked every 15 s).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000).unref();

setInterval(() => store.sweep(), 10 * 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`RSJM listening on http://localhost:${PORT}`);
});
