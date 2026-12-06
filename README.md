# Signal Matrix

A minimalist daily optical logic puzzle game with a Node + SQLite backend, daily performance comparison charts, a `9×9` Mega Circuit mode, and a shareable Custom Level Editor.

## Features
- **Daily Matrix (`6×6`)**: Same deterministic daily puzzle for everyone, gated behind a **Start** lock so timers begin fairly, plus persistent streaks and **How You Compare Today** distribution charts.
- **Practice & Mega `9×9`**: Unlimited deterministic boards across `Easy 5×5`, `Medium 6×6`, `Hard 7×7`, and `Mega 9×9` (5 goals), with manual timer & **Reset** controls.
- **Custom Level Editor**: 3-step builder with test-play verification (`Tested & Solvable`) and short `?c=<id>` share links stored in SQLite (with `?level=...` URL fallback).
- **Light & Dark Themes**: Minimalist editorial palette with instant theme switching and Web Audio sound effects.

## Scoring & Hints
- **100-Point Star/Bolt Tiers**: `60` pts for solving + `20` pts On Par + `20` pts Bonus Star (`⚡⚡⚡` for `100` pts).
- **Hint Cooldown & Penalties**: Hints unlock after **20 seconds** (with a 20-second cooldown between hints), skip mine-tripping steps, deduct **−15 pts per hint**, and cap your maximum bolts (`1` hint → max `⚡⚡`, `2+` hints → max `⚡`).

## Daily Mode Integrity & Policy
- **Canonical UTC Schedule**: Daily puzzles (`daily-YYYY-MM-DD`), sequential `#N` numbers, saved sessions, and community comparisons use UTC (`2026-01-01` onward) so every player gets the exact same board regardless of timezone or DST shifts, and open/backgrounded tabs roll over automatically at UTC midnight.
- **Authoritative Server Timing & Hints**: Daily solves require an active server session (`/api/daily/:dateKey/start`), measure solve duration authoritatively from session `startedAt` (rejecting submissions arriving in under `3s` and ignoring forged shorter client times), and track Daily hints server-side via `POST /api/daily/:dateKey/hint` with an enforced `20s` cooldown.
- **Date Bounds (Past vs Future Policy)**: Future dates (and pre-`2026-01-01` dates) are rejected with HTTP `400` on all Daily endpoints (`GET`, `community`, `start`, `progress`, `hint`, `submit`). Active play and submissions are restricted to the current canonical UTC day (past-date submissions are closed to prevent streak backfilling and post-hoc community distortion, while historical `GET` stats/community lookups remain readable).

## Runtime Requirements
- **Node.js `24.x`** (declared in `package.json` `engines.node` and `.nvmrc`; `Node 22.18+` or `24+` supports unflagged native TypeScript stripping for `src/game/*.ts` and built-in `node:sqlite` for local development).
- **Database**: Uses embedded SQLite (`data/signal-matrix.db`) locally by default, and **Turso (`@libsql/client/web`)** automatically when `TURSO_DATABASE_URL` (+ `TURSO_AUTH_TOKEN`) is set.

## Deploy for Free (Vercel Hobby + Turso)
1. Create a free SQLite database on [Turso](https://turso.tech/) and copy its `TURSO_DATABASE_URL` (`https://...` or `libsql://...`) and `TURSO_AUTH_TOKEN`.
2. Push this repo to GitHub and import it in [Vercel](https://vercel.com/new) (Hobby plan, `\$0`).
3. Set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in Vercel **Project Settings → Environment Variables**.
   - *(Optional)* Set `ADMIN_TOKEN` to a strong random secret to unlock the `/admin` dashboard (`GET /api/admin/analytics`) for country-level traffic & endpoint analytics.
4. Vercel uses `vercel.json` (`npm run build` + `dist/` static frontend + `api/index.ts` serverless router) and provisions Node `24.x` automatically.

## Quick Start

```bash
npm install
```

Run the backend API server and Vite frontend together in development:

```bash
# Terminal 1 — SQLite API server (port 3001)
npm run server

# Terminal 2 — Vite dev server (port 5173, proxies /api to 3001)
npm run dev
```

Or build and run the unified production server on port `3001`:

```bash
npm start
```

## Testing

```bash
npm test
```

Runs Vitest unit/generator tests (`src/game/engine.test.ts`) and Node SQLite API integration tests (`server/server.test.mjs`).
