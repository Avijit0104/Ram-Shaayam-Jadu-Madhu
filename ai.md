# ai.md — Ram-Shaayam-Jadu-Madhu (RSJM)

> Handoff note for AI agents (Claude Code, Google Antigravity, Gemini CLI, etc.).
> Read this first, then [CLAUDE.md](CLAUDE.md) for the deep technical detail, then [README.md](README.md) for the player-facing rules.
> The owner is **Avijit Bose** (GitHub `Avijit0104`, `avibose000@gmail.com`). Also read `C:\claude_work\SKILLS-AND-RULES.md` for how the owner likes to work.

## What this is

RSJM ("Ram-Shaayam-Jadu-Madhu") is a real-time **multiplayer card-passing game** for 1–6 people (bots fill empty seats up to 4), played in the browser, mainly on Android phones. One of the owner's "Friend's Night" party games, made to play with friends for free.

- **Live:** https://rsjm.avibose000.workers.dev (Cloudflare Workers, the advertised link)
- **Backup live:** https://ram-shaayam-jadu-madhu.onrender.com (Render free; still works, no longer advertised)
- **GitHub:** `Avijit0104/Ram-Shaayam-Jadu-Madhu` (push to `main` auto-deploys to both)

## Status

Finished and playable. Runs on both Cloudflare Workers (primary) and Render (backup) from the same codebase. Listed on the Friend's Night hub.

## Stack & how to run

Plain Node.js + `ws`, no build step, no framework. Frontend is vanilla HTML/CSS/JS served statically.

```bash
npm install
npm start      # server on $PORT (default 3000)
npm run dev    # node --watch
npm test       # node:test, auto-discovers test/*.test.js
npx wrangler@4 dev   # run the Cloudflare Worker version locally
```

## Architecture (one-paragraph map)

- `src/game.js` — pure round logic (deal, pass, win check). No I/O.
- `src/bots.js` — bot names + greedy card choice.
- `src/rooms.js` — `RoomStore`, the in-memory state machine (lobby → playing → roundOver), host actions, and **`viewFor(room, playerId)`** which builds each player's **personalized** view. **Any new state sent to clients MUST go through `viewFor`** so hidden cards don't leak (a test enforces no token leaks).
- `src/hub.js` — transport-agnostic connection logic shared by both servers; handles events, broadcasts per-player state, arms turn/vote timers.
- `server.js` — Node server (Express static + `ws` at `/ws?token=…`).
- `worker.mjs` + `wrangler.jsonc` — the Cloudflare version: one Durable Object (`Game`, named `rsjm`) runs every room with the **unchanged** `src/rooms.js`/`src/hub.js`, persists rooms to SQLite so they survive deploys/restarts, and uses WebSocket Hibernation to sleep when idle.
- `public/net.js` — a tiny home-made stand-in for the Socket.IO client over a plain WebSocket (Socket.IO was dropped 2026-11-09 because it can't run on Cloudflare).
- `public/client.js` — single-file vanilla client; re-renders the whole screen from each `state`, diffs views in `effects()` to play synthesized Web Audio sounds and card animations.

## Key rules as implemented

4 cards per name, 4 dealt per player. Base names Ram/Shaayam/Jadu/Madhu; for 5–6 players the host types extra unique names in the lobby. Sequential passing; you may not pass the card you just received. You win when you **receive** a 4-of-a-kind. Turn timer 30 s (bots 1.2–2 s). Reshuffle votes (manual after 60 passes; automatic "blocking" detection). Full detail in CLAUDE.md.

## Hard rules from the owner

- **Every screen must show "Created by Avijit Bose"** — the fixed `footer.credit` in `public/index.html`. Never remove it.
- Everything free (hosting, fonts, sounds). Sounds are synthesized; no asset licences.
- Keep CLAUDE.md and README.md in sync when rules/screens/hosting change.

## Gotchas

- Hidden information leaks are the #1 risk — route all client state through `viewFor`.
- On Render, rooms are in memory only and a redeploy drops them; the free plan sleeps after ~15 min idle (first request ~1 min). Cloudflare has no cold start and persists rooms.
- Effects/animations run only on state change, never inside render functions, or they replay every re-render.

## Sensible next steps

Nothing outstanding. If extending: new client state → `viewFor`; new timing rule → `rooms.js` (injectable `now`/`rng` for tests) + a test; keep both server entry points working.

- **Friend's Night hub hooks (2026-12-12):** `/live` returns `{"rooms":n,"players":m}` (people connected; bots excluded) with `Access-Control-Allow-Origin: *`, cached 15 s per Worker instance; the hub shows "🔥 N people playing now". On load the client reads `#name=…` (set by the hub, never sent to a server) into its saved-name key, then removes it from the address bar. Keep both in Node and Cloudflare entry points.
- **Open rooms (2026-12-15):** the host's lobby switch "🌍 Let anyone join" (`room:open {open}`, host only, lobby only; `room.open`, off for every new room, kept when the host changes; others see a "🌍 Open to anyone" badge) lists the room in `/live`'s new `open` array: `[{room, host, players, max}]` from `RoomStore.openRooms()` — open rooms still in the lobby, with a free seat (humans < 6) and someone connected, newest first, at most 8. The hub links to `?room=CODE`, which pre-fills the join code.
