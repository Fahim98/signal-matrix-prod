import { normalizeCustomPuzzle } from './customLevel';
import type { HintSelection } from './hints';
import { decodeCustomLevel } from './shareCode';
import type {
  CommunityComparison,
  DailySessionState,
  DailyStats,
  PlacedNodes,
  Puzzle,
} from './types';

const PLAYER_ID_KEY = 'signal-matrix-player-id';

/**
 * Cached for the page's lifetime so the ID stays stable even when localStorage is unavailable
 * (blocked storage, quota errors). Without it every such browser would share one ID.
 */
let cachedPlayerId: string | null = null;

function generatePlayerId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? `p-${crypto.randomUUID().slice(0, 12)}`
    : `p-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Retrieves or creates an anonymous persistent Player ID stored in localStorage.
 * Players can also customize this ID in Daily Stats to sync across browsers/devices.
 * If storage is unavailable the ID lasts for this page session only.
 */
export function getPlayerId(): string {
  if (cachedPlayerId) return cachedPlayerId;
  try {
    const existing = localStorage.getItem(PLAYER_ID_KEY)?.trim();
    if (existing && existing !== 'anonymous') {
      cachedPlayerId = existing;
      return existing;
    }
  } catch {
    // Storage blocked: fall through to an in-memory ID.
  }
  cachedPlayerId = generatePlayerId();
  try {
    localStorage.setItem(PLAYER_ID_KEY, cachedPlayerId);
  } catch {
    // Keep the in-memory ID.
  }
  return cachedPlayerId;
}

export function setPlayerId(nextId: string): string {
  const cleaned = nextId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  if (!cleaned || cleaned === 'anonymous') return getPlayerId();
  cachedPlayerId = cleaned;
  try {
    localStorage.setItem(PLAYER_ID_KEY, cleaned);
  } catch {
    // ignore storage errors
  }
  return cleaned;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  try {
    const res = await fetch(path, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-Player-Id': getPlayerId(),
        ...(init?.headers || {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface DailyBootstrapResponse {
  session: DailySessionState | null;
  stats: DailyStats;
  community: CommunityComparison;
  canonicalDateKey?: string;
  serverNow?: number;
}

export async function fetchServerHealth(): Promise<{
  ok: boolean;
  canonicalDateKey?: string;
  serverNow?: number;
} | null> {
  return requestJson('/api/health');
}

export async function fetchDailyBootstrap(dateKey: string): Promise<DailyBootstrapResponse | null> {
  return requestJson<DailyBootstrapResponse>(`/api/daily/${encodeURIComponent(dateKey)}`);
}

export async function apiStartDaily(dateKey: string): Promise<{
  session: DailySessionState | null;
  canonicalDateKey?: string;
  serverNow?: number;
} | null> {
  return requestJson(`/api/daily/${encodeURIComponent(dateKey)}/start`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function apiSaveDailyProgress(
  dateKey: string,
  payload: { placed: PlacedNodes; elapsedSec: number; hintsUsed: number }
): Promise<{ session: DailySessionState | null } | null> {
  return requestJson(`/api/daily/${encodeURIComponent(dateKey)}/progress`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export type DailyHintApiResult =
  | {
      status: 'ok';
      data: {
        session: DailySessionState | null;
        hint: HintSelection;
        serverNow?: number;
      };
    }
  | {
      status: 'rejected';
      error: string;
    }
  | {
      status: 'offline';
    };

export async function apiRequestDailyHint(
  dateKey: string,
  placed: PlacedNodes
): Promise<DailyHintApiResult> {
  try {
    const res = await fetch(`/api/daily/${encodeURIComponent(dateKey)}/hint`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Player-Id': getPlayerId(),
      },
      body: JSON.stringify({ placed }),
    });
    if (res.status >= 400 && res.status < 500) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      return {
        status: 'rejected',
        error: errBody.error || 'Hint request rejected.',
      };
    }
    if (!res.ok) {
      return { status: 'offline' };
    }
    const data = (await res.json()) as {
      session: DailySessionState | null;
      hint: HintSelection;
      serverNow?: number;
    };
    return { status: 'ok', data };
  } catch {
    return { status: 'offline' };
  }
}

export async function apiSubmitDailyWin(
  dateKey: string,
  payload: {
    placed: PlacedNodes;
    nodesUsed: number;
    parNodes: number;
    elapsedSec: number;
    bonusComplete: boolean;
    hintsUsed: number;
  }
): Promise<{
  session: DailySessionState | null;
  stats: DailyStats;
  community: CommunityComparison;
  canonicalDateKey?: string;
  serverNow?: number;
} | null> {
  return requestJson(`/api/daily/${encodeURIComponent(dateKey)}/submit`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function apiSaveCustomLevel(
  puzzle: Puzzle
): Promise<{ shortId: string; title: string } | null> {
  return requestJson('/api/levels', {
    method: 'POST',
    body: JSON.stringify(puzzle),
  });
}

export async function apiLoadCustomLevel(shortId: string): Promise<Puzzle | null> {
  const raw = await requestJson<Record<string, unknown>>(`/api/levels/${encodeURIComponent(shortId)}`);
  // Never render a server payload as-is: a malformed level would crash the raytracer.
  const puzzle = normalizeCustomPuzzle(raw, `db-${shortId}`);
  if (!puzzle) return null;
  return { ...puzzle, shortId: typeof raw?.shortId === 'string' ? raw.shortId : shortId };
}

export async function apiRecordCustomSolve(shortId: string): Promise<void> {
  await requestJson(`/api/levels/${encodeURIComponent(shortId)}/solve`, {
    method: 'POST',
  });
}

/** Returns true if a pasted string looks like a shared Signal Matrix level URL (`?c=` or `?level=`). */
export function looksLikeSharedPuzzleUrl(raw: string): boolean {
  return /[?&](?:c|level)=/.test(raw.trim());
}

/**
 * Resolves a pasted shared link or 6-char short ID from either the SQLite/Turso short-link
 * endpoint (`?c=<id>`) or an inline URL token (`?level=<token>`).
 */
export async function resolveSharedPuzzleInput(raw: string): Promise<Puzzle | null> {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const shortMatch = trimmed.match(/[?&]c=([A-Za-z0-9_-]{4,16})/);
  const candidateShortId = shortMatch
    ? shortMatch[1]
    : /^[A-Za-z0-9_-]{6}$/.test(trimmed)
      ? trimmed
      : null;

  if (candidateShortId) {
    const remotePuzzle = await apiLoadCustomLevel(candidateShortId);
    if (remotePuzzle) return remotePuzzle;
  }

  return decodeCustomLevel(trimmed);
}

export interface AdminAnalyticsResponse {
  summary: {
    totalRequests: number;
    uniqueCountries: number;
    uniquePlayers: number;
    dailySubmits: number;
    customLevelsCreated: number;
    rangeDays: number;
    sinceDateKey: string | null;
  };
  countries: Array<{
    country: string;
    requests: number;
    uniquePlayers: number;
    submits: number;
    pct: number;
    lastSeenAt: string;
  }>;
  routes: Array<{
    routeGroup: string;
    requests: number;
    errorCount: number;
  }>;
  dailyVolume: Array<{
    dateKey: string;
    requests: number;
    uniquePlayers: number;
  }>;
  recentRequests: Array<{
    id: number;
    createdAt: string;
    country: string;
    method: string;
    routeGroup: string;
    path: string;
    statusCode: number;
    playerHash: string;
  }>;
  serverNow: number;
}

export type AdminAnalyticsFetchResult =
  | { status: 'ok'; data: AdminAnalyticsResponse }
  | { status: 'unauthorized' | 'unconfigured' | 'error'; error: string };

export async function fetchAdminAnalytics(
  adminToken: string,
  days: number | 'all' = 7
): Promise<AdminAnalyticsFetchResult> {
  try {
    const query = days === 'all' ? 'all' : String(days);
    const res = await fetch(`/api/admin/analytics?days=${encodeURIComponent(query)}`, {
      headers: {
        Authorization: `Bearer ${adminToken.trim()}`,
      },
      cache: 'no-store',
    });
    const body = (await res.json().catch(() => ({}))) as AdminAnalyticsResponse & { error?: string };
    if (res.status === 401) {
      return { status: 'unauthorized', error: body.error || 'Invalid admin token.' };
    }
    if (res.status === 503) {
      return { status: 'unconfigured', error: body.error || 'ADMIN_TOKEN not configured.' };
    }
    if (!res.ok) {
      return { status: 'error', error: body.error || `Failed (${res.status}).` };
    }
    return { status: 'ok', data: body };
  } catch {
    return { status: 'error', error: 'Network error reaching admin endpoint.' };
  }
}
