'use strict';

// A tiny stand-in for the Socket.IO client, over a plain WebSocket at /ws, so the same game runs on
// the Node server and on Cloudflare (where Socket.IO can't run). It supports exactly what client.js
// uses:
//   const socket = io({ auth: { token } });
//   socket.connected, socket.connect(), socket.on(event, fn)
//   socket.timeout(ms).emit(event, payload, (err, reply) => {})
//   events: 'connect', 'disconnect', 'connect_error', plus the server's events ('state', 'fatal')
// Wire format: client → server {e, d, id}; server → client {e, a: [args]} or {ack: id, d: reply}.
// It reconnects by itself and sends "ping" every 20 s so the server knows the phone is still there.

window.io = function io(opts) {
  const token = opts && opts.auth && opts.auth.token;
  const handlers = {};
  const pending = new Map(); // ack id -> { done, timer }
  let ws = null;
  let nextId = 1;
  let retries = 0;
  let retryTimer = null;
  let fatal = false;

  const fire = (event, args) => (handlers[event] || []).forEach((fn) => fn(...args));
  const url = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?token=${encodeURIComponent(token)}`;

  function open() {
    clearTimeout(retryTimer);
    if (ws || fatal) return;
    const sock = new WebSocket(url());
    ws = sock;
    let opened = false;
    sock.onopen = () => {
      opened = true;
      retries = 0;
      socket.connected = true;
      fire('connect', []);
    };
    sock.onmessage = (e) => {
      if (e.data === 'pong') return;
      let msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.ack != null) {
        const p = pending.get(msg.ack);
        if (p) { pending.delete(msg.ack); clearTimeout(p.timer); p.done(null, msg.d); }
        return;
      }
      if (msg.e === 'fatal') fatal = true;
      fire(msg.e, msg.a || []);
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      const wasConnected = socket.connected;
      socket.connected = false;
      // replies that can no longer arrive
      for (const [id, p] of pending) { clearTimeout(p.timer); p.done(new Error('disconnected')); pending.delete(id); }
      if (wasConnected) fire('disconnect', []);
      else if (!opened) fire('connect_error', [new Error('could not connect')]);
      if (!fatal) retryTimer = setTimeout(open, Math.min(500 * 2 ** retries++, 5000));
    };
  }

  function emit(timeoutMs, event, payload, done) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (done) done(new Error('not connected'));
      return;
    }
    const msg = { e: event, d: payload };
    if (done) {
      const id = nextId++;
      msg.id = id;
      const timer = setTimeout(() => { pending.delete(id); done(new Error('timeout')); }, timeoutMs);
      pending.set(id, { done, timer });
    }
    ws.send(JSON.stringify(msg));
  }

  const socket = {
    connected: false,
    on(event, fn) { (handlers[event] = handlers[event] || []).push(fn); return socket; },
    connect() { retries = 0; open(); return socket; },
    emit(event, payload, done) { emit(10000, event, payload, done); return socket; },
    timeout(ms) { return { emit: (event, payload, done) => emit(ms, event, payload, done) }; },
  };

  setInterval(() => { if (ws && ws.readyState === WebSocket.OPEN) ws.send('ping'); }, 20000);
  // A phone that comes back from the background reconnects straight away instead of waiting for the retry.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !ws) socket.connect();
  });

  open();
  return socket;
};
