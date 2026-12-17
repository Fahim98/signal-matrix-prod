import { isDirection, normalizeCustomPuzzle } from './customLevel.ts';
import type { FixedCell, PlacedNodes, Puzzle } from './types.ts';

/**
 * Compact wire format for sharing custom levels via URL query parameters (`?level=...`)
 * without requiring a backend database.
 *
 * Grid encoding legend (row-major string of length size * size):
 * - '.' : empty
 * - 'T' : target receptor
 * - '#' : wall blocker
 * - 'H' : overload hazard mine
 * - 'B' : bonus relay crystal
 * - 'N' | 'E' | 'S' | 'W' : emitter pointing in that direction (exactly 1 per board)
 */
interface EncodedLevelV1 {
  v: 1;
  n: string; // level title
  s: number; // grid size (5..9)
  p: number; // parNodes
  m: number; // maxNodes
  x: number; // maxSplitters
  g: string; // flat row-major grid string
  sol?: PlacedNodes; // optional verified solution (from creator test-play)
}

const CHAR_TO_CELL: Record<string, FixedCell | undefined> = {
  '.': { type: 'empty' },
  T: { type: 'target' },
  '#': { type: 'wall' },
  H: { type: 'hazard' },
  B: { type: 'bonus' },
};

/**
 * Stable short ID for a share token. Hashes the whole token: every token begins with the same
 * encoded `{"v":1,"n` prefix, so slicing its start gave every shared level the same ID.
 */
function hashToken(token: string): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/** Encodes a UTF-8 string into URL-safe Base64 (no '+', '/', or '=' padding). */
function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes a URL-safe Base64 string back into UTF-8 text. */
function fromBase64Url(encoded: string): string {
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Serializes a custom Puzzle into a compact shareable token suitable for `?level=...` URLs.
 */
export function encodeCustomLevel(puzzle: Puzzle): string {
  let gridStr = '';
  for (let r = 0; r < puzzle.size; r++) {
    for (let c = 0; c < puzzle.size; c++) {
      const cell = puzzle.grid[r][c];
      switch (cell.type) {
        case 'emitter':
          gridStr += cell.dir ?? puzzle.emitter.dir;
          break;
        case 'target':
          gridStr += 'T';
          break;
        case 'wall':
          gridStr += '#';
          break;
        case 'hazard':
          gridStr += 'H';
          break;
        case 'bonus':
          gridStr += 'B';
          break;
        default:
          gridStr += '.';
          break;
      }
    }
  }

  const payload: EncodedLevelV1 = {
    v: 1,
    n: puzzle.label.slice(0, 32) || 'Custom Matrix',
    s: puzzle.size,
    p: puzzle.parNodes,
    m: puzzle.maxNodes,
    x: puzzle.maxSplitters,
    g: gridStr,
  };

  if (Object.keys(puzzle.solutionNodes).length > 0) {
    payload.sol = puzzle.solutionNodes;
  }

  return toBase64Url(JSON.stringify(payload));
}

/**
 * Decodes and validates a share token (or full URL containing `?level=...`) into a Puzzle.
 * Returns null if the token is malformed, corrupted, or violates board constraints.
 */
export function decodeCustomLevel(rawInput: string): Puzzle | null {
  try {
    let token = rawInput.trim();
    if (!token) return null;

    // Allow users to paste either a raw token OR a full share URL
    if (token.includes('level=')) {
      const match = token.match(/[?&]level=([^&#]+)/);
      if (!match) return null;
      token = decodeURIComponent(match[1]);
    }

    const parsed = JSON.parse(fromBase64Url(token)) as Partial<EncodedLevelV1>;
    if (parsed.v !== 1) return null;
    const size = parsed.s;
    if (typeof size !== 'number' || !Number.isInteger(size)) return null;
    if (typeof parsed.g !== 'string' || parsed.g.length !== size * size) return null;

    const grid: FixedCell[][] = [];
    for (let r = 0; r < size; r++) {
      const row: FixedCell[] = [];
      for (let c = 0; c < size; c++) {
        const ch = parsed.g[r * size + c];
        const cell = isDirection(ch) ? { type: 'emitter' as const, dir: ch } : CHAR_TO_CELL[ch];
        if (!cell) return null;
        row.push({ ...cell });
      }
      grid.push(row);
    }

    return normalizeCustomPuzzle(
      {
        size,
        grid,
        label: parsed.n,
        parNodes: parsed.p,
        maxNodes: parsed.m,
        maxSplitters: parsed.x,
        solutionNodes: parsed.sol,
      },
      `custom-${hashToken(token)}`
    );
  } catch {
    return null;
  }
}

/** Builds a shareable URL pointing to the current origin with `?level=<token>`. */
export function buildCustomShareUrl(puzzle: Puzzle): string {
  const token = encodeCustomLevel(puzzle);
  if (typeof window === 'undefined') return `?level=${token}`;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('level', token);
  return url.toString();
}

/** Builds a clean short URL pointing to the backend-stored puzzle (`?c=<shortId>`). */
export function buildShortCustomShareUrl(shortId: string): string {
  if (typeof window === 'undefined') return `?c=${shortId}`;
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('c', shortId);
  return url.toString();
}
