'use strict';

// The game server's connection logic, shared by the Node server (server.js, over `ws`) and the
// Cloudflare version (worker.mjs, a Durable Object). It knows nothing about sockets: the transport
// tells it when a player's token connects, sends an event, or loses its last connection, and gives
// it a way to send events to every connection of a token.
//
// Wire format (see public/net.js): client → server {e, d, id}; server → client {e, a: [args]} for
// events and {ack: id, d: {ok, error}} as the reply to a client event.

const { GameError } = require('./game');

const TOKEN_RE = /^[a-f0-9]{32,64}$/;

function createHub({ store, emit, setTimer = setTimeout, clearTimer = clearTimeout, log = console.error }) {
  const channelTimers = { turn: new Map(), vote: new Map() }; // room code -> timer

  function broadcast(room) {
    if (!room) return;
    for (const p of room.players) {
      if (!p.bot) emit(p.token, 'state', store.viewFor(room, p.id));
    }
    scheduleTurn(room);
    scheduleVote(room);
  }

  function arm(kind, room, ticket, dueAt, fire) {
    const timers = channelTimers[kind];
    clearTimer(timers.get(room.code));
    timers.delete(room.code);
    if (!ticket) return;
    const timer = setTimer(() => {
      timers.delete(ticket.code);
      fire(ticket);
    }, Math.max(0, dueAt - Date.now()));
    timers.set(room.code, timer);
  }

  function scheduleVote(room) {
    const ticket = store.pendingVote(room);
    arm('vote', room, ticket, ticket && ticket.endsAt, (t) => {
      const updated = store.expireVote(t);
      if (updated) broadcast(updated);
      else if (store.rooms.has(t.code)) scheduleVote(store.rooms.get(t.code));
    });
  }

  function scheduleTurn(room) {
    const ticket = store.pendingTurn(room);
    arm('turn', room, ticket, ticket && ticket.dueAt, (t) => {
      const updated = store.autoPass(t);
      if (updated) broadcast(updated);
      else if (store.rooms.has(t.code)) scheduleTurn(store.rooms.get(t.code));
    });
  }

  function sendHome(token, notice) {
    emit(token, 'state', null, notice || null);
  }

  const handlers = {
    'room:create': (token, { name }) => {
      const previous = store.roomForToken(token);
      const room = store.createRoom(token, name);
      if (previous && previous !== room) broadcast(store.rooms.get(previous.code));
      broadcast(room);
    },
    'room:join': (token, { code, name }) => {
      const previous = store.roomForToken(token);
      const room = store.joinRoom(token, code, name);
      if (previous && previous !== room) broadcast(store.rooms.get(previous.code));
      broadcast(room);
    },
    'room:leave': (token) => {
      broadcast(store.leave(token));
      sendHome(token);
    },
    'room:kick': (token, { playerId }) => {
      const { room, kickedToken } = store.kick(token, playerId);
      broadcast(room);
      sendHome(kickedToken, 'The host removed you from the room');
    },
    'room:extraNames': (token, { names }) => broadcast(store.setExtraNames(token, names)),
    'room:open': (token, { open }) => broadcast(store.setOpen(token, open)),
    'game:start': (token) => broadcast(store.startGame(token)),
    'game:pass': (token, { cardId }) => broadcast(store.pass(token, cardId)),
    'game:nextRound': (token) => broadcast(store.nextRound(token)),
    'game:toLobby': (token) => broadcast(store.toLobby(token)),
    'vote:start': (token) => broadcast(store.requestReshuffle(token)),
    'vote:cast': (token, { yes }) => broadcast(store.castVote(token, yes)),
  };

  return {
    validToken: (token) => typeof token === 'string' && TOKEN_RE.test(token),

    // A connection for this token opened (a new tab, a reconnect, a phone waking up): resume its seat.
    connected(token) {
      const resumed = store.setConnected(token, true);
      if (resumed) broadcast(resumed);
      else emit(token, 'state', null, null);
    },

    // The token's last connection closed.
    disconnected(token) {
      broadcast(store.setConnected(token, false));
    },

    // A client event. Returns the reply for the client's ack.
    message(token, event, payload) {
      const fn = handlers[event];
      if (!fn) return { ok: false, error: 'Unknown action' };
      try {
        fn(token, payload && typeof payload === 'object' ? payload : {});
        return { ok: true };
      } catch (err) {
        if (err instanceof GameError) return { ok: false, error: err.message };
        log(`[${event}]`, err);
        return { ok: false, error: 'Something went wrong' };
      }
    },

    // After a restart: re-arm the turn and vote timers of every room.
    resumeTimers() {
      for (const room of store.rooms.values()) {
        scheduleTurn(room);
        scheduleVote(room);
      }
    },

    broadcast,
  };
}

module.exports = { createHub };
