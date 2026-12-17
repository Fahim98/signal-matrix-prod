import {
  calculatePuzzleScore,
  getCanonicalDateKey,
  getPreviousDateKey,
  isValidDateKey,
} from './dailyCore.ts';
import { generatePuzzle } from './generator.ts';
import { buildCustomShareUrl, buildShortCustomShareUrl } from './shareCode.ts';
import type {
  DailySessionState,
  DailyStats,
  Difficulty,
  PlacedNodes,
  Puzzle,
  SimulationResult,
} from './types.ts';

export {
  DAILY_EPOCH_DATE_KEY,
  DAILY_EPOCH_MS,
  HINT_COOLDOWN_MS,
  HINT_COOLDOWN_SEC,
  MIN_PLAUSIBLE_SOLVE_MS,
  MS_PER_DAY,
  calculatePuzzleScore,
  computeLiveDailyElapsedSec,
  computeLiveHintCooldownSec,
  getCanonicalDateKey,
  getDailyPuzzle,
  getDailyPuzzleForDateKey,
  getMsUntilNextUtcMidnight,
  getPreviousDateKey,
  getPuzzleNumber,
  isValidDateKey,
  validateDailyDateKey,
  validateDailyPlacements,
} from './dailyCore.ts';
export type {
  DailyDateAccess,
  DailyDateKeyValidation,
  DailyPlacementValidation,
  ScoreBreakdown,
} from './dailyCore.ts';

const STATS_KEY = 'signal-matrix-stats-v1';
const DAILY_STATE_KEY = 'signal-matrix-daily-state-v2';

/** Removes all Signal Matrix saved progress, stats, and preferences from localStorage. */
export function clearSavedProgress(): void {
  try {
    localStorage.removeItem(STATS_KEY);
    localStorage.removeItem('signal-matrix-daily-state-v1');
    localStorage.removeItem(DAILY_STATE_KEY);
    localStorage.removeItem('signal-matrix-seen-help');
  } catch {
    // Ignore storage errors
  }
}

/** Returns a deterministic Practice Matrix puzzle for the requested difficulty and board index. */
export function getPracticePuzzle(difficulty: Difficulty, index: number): Puzzle {
  const title =
    difficulty === 'warmup'
      ? 'Easy'
      : difficulty === 'expert'
        ? 'Hard'
        : difficulty === 'mega'
          ? 'Mega Circuit'
          : 'Medium';
  return generatePuzzle(`practice-${difficulty}-${index}`, difficulty, {
    label: `${title} #${index}`,
  });
}

export function defaultStats(): DailyStats {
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

/** Expires `currentStreak` to 0 when the player missed yesterday relative to `referenceDateKey`. */
export function expireDailyStreak(stats: DailyStats, referenceDateKey: string): DailyStats {
  if (!stats.lastSolvedDate || !isValidDateKey(referenceDateKey)) return stats;
  const prevKey = getPreviousDateKey(referenceDateKey);
  if (stats.lastSolvedDate !== referenceDateKey && stats.lastSolvedDate !== prevKey) {
    return { ...stats, currentStreak: 0 };
  }
  return stats;
}

/** Loads persisted daily stats from localStorage, expiring currentStreak if yesterday was missed. */
export function loadStats(referenceDateKey: string = getCanonicalDateKey()): DailyStats {
  try {
    const raw = localStorage.getItem(STATS_KEY);
    if (!raw) return defaultStats();
    const merged: DailyStats = { ...defaultStats(), ...JSON.parse(raw) };
    return expireDailyStreak(merged, referenceDateKey);
  } catch {
    return defaultStats();
  }
}

/** Saves daily stats to localStorage. */
export function saveStats(stats: DailyStats): void {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}

export interface SavedDailyBoard {
  dateKey: string;
  placed: PlacedNodes;
  elapsedSec: number;
  hintsUsed: number;
  completed: boolean;
  started?: boolean;
  startedAt?: number | null;
  lastHintAt?: number | null;
}

/** Loads today's in-progress or completed Daily Matrix placements (returns null if stale date). */
export function loadDailyBoard(dateKey: string): SavedDailyBoard | null {
  try {
    const raw = localStorage.getItem(DAILY_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedDailyBoard;
    if (parsed.dateKey !== dateKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Chooses the Daily board to restore when the player returns to Daily mode.
 *
 * The cached server session is only refreshed on start, hint, and submit, while localStorage is
 * rewritten after every move. So timing, hint, and completion fields come from the server, but
 * placements come from localStorage unless the server has already recorded the solve.
 * Preferring the server copy outright would revert (and then autosave over) newer moves.
 */
export function resolveDailyResumeState(
  remote: DailySessionState | null,
  local: SavedDailyBoard | null,
  dateKey: string
): SavedDailyBoard | null {
  const server = remote?.dateKey === dateKey ? remote : null;
  const saved = local?.dateKey === dateKey ? local : null;
  if (!server) return saved;

  const fromServer: SavedDailyBoard = {
    dateKey,
    placed: server.placed ?? {},
    elapsedSec: server.elapsedSec,
    hintsUsed: server.hintsUsed,
    completed: server.completed,
    started: server.started,
    startedAt: server.startedAt,
    lastHintAt: server.lastHintAt ?? null,
  };
  if (!saved || server.completed) return fromServer;

  return {
    ...fromServer,
    placed: saved.placed ?? {},
    hintsUsed: Math.max(server.hintsUsed, saved.hintsUsed ?? 0),
    started: Boolean(server.started || saved.started),
  };
}

/** Persists today's Daily Matrix placements so refreshing the browser keeps progress. */
export function saveDailyBoard(state: SavedDailyBoard): void {
  try {
    localStorage.setItem(DAILY_STATE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private-browsing errors
  }
}

/**
 * Records a Daily Matrix victory, updating consecutive-day streaks and 3-bolt optimal counts.
 * Idempotent for re-solves on the same day while keeping the player's lowest node score.
 */
export function recordDailyWin(
  stats: DailyStats,
  dateKey: string,
  result: {
    nodesUsed: number;
    parNodes: number;
    elapsedSec: number;
    bonusComplete: boolean;
    hintsUsed: number;
  }
): DailyStats {
  const prevEntry = stats.history[dateKey];
  const isFirstWinToday = !prevEntry;

  let currentStreak = stats.currentStreak;
  if (isFirstWinToday) {
    if (stats.lastSolvedDate && isValidDateKey(dateKey)) {
      const prevKey = getPreviousDateKey(dateKey);
      currentStreak = stats.lastSolvedDate === prevKey ? stats.currentStreak + 1 : 1;
    } else {
      currentStreak = 1;
    }
  }

  const isOptimal = result.nodesUsed <= result.parNodes && result.bonusComplete && result.hintsUsed === 0;
  const wasOptimal =
    prevEntry &&
    prevEntry.nodesUsed <= prevEntry.parNodes &&
    prevEntry.bonusComplete &&
    prevEntry.hintsUsed === 0;

  const { score, bolts } = calculatePuzzleScore(result);

  const updated: DailyStats = {
    played: isFirstWinToday ? stats.played + 1 : stats.played,
    won: isFirstWinToday ? stats.won + 1 : stats.won,
    currentStreak,
    maxStreak: Math.max(stats.maxStreak, currentStreak),
    optimalCount: !wasOptimal && isOptimal ? stats.optimalCount + 1 : stats.optimalCount,
    lastSolvedDate: dateKey,
    history: {
      ...stats.history,
      [dateKey]:
        prevEntry && (prevEntry.score ?? 0) >= score
          ? prevEntry
          : { ...result, score, bolts },
    },
  };

  saveStats(updated);
  return updated;
}

/** Formats elapsed seconds as `MM:SS`. */
export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const CANONICAL_GAME_URL = 'https://signalmatrix.vercel.app/';

function resolveGameShareUrl(puzzle: Puzzle, explicitUrl?: string): string {
  if (explicitUrl?.trim()) return explicitUrl.trim();
  const baseUrl =
    typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}/`
      : CANONICAL_GAME_URL;

  if (puzzle.isCustom) {
    const customTarget = puzzle.shortId
      ? buildShortCustomShareUrl(puzzle.shortId)
      : buildCustomShareUrl(puzzle);
    return customTarget.startsWith('http')
      ? customTarget
      : `${baseUrl.replace(/\/$/, '')}/${customTarget}`;
  }

  return baseUrl;
}

/**
 * Generates a concise, spoiler-free score & time share card with play URL for chat/social media.
 */
export function buildShareText(
  puzzle: Puzzle,
  placed: PlacedNodes,
  sim: SimulationResult,
  elapsedSec: number,
  hintsUsed: number,
  shareUrl?: string
): string {
  const nodesUsed = Object.keys(placed).length;
  const { score, boltEmoji, onPar } = calculatePuzzleScore({
    nodesUsed,
    parNodes: puzzle.parNodes,
    bonusComplete: sim.bonusComplete,
    hintsUsed,
  });

  const title = puzzle.puzzleNumber
    ? `SIGNAL MATRIX #${puzzle.puzzleNumber}`
    : `SIGNAL MATRIX — ${puzzle.label}`;
  const parTag = onPar ? 'On Par' : `+${nodesUsed - puzzle.parNodes} over par`;
  const bonusTag =
    puzzle.bonuses.length > 0
      ? sim.bonusComplete
        ? ' • Bonus Star ★'
        : ' • No Bonus Star'
      : '';
  const hintTag = hintsUsed > 0 ? ` • ${hintsUsed} hint${hintsUsed > 1 ? 's' : ''}` : '';
  const playUrl = resolveGameShareUrl(puzzle, shareUrl);

  return [
    `${title} ${boltEmoji}`,
    `Score: ${score}/100 • Time: ${formatDuration(elapsedSec)}`,
    `Pieces: ${nodesUsed}/${puzzle.parNodes} (${parTag})${bonusTag}${hintTag}`,
    `play here: ${playUrl}`,
  ].join('\n');
}
