import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createClient } from '@libsql/client/web';
import {
  MIN_PLAUSIBLE_SOLVE_MS,
  calculatePuzzleScore,
  computeLiveDailyElapsedSec,
  computeLiveHintCooldownSec,
  getCanonicalDateKey,
  getDailyPuzzleForDateKey,
  getPreviousDateKey,
  parseAndSanitizePlacements,
  validateDailyDateKey,
  validateDailyPlacements,
} from '../src/game/dailyCore.ts';
import { normalizeCustomPuzzle } from '../src/game/customLevel.ts';
import { pickSafeNextHint } from '../src/game/hints.ts';

/** Error thrown when client input violates Daily rules, board bounds, or payload validation. */
export class ValidationError extends Error {}

/** Player ID the router assigns to requests without an `X-Player-Id`; never given a Daily session. */
export const ANONYMOUS_PLAYER_ID = 'anonymous';

/**
 * Once a day has this many real (non-seed) solvers, the synthetic baseline cohort is dropped
 * from comparisons so the chart reflects only real players.
 */
export const SEED_PHASE_OUT_REAL_PLAYERS = 30;

/** API request logs older than this are pruned (at most once per UTC day per server instance). */
export const API_LOG_RETENTION_DAYS = 180;

/**
 * Time buckets (in seconds) used for the Daily Solve Time Distribution graph.
 * Keeping bucket boundaries identical between server aggregation and UI labels ensures consistency.
 */
export const TIME_BUCKETS = [
  { id: 'u20', label: '<20s', min: 0, max: 19 },
  { id: '20_40', label: '20–40s', min: 20, max: 39 },
  { id: '40_60', label: '40–60s', min: 40, max: 59 },
  { id: '1_2m', label: '1–2m', min: 60, max: 119 },
  { id: '2_3m', label: '2–3m', min: 120, max: 179 },
  { id: '3m_plus', label: '3m+', min: 180, max: Number.POSITIVE_INFINITY },
];

/** Deterministic 32-bit FNV-1a hash + Mulberry32 PRNG for seeding daily baseline cohorts. */
function createSeededRng(seedStr) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h || 1;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Wraps Node's built-in synchronous SQLite module behind our unified async DB interface. */
async function createLocalSqliteAdapter(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    raw.exec('PRAGMA journal_mode = WAL;');
  }

  return {
    kind: 'sqlite',
    async get(sql, ...args) {
      return raw.prepare(sql).get(...args) ?? null;
    },
    async all(sql, ...args) {
      return raw.prepare(sql).all(...args);
    },
    async run(sql, ...args) {
      const info = raw.prepare(sql).run(...args);
      return { changes: Number(info.changes ?? 0) };
    },
    async batch(statements) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        for (const st of statements) {
          raw.prepare(st.sql).run(...(st.args ?? []));
        }
        raw.exec('COMMIT');
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      raw.exec(sql);
    },
    close() {
      raw.close();
    },
  };
}

/** Wraps Turso `@libsql/client/web` (or an injected libSQL-compatible client) behind our unified async DB interface. */
export function createLibsqlAdapter(client) {
  return {
    kind: 'libsql',
    async get(sql, ...args) {
      const res = await client.execute({ sql, args });
      return res.rows[0] ?? null;
    },
    async all(sql, ...args) {
      const res = await client.execute({ sql, args });
      return res.rows;
    },
    async run(sql, ...args) {
      const res = await client.execute({ sql, args });
      return { changes: Number(res.rowsAffected ?? 0) };
    },
    async batch(statements) {
      await client.batch(
        statements.map((st) => ({ sql: st.sql, args: st.args ?? [] })),
        'write'
      );
    },
    async exec(sql) {
      await client.executeMultiple(sql);
    },
    close() {
      client.close?.();
    },
  };
}

async function initDatabaseSchema(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS daily_sessions (
      player_id TEXT NOT NULL,
      date_key TEXT NOT NULL,
      started_at INTEGER,
      last_hint_at INTEGER,
      placed_json TEXT NOT NULL DEFAULT '{}',
      hints_used INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      nodes_used INTEGER,
      elapsed_sec INTEGER NOT NULL DEFAULT 0,
      bonus_complete INTEGER NOT NULL DEFAULT 0,
      par_nodes INTEGER NOT NULL DEFAULT 4,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (player_id, date_key)
    );

    CREATE TABLE IF NOT EXISTS daily_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_key TEXT NOT NULL,
      player_id TEXT NOT NULL,
      elapsed_sec INTEGER NOT NULL,
      nodes_used INTEGER NOT NULL,
      par_nodes INTEGER NOT NULL,
      bonus_complete INTEGER NOT NULL DEFAULT 0,
      hints_used INTEGER NOT NULL DEFAULT 0,
      is_seed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(date_key, player_id)
    );

    CREATE TABLE IF NOT EXISTS custom_levels (
      short_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      plays INTEGER NOT NULL DEFAULT 0,
      solves INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_request_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      date_key TEXT NOT NULL,
      country TEXT NOT NULL,
      method TEXT NOT NULL,
      route_group TEXT NOT NULL,
      path TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      player_id_hash TEXT NOT NULL DEFAULT 'anonymous'
    );

    CREATE INDEX IF NOT EXISTS idx_api_logs_date_country
      ON api_request_logs (date_key, country);

    CREATE INDEX IF NOT EXISTS idx_api_logs_created_at
      ON api_request_logs (created_at DESC);
  `);

  // Safe schema migration for existing SQLite databases created prior to `last_hint_at`.
  const sessionCols = await db.all('PRAGMA table_info(daily_sessions)');
  if (!sessionCols.some((c) => c.name === 'last_hint_at')) {
    await db.exec('ALTER TABLE daily_sessions ADD COLUMN last_hint_at INTEGER;');
  }
}

/**
 * Opens and initializes the database adapter.
 * Uses Turso (`@libsql/client/web`) when `TURSO_DATABASE_URL` (or `options.url`) is provided,
 * otherwise falls back to local `node:sqlite` (`':memory:'` for tests or `data/signal-matrix.db`).
 */
export async function openDatabase(optionsOrPath = {}) {
  const opts =
    typeof optionsOrPath === 'string' ? { dbPath: optionsOrPath } : optionsOrPath || {};

  let adapter;
  if (opts.libsqlClient) {
    adapter = createLibsqlAdapter(opts.libsqlClient);
  } else {
    const tursoUrl = (opts.url ?? process.env.TURSO_DATABASE_URL ?? '').trim();
    if (tursoUrl && opts.dbPath !== ':memory:') {
      const authToken = (opts.authToken ?? process.env.TURSO_AUTH_TOKEN ?? '').trim() || undefined;
      const client = createClient({ url: tursoUrl, authToken });
      adapter = createLibsqlAdapter(client);
    } else {
      const resolvedPath =
        opts.dbPath || process.env.DB_PATH || path.resolve(process.cwd(), 'data', 'signal-matrix.db');
      adapter = await createLocalSqliteAdapter(resolvedPath);
    }
  }

  await initDatabaseSchema(adapter);
  return adapter;
}

/**
 * Validates Daily date bounds and constructs the canonical puzzle.
 * Policy:
 * - Future date keys and pre-epoch dates are rejected across all endpoints (`'read'` & `'mutate'`).
 * - Past dates are readable (`'read'`) for stats/community history, while play/submissions (`'mutate'`)
 *   are restricted strictly to the active canonical UTC date to prevent streak backfilling and post-hoc ranking drift.
 */
function getCanonicalDailyPuzzle(dateKey, nowMs = Date.now(), access = 'read') {
  const check = validateDailyDateKey(dateKey, nowMs, access);
  if (!check.ok) {
    throw new ValidationError(check.error);
  }
  return getDailyPuzzleForDateKey(dateKey);
}

/**
 * Ensures a realistic baseline cohort exists in `daily_submissions` for `dateKey`
 * so the daily comparison bell curve is meaningful even on a brand-new server.
 * Tagged with `is_seed = 1` so real user submissions blend seamlessly alongside it.
 */
export async function ensureCommunityBaseline(db, dateKey, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'read');
  const parNodes = puzzle.parNodes;

  const existing = await db.get(
    'SELECT COUNT(*) AS cnt FROM daily_submissions WHERE date_key = ?',
    dateKey
  );

  if (existing && Number(existing.cnt) >= 45) return;

  const rng = createSeededRng(`community-baseline:${dateKey}`);
  const nowIso = new Date().toISOString();
  const insertSql = `
    INSERT OR IGNORE INTO daily_submissions
      (date_key, player_id, elapsed_sec, nodes_used, par_nodes, bonus_complete, hints_used, is_seed, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
  `;

  // Box-Muller normal-ish distribution centered around ~52s with natural right skew
  const cohortSize = 64;
  const statements = [];
  for (let i = 0; i < cohortSize; i++) {
    const u1 = Math.max(0.0001, rng());
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const rawTime = Math.round(52 + z * 28 + (rng() < 0.2 ? rng() * 55 : 0));
    const elapsedSec = Math.max(11, Math.min(260, rawTime));

    const overParRoll = rng();
    const extraNodes = overParRoll < 0.54 ? 0 : overParRoll < 0.88 ? 1 : 2;
    const nodesUsed = Math.max(1, parNodes + extraNodes);
    const bonusComplete = rng() < 0.62 ? 1 : 0;
    const hintsUsed = rng() < 0.18 ? 1 : 0;

    statements.push({
      sql: insertSql,
      args: [
        dateKey,
        `seed-${dateKey}-${i}`,
        elapsedSec,
        nodesUsed,
        parNodes,
        bonusComplete,
        hintsUsed,
        nowIso,
      ],
    });
  }

  await db.batch(statements);
}

/** Stats for a viewer with no player profile (e.g. requests without an `X-Player-Id`). */
export function emptyPlayerStats() {
  return {
    played: 0,
    won: 0,
    currentStreak: 0,
    maxStreak: 0,
    optimalCount: 0,
    lastSolvedDate: null,
    history: {},
  };
}

/**
 * Computes a player's aggregated Daily stats and history from `daily_sessions`.
 * `won` counts solved days. `played` also counts days that were started but left unsolved
 * once that day is over (before `referenceDateKey`), so an in-progress puzzle today
 * doesn't count as a loss.
 */
export async function getPlayerStats(db, playerId, referenceDateKey = null, nowMs = Date.now()) {
  if (referenceDateKey !== null) {
    const check = validateDailyDateKey(referenceDateKey, nowMs, 'read');
    if (!check.ok) {
      throw new ValidationError(check.error);
    }
  }
  const unfinishedRow = await db.get(
    `SELECT COUNT(*) AS cnt
     FROM daily_sessions
     WHERE player_id = ? AND completed = 0 AND started_at IS NOT NULL
       AND (? IS NULL OR date_key < ?)`,
    playerId,
    referenceDateKey,
    referenceDateKey
  );
  const abandonedDays = Number(unfinishedRow?.cnt ?? 0);

  const rows = await db.all(
    `SELECT date_key, nodes_used, par_nodes, elapsed_sec, bonus_complete, hints_used
     FROM daily_sessions
     WHERE player_id = ? AND completed = 1
     ORDER BY date_key ASC`,
    playerId
  );

  const history = {};
  let optimalCount = 0;
  let currentStreak = 0;
  let maxStreak = 0;
  let lastSolvedDate = null;

  for (const row of rows) {
    const bonusComplete = Boolean(row.bonus_complete);
    const nodesUsed = Number(row.nodes_used ?? row.par_nodes);
    const parNodes = Number(row.par_nodes ?? 4);
    const hintsUsed = Number(row.hints_used ?? 0);

    const { score, bolts } = calculatePuzzleScore({
      nodesUsed,
      parNodes,
      bonusComplete,
      hintsUsed,
    });

    history[row.date_key] = {
      nodesUsed,
      parNodes,
      elapsedSec: Number(row.elapsed_sec ?? 0),
      bonusComplete,
      hintsUsed,
      score,
      bolts,
    };

    if (nodesUsed <= parNodes && bonusComplete && hintsUsed === 0) {
      optimalCount++;
    }

    if (lastSolvedDate && getPreviousDateKey(row.date_key) === lastSolvedDate) {
      currentStreak += 1;
    } else {
      currentStreak = 1;
    }
    maxStreak = Math.max(maxStreak, currentStreak);
    lastSolvedDate = row.date_key;
  }

  // Expire currentStreak to 0 if the player missed yesterday relative to referenceDateKey
  if (referenceDateKey && lastSolvedDate) {
    const yesterdayKey = getPreviousDateKey(referenceDateKey);
    if (lastSolvedDate !== referenceDateKey && lastSolvedDate !== yesterdayKey) {
      currentStreak = 0;
    }
  }

  return {
    played: rows.length + abandonedDays,
    won: rows.length,
    currentStreak,
    maxStreak,
    optimalCount,
    lastSolvedDate,
    history,
  };
}

function validateInProgressPlaced(puzzle, rawPlaced) {
  if (rawPlaced === undefined) return {};
  const result = parseAndSanitizePlacements(puzzle, rawPlaced);
  if (!result.ok) {
    throw new ValidationError(result.error);
  }
  return result.placed;
}

/** Fetches a player's session state for `dateKey` with authoritative elapsed & cooldown timings. */
export async function getDailySession(db, playerId, dateKey, nowMs = Date.now()) {
  const check = validateDailyDateKey(dateKey, nowMs, 'read');
  if (!check.ok) {
    throw new ValidationError(check.error);
  }
  const row = await db.get(
    'SELECT * FROM daily_sessions WHERE player_id = ? AND date_key = ?',
    playerId,
    dateKey
  );

  if (!row) return null;

  const startedAt = row.started_at ? Number(row.started_at) : null;
  const lastHintAt = row.last_hint_at ? Number(row.last_hint_at) : null;
  const completed = Boolean(row.completed);
  const elapsedSec =
    !completed && startedAt !== null
      ? computeLiveDailyElapsedSec(startedAt, nowMs)
      : Number(row.elapsed_sec ?? 0);
  const hintCooldownSec =
    !completed && startedAt !== null
      ? computeLiveHintCooldownSec(startedAt, lastHintAt, nowMs)
      : 20;

  return {
    dateKey: row.date_key,
    started: Boolean(startedAt),
    startedAt,
    lastHintAt,
    hintCooldownSec,
    serverNow: nowMs,
    placed: JSON.parse(row.placed_json || '{}'),
    hintsUsed: Number(row.hints_used ?? 0),
    completed,
    elapsedSec,
    nodesUsed: row.nodes_used !== null ? Number(row.nodes_used) : null,
    bonusComplete: Boolean(row.bonus_complete),
  };
}

/** Starts (or idempotently retrieves) a player's Daily Challenge session timestamp. */
export async function startDailySession(db, playerId, dateKey, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'mutate');
  const canonicalPar = puzzle.parNodes;
  const nowIso = new Date(nowMs).toISOString();
  const existing = await db.get(
    'SELECT started_at FROM daily_sessions WHERE player_id = ? AND date_key = ?',
    playerId,
    dateKey
  );

  if (!existing) {
    await db.run(
      `INSERT INTO daily_sessions
        (player_id, date_key, started_at, last_hint_at, placed_json, hints_used, completed, elapsed_sec, par_nodes, updated_at)
       VALUES (?, ?, ?, NULL, '{}', 0, 0, 0, ?, ?)`,
      playerId,
      dateKey,
      nowMs,
      canonicalPar,
      nowIso
    );
  } else if (!existing.started_at) {
    await db.run(
      'UPDATE daily_sessions SET started_at = ?, par_nodes = ?, updated_at = ? WHERE player_id = ? AND date_key = ?',
      nowMs,
      canonicalPar,
      nowIso,
      playerId,
      dateKey
    );
  }

  return getDailySession(db, playerId, dateKey, nowMs);
}

/** Persists in-progress placements for an active started Daily session without trusting client time or hint counts. */
export async function saveDailyProgress(db, playerId, dateKey, body, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'mutate');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Progress payload must be a JSON object.');
  }

  const existing = await db.get(
    'SELECT completed, started_at, hints_used FROM daily_sessions WHERE player_id = ? AND date_key = ?',
    playerId,
    dateKey
  );

  if (!existing || !existing.started_at) {
    throw new ValidationError('Daily session must be started before saving progress.');
  }

  const safePlaced = JSON.stringify(validateInProgressPlaced(puzzle, body.placed));
  if (
    body.elapsedSec !== undefined &&
    (typeof body.elapsedSec !== 'number' || !Number.isFinite(body.elapsedSec) || body.elapsedSec < 0)
  ) {
    throw new ValidationError('Invalid elapsedSec value.');
  }
  if (
    body.hintsUsed !== undefined &&
    (typeof body.hintsUsed !== 'number' ||
      !Number.isFinite(body.hintsUsed) ||
      !Number.isInteger(body.hintsUsed) ||
      body.hintsUsed < 0)
  ) {
    throw new ValidationError('Invalid hintsUsed value.');
  }

  if (!existing.completed) {
    const nowIso = new Date(nowMs).toISOString();
    const authoritativeElapsed = computeLiveDailyElapsedSec(Number(existing.started_at), nowMs);
    await db.run(
      `UPDATE daily_sessions
       SET placed_json = ?, elapsed_sec = ?, par_nodes = ?, updated_at = ?
       WHERE player_id = ? AND date_key = ?`,
      safePlaced,
      authoritativeElapsed,
      puzzle.parNodes,
      nowIso,
      playerId,
      dateKey
    );
  }

  return getDailySession(db, playerId, dateKey, nowMs);
}

/**
 * Authoritatively reveals the next safe Daily hint after enforcing the 20s server cooldown
 * and atomically records hint usage in `daily_sessions` so hints cannot be omitted at submit time.
 */
export async function requestDailyHint(db, playerId, dateKey, body = {}, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'mutate');
  if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body))) {
    throw new ValidationError('Hint payload must be a JSON object.');
  }

  const existing = await db.get(
    'SELECT completed, started_at, last_hint_at, placed_json, hints_used FROM daily_sessions WHERE player_id = ? AND date_key = ?',
    playerId,
    dateKey
  );

  if (!existing || !existing.started_at) {
    throw new ValidationError('Daily session must be started before requesting a hint.');
  }
  if (existing.completed) {
    throw new ValidationError('Daily puzzle is already completed.');
  }

  const startedAt = Number(existing.started_at);
  const lastHintAt = existing.last_hint_at ? Number(existing.last_hint_at) : null;
  const remainingCooldownSec = computeLiveHintCooldownSec(startedAt, lastHintAt, nowMs);
  if (remainingCooldownSec > 0) {
    throw new ValidationError(`Wait ${remainingCooldownSec}s before using the next hint.`);
  }

  const basePlaced =
    body?.placed !== undefined
      ? validateInProgressPlaced(puzzle, body.placed)
      : JSON.parse(existing.placed_json || '{}');

  const selection = pickSafeNextHint(puzzle, basePlaced);
  if (!selection) {
    throw new ValidationError('All answer pieces are already placed!');
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextHintsUsed = Math.min(30, Number(existing.hints_used ?? 0) + 1);
  const authoritativeElapsed = computeLiveDailyElapsedSec(startedAt, nowMs);

  await db.run(
    `UPDATE daily_sessions
     SET placed_json = ?, hints_used = ?, last_hint_at = ?, elapsed_sec = ?, par_nodes = ?, updated_at = ?
     WHERE player_id = ? AND date_key = ?`,
    JSON.stringify(selection.nextPlaced),
    nextHintsUsed,
    nowMs,
    authoritativeElapsed,
    puzzle.parNodes,
    nowIso,
    playerId,
    dateKey
  );

  return {
    session: await getDailySession(db, playerId, dateKey, nowMs),
    hint: selection,
    serverNow: nowMs,
  };
}

/**
 * Validates and records a Daily puzzle win in both `daily_sessions` and `daily_submissions`.
 * Requires an active started session on `dateKey`, enforces minimum plausible solve timing
 * from `started_at`, derives `elapsedSec`, `nodesUsed`, `parNodes`, `bonusComplete`, and
 * authoritative `hintsUsed` on the server, and rejects invalid/forged submissions before
 * modifying stats or community data.
 */
export async function submitDailyWin(db, playerId, dateKey, body, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'mutate');
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Submission payload must be a JSON object.');
  }

  if (
    body.elapsedSec !== undefined &&
    (typeof body.elapsedSec !== 'number' || !Number.isFinite(body.elapsedSec) || body.elapsedSec < 0)
  ) {
    throw new ValidationError('Invalid elapsedSec value.');
  }

  const rawHints = body.hintsUsed ?? 0;
  if (
    typeof rawHints !== 'number' ||
    !Number.isFinite(rawHints) ||
    !Number.isInteger(rawHints) ||
    rawHints < 0
  ) {
    throw new ValidationError('Invalid hintsUsed value.');
  }

  const existing = await db.get(
    'SELECT completed, started_at, hints_used FROM daily_sessions WHERE player_id = ? AND date_key = ?',
    playerId,
    dateKey
  );

  if (!existing || !existing.started_at) {
    throw new ValidationError('Daily session must be started before submitting a solution.');
  }

  const wallElapsedMs = nowMs - Number(existing.started_at);
  if (wallElapsedMs < MIN_PLAUSIBLE_SOLVE_MS) {
    throw new ValidationError(
      `Solution submitted too quickly after starting session (minimum ${Math.ceil(MIN_PLAUSIBLE_SOLVE_MS / 1000)}s required).`
    );
  }
  const authoritativeElapsedSec = Math.max(1, Math.min(86400, Math.floor(wallElapsedMs / 1000)));

  const validation = validateDailyPlacements(puzzle, body.placed);
  if (!validation.ok) {
    throw new ValidationError(validation.error);
  }

  const recordedHints = Number(existing.hints_used ?? 0);
  const authoritativeHints = Math.max(recordedHints, Math.min(30, rawHints));

  const nowIso = new Date(nowMs).toISOString();
  const trustedNodes = validation.nodesUsed;
  const trustedPar = puzzle.parNodes;
  const trustedBonus = validation.bonusComplete ? 1 : 0;
  const safePlaced = JSON.stringify(validation.placed);

  if (!existing.completed) {
    await db.run(
      `UPDATE daily_sessions
       SET placed_json = ?, hints_used = ?, completed = 1, nodes_used = ?, elapsed_sec = ?, bonus_complete = ?, par_nodes = ?, updated_at = ?
       WHERE player_id = ? AND date_key = ?`,
      safePlaced,
      authoritativeHints,
      trustedNodes,
      authoritativeElapsedSec,
      trustedBonus,
      trustedPar,
      nowIso,
      playerId,
      dateKey
    );
  }

  await ensureCommunityBaseline(db, dateKey, nowMs);

  await db.run(
    `INSERT OR IGNORE INTO daily_submissions
      (date_key, player_id, elapsed_sec, nodes_used, par_nodes, bonus_complete, hints_used, is_seed, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    dateKey,
    playerId,
    authoritativeElapsedSec,
    trustedNodes,
    trustedPar,
    trustedBonus,
    authoritativeHints,
    nowIso
  );

  return {
    session: await getDailySession(db, playerId, dateKey, nowMs),
    stats: await getPlayerStats(db, playerId, dateKey, nowMs),
    community: await getCommunityComparison(db, dateKey, playerId, nowMs),
    canonicalDateKey: getCanonicalDateKey(new Date(nowMs)),
    serverNow: nowMs,
  };
}

/**
 * Aggregates all solves for `dateKey` into histogram buckets and percentile rankings
 * so players can compare their solve time and efficiency against everyone else.
 */
export async function getCommunityComparison(db, dateKey, playerId, nowMs = Date.now()) {
  const puzzle = getCanonicalDailyPuzzle(dateKey, nowMs, 'read');
  // Only today's board gets a sample baseline: reads of past dates must not write rows.
  // (Past days already received one when their players submitted.)
  if (dateKey === getCanonicalDateKey(new Date(nowMs))) {
    await ensureCommunityBaseline(db, dateKey, nowMs);
  }

  const allRows = await db.all(
    `SELECT player_id, elapsed_sec, nodes_used, par_nodes, bonus_complete, hints_used, is_seed
     FROM daily_submissions
     WHERE date_key = ?`,
    dateKey
  );
  const realRows = allRows.filter((r) => !Number(r.is_seed));
  const includesSampleData =
    realRows.length < SEED_PHASE_OUT_REAL_PLAYERS && allRows.length > realRows.length;
  const rows = includesSampleData ? allRows : realRows;

  const scoredRows = rows.map((r) => {
    const nodesUsed = Number(r.nodes_used);
    const parNodes = Number(r.par_nodes);
    const bonusComplete = Boolean(r.bonus_complete);
    const hintsUsed = Number(r.hints_used ?? 0);
    const { score, bolts } = calculatePuzzleScore({
      nodesUsed,
      parNodes,
      bonusComplete,
      hintsUsed,
    });
    return {
      ...r,
      elapsedSec: Number(r.elapsed_sec),
      nodesUsed,
      parNodes,
      bonusComplete,
      hintsUsed,
      score,
      bolts,
    };
  });

  const totalPlayers = scoredRows.length;
  const times = scoredRows.map((r) => r.elapsedSec).sort((a, b) => a - b);
  const avgTimeSec =
    totalPlayers > 0 ? Math.round(times.reduce((sum, t) => sum + t, 0) / totalPlayers) : 0;
  const medianTimeSec = totalPlayers > 0 ? times[Math.floor(totalPlayers / 2)] : 0;

  const avgNodes =
    totalPlayers > 0
      ? Number((scoredRows.reduce((sum, r) => sum + r.nodesUsed, 0) / totalPlayers).toFixed(1))
      : 0;
  const avgScore =
    totalPlayers > 0
      ? Math.round(scoredRows.reduce((sum, r) => sum + r.score, 0) / totalPlayers)
      : 0;

  const parSolvers = scoredRows.filter((r) => r.nodesUsed <= r.parNodes).length;
  const bonusSolvers = scoredRows.filter((r) => r.bonusComplete).length;
  const parRatePct = totalPlayers > 0 ? Math.round((parSolvers / totalPlayers) * 100) : 0;
  const bonusRatePct = totalPlayers > 0 ? Math.round((bonusSolvers / totalPlayers) * 100) : 0;

  const userRow = playerId ? scoredRows.find((r) => r.player_id === playerId) || null : null;
  const userTime = userRow ? userRow.elapsedSec : null;
  const userNodes = userRow ? userRow.nodesUsed : null;
  const userPar = userRow ? userRow.parNodes : puzzle.parNodes;

  // Percentile: percentage of players whose solve time was strictly slower than the user's.
  let userPercentile = null;
  let userScorePercentile = null;
  if (userRow && totalPlayers > 1) {
    const slowerCount = scoredRows.filter(
      (r) => r.player_id !== playerId && r.elapsedSec > userTime
    ).length;
    userPercentile = Math.round((slowerCount / (totalPlayers - 1)) * 100);

    const lowerScoreCount = scoredRows.filter(
      (r) => r.player_id !== playerId && r.score < userRow.score
    ).length;
    userScorePercentile = Math.round((lowerScoreCount / (totalPlayers - 1)) * 100);
  }

  const timeBuckets = TIME_BUCKETS.map((b) => {
    const count = scoredRows.filter((r) => r.elapsedSec >= b.min && r.elapsedSec <= b.max).length;
    const pct = totalPlayers > 0 ? Math.round((count / totalPlayers) * 100) : 0;
    const isUserBucket = userTime !== null && userTime >= b.min && userTime <= b.max;
    return {
      id: b.id,
      label: b.label,
      count,
      pct,
      isUserBucket,
    };
  });

  const pieceCategories = [
    {
      id: 'par',
      label: 'On Par (Optimal)',
      match: (r) => r.nodesUsed <= r.parNodes,
      isUser: userNodes !== null && userNodes <= userPar,
    },
    {
      id: 'plus1',
      label: 'Par + 1',
      match: (r) => r.nodesUsed === r.parNodes + 1,
      isUser: userNodes !== null && userNodes === userPar + 1,
    },
    {
      id: 'plus2',
      label: 'Par + 2+',
      match: (r) => r.nodesUsed >= r.parNodes + 2,
      isUser: userNodes !== null && userNodes >= userPar + 2,
    },
  ];

  const pieceBuckets = pieceCategories.map((cat) => {
    const count = scoredRows.filter(cat.match).length;
    const pct = totalPlayers > 0 ? Math.round((count / totalPlayers) * 100) : 0;
    return {
      id: cat.id,
      label: cat.label,
      count,
      pct,
      isUserBucket: cat.isUser,
    };
  });

  const tierCategories = [
    {
      id: 'b3',
      label: '⚡⚡⚡ Perfect (100 pts)',
      match: (r) => r.bolts === 3,
      isUser: userRow?.bolts === 3,
    },
    {
      id: 'b2',
      label: '⚡⚡ Strong (65–85 pts)',
      match: (r) => r.bolts === 2,
      isUser: userRow?.bolts === 2,
    },
    {
      id: 'b1',
      label: '⚡ Cleared (≤70 pts)',
      match: (r) => r.bolts === 1,
      isUser: userRow?.bolts === 1,
    },
  ];

  const tierBuckets = tierCategories.map((cat) => {
    const count = scoredRows.filter(cat.match).length;
    const pct = totalPlayers > 0 ? Math.round((count / totalPlayers) * 100) : 0;
    return {
      id: cat.id,
      label: cat.label,
      count,
      pct,
      isUserBucket: Boolean(cat.isUser),
    };
  });

  return {
    dateKey,
    totalPlayers,
    realPlayers: realRows.length,
    includesSampleData,
    avgTimeSec,
    medianTimeSec,
    avgNodes,
    avgScore,
    parRatePct,
    bonusRatePct,
    userPercentile,
    userScorePercentile,
    userResult: userRow
      ? {
          elapsedSec: userRow.elapsedSec,
          nodesUsed: userRow.nodesUsed,
          parNodes: userRow.parNodes,
          bonusComplete: userRow.bonusComplete,
          hintsUsed: userRow.hintsUsed,
          score: userRow.score,
          bolts: userRow.bolts,
        }
      : null,
    timeBuckets,
    pieceBuckets,
    tierBuckets,
  };
}

/**
 * Validates and normalizes a custom puzzle, then saves it under a short 6-char ID for friend sharing.
 * Only the normalized form is stored, so extra or forged fields in the request never reach players.
 */
export async function saveCustomLevel(db, puzzlePayload) {
  const puzzle = normalizeCustomPuzzle(puzzlePayload, 'pending');
  if (!puzzle) {
    throw new ValidationError('Invalid custom puzzle payload');
  }
  const { id: _id, ...storable } = puzzle;
  const shortId = crypto.randomBytes(4).toString('base64url').slice(0, 6);
  const nowIso = new Date().toISOString();

  await db.run(
    `INSERT INTO custom_levels (short_id, title, payload_json, plays, solves, created_at)
     VALUES (?, ?, ?, 0, 0, ?)`,
    shortId,
    puzzle.label,
    JSON.stringify(storable),
    nowIso
  );

  return { shortId, title: puzzle.label };
}

/** Retrieves a stored custom puzzle by its short ID and increments its play counter. */
export async function getCustomLevel(db, shortId) {
  const row = await db.get(
    'SELECT short_id, title, payload_json, plays, solves FROM custom_levels WHERE short_id = ?',
    shortId
  );

  if (!row) return null;

  // Re-normalize on read: rows saved before server-side normalization may hold malformed payloads.
  let puzzle = null;
  try {
    puzzle = normalizeCustomPuzzle(JSON.parse(row.payload_json), `db-${row.short_id}`);
  } catch {
    puzzle = null;
  }
  if (!puzzle) return null;

  await db.run('UPDATE custom_levels SET plays = plays + 1 WHERE short_id = ?', shortId);

  return {
    ...puzzle,
    shortId: row.short_id,
    plays: Number(row.plays) + 1,
    solves: Number(row.solves),
    isCustom: true,
  };
}

/** Increments the solve counter for a stored custom puzzle. */
export async function recordCustomLevelSolve(db, shortId) {
  const result = await db.run(
    'UPDATE custom_levels SET solves = solves + 1 WHERE short_id = ?',
    shortId
  );
  return result.changes > 0;
}

function hashPlayerId(playerId) {
  if (!playerId || playerId === 'anonymous') return 'anonymous';
  return crypto.createHash('sha256').update(String(playerId)).digest('hex').slice(0, 10);
}

/**
 * Records a non-PII API request metric row containing country code, route group,
 * HTTP status, and hashed player identifier (no raw IP addresses or tokens stored).
 */
export async function recordApiRequestLog(
  db,
  { country = 'LOCAL', method = 'GET', routeGroup, path: reqPath, statusCode, playerId = 'anonymous' },
  nowMs = Date.now()
) {
  const dateKey = getCanonicalDateKey(new Date(nowMs));
  const createdAt = new Date(nowMs).toISOString();
  const cleanCountry = String(country || 'LOCAL').toUpperCase().slice(0, 12);
  const cleanMethod = String(method || 'GET').toUpperCase().slice(0, 10);
  const cleanGroup = String(routeGroup || 'other').slice(0, 40);
  const cleanPath = String(reqPath || '/api').slice(0, 120);
  const safeStatus = Math.max(100, Math.min(599, Math.floor(Number(statusCode) || 200)));
  const playerHash = hashPlayerId(playerId);

  await db.run(
    `INSERT INTO api_request_logs
      (created_at, date_key, country, method, route_group, path, status_code, player_id_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    createdAt,
    dateKey,
    cleanCountry,
    cleanMethod,
    cleanGroup,
    cleanPath,
    safeStatus,
    playerHash
  );

  await pruneApiRequestLogs(db, nowMs);
}

/** Tracks the last UTC day each open database was pruned, so pruning runs at most daily. */
const lastLogPruneDateKey = new WeakMap();

/**
 * Deletes analytics rows older than `API_LOG_RETENTION_DAYS` so `api_request_logs`
 * (one row per API request) doesn't grow without bound.
 */
export async function pruneApiRequestLogs(db, nowMs = Date.now()) {
  const todayKey = getCanonicalDateKey(new Date(nowMs));
  if (lastLogPruneDateKey.get(db) === todayKey) return 0;
  lastLogPruneDateKey.set(db, todayKey);

  const cutoffKey = getCanonicalDateKey(new Date(nowMs - API_LOG_RETENTION_DAYS * 86_400_000));
  const result = await db.run('DELETE FROM api_request_logs WHERE date_key < ?', cutoffKey);
  return result.changes;
}

/**
 * Aggregates country, route, daily trend, and recent traffic metrics for the Admin dashboard.
 */
export async function getAdminAnalytics(db, { days = 7, nowMs = Date.now() } = {}) {
  const parsedDays =
    days === 0 || days === 'all' ? 0 : Math.max(1, Math.min(90, Math.floor(Number(days) || 7)));
  const sinceDateKey =
    parsedDays > 0 ? getCanonicalDateKey(new Date(nowMs - (parsedDays - 1) * 86_400_000)) : null;

  const whereClause = sinceDateKey ? 'WHERE date_key >= ?' : '';
  const whereArgs = sinceDateKey ? [sinceDateKey] : [];

  const summaryRow = await db.get(
    `SELECT
       COUNT(*) AS total_requests,
       COUNT(DISTINCT country) AS unique_countries,
       COUNT(DISTINCT CASE WHEN player_id_hash != 'anonymous' THEN player_id_hash END) AS unique_players,
       SUM(CASE WHEN route_group = 'daily:submit' AND status_code = 200 THEN 1 ELSE 0 END) AS daily_submits,
       SUM(CASE WHEN route_group = 'levels:create' AND status_code = 201 THEN 1 ELSE 0 END) AS custom_levels_created
     FROM api_request_logs ${whereClause}`,
    ...whereArgs
  );

  const totalRequests = Number(summaryRow?.total_requests ?? 0);

  const countryRows = await db.all(
    `SELECT
       country,
       COUNT(*) AS requests,
       COUNT(DISTINCT player_id_hash) AS unique_players,
       SUM(CASE WHEN route_group = 'daily:submit' AND status_code = 200 THEN 1 ELSE 0 END) AS submits,
       MAX(created_at) AS last_seen_at
     FROM api_request_logs ${whereClause}
     GROUP BY country
     ORDER BY requests DESC, country ASC`,
    ...whereArgs
  );

  const routeRows = await db.all(
    `SELECT
       route_group,
       COUNT(*) AS requests,
       SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS error_count
     FROM api_request_logs ${whereClause}
     GROUP BY route_group
     ORDER BY requests DESC, route_group ASC`,
    ...whereArgs
  );

  const dailyRows = await db.all(
    `SELECT
       date_key,
       COUNT(*) AS requests,
       COUNT(DISTINCT player_id_hash) AS unique_players
     FROM api_request_logs ${whereClause}
     GROUP BY date_key
     ORDER BY date_key ASC`,
    ...whereArgs
  );

  const recentRows = await db.all(
    `SELECT id, created_at, country, method, route_group, path, status_code, player_id_hash
     FROM api_request_logs ${whereClause}
     ORDER BY id DESC
     LIMIT 40`,
    ...whereArgs
  );

  return {
    summary: {
      totalRequests,
      uniqueCountries: Number(summaryRow?.unique_countries ?? 0),
      uniquePlayers: Number(summaryRow?.unique_players ?? 0),
      dailySubmits: Number(summaryRow?.daily_submits ?? 0),
      customLevelsCreated: Number(summaryRow?.custom_levels_created ?? 0),
      rangeDays: parsedDays,
      sinceDateKey,
    },
    countries: countryRows.map((r) => {
      const requests = Number(r.requests ?? 0);
      return {
        country: r.country,
        requests,
        uniquePlayers: Number(r.unique_players ?? 0),
        submits: Number(r.submits ?? 0),
        pct: totalRequests > 0 ? Math.round((requests / totalRequests) * 100) : 0,
        lastSeenAt: r.last_seen_at,
      };
    }),
    routes: routeRows.map((r) => ({
      routeGroup: r.route_group,
      requests: Number(r.requests ?? 0),
      errorCount: Number(r.error_count ?? 0),
    })),
    dailyVolume: dailyRows.map((r) => ({
      dateKey: r.date_key,
      requests: Number(r.requests ?? 0),
      uniquePlayers: Number(r.unique_players ?? 0),
    })),
    recentRequests: recentRows.map((r) => ({
      id: Number(r.id),
      createdAt: r.created_at,
      country: r.country,
      method: r.method,
      routeGroup: r.route_group,
      path: r.path,
      statusCode: Number(r.status_code),
      playerHash: r.player_id_hash,
    })),
    serverNow: nowMs,
  };
}
