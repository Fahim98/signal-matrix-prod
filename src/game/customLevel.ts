import { coordKey } from './types.ts';
import type {
  Coord,
  Difficulty,
  Direction,
  FixedCell,
  FixedCellType,
  PlacedNodes,
  Puzzle,
  ToolType,
} from './types.ts';

export const MIN_CUSTOM_SIZE = 5;
export const MAX_CUSTOM_SIZE = 9;

const CELL_TYPES: readonly FixedCellType[] = ['empty', 'emitter', 'target', 'wall', 'hazard', 'bonus'];
const DIRECTIONS: readonly Direction[] = ['N', 'E', 'S', 'W'];
const TOOLS: readonly ToolType[] = ['slash', 'backslash', 'splitter'];
const COORD_KEY_RE = /^(\d+),(\d+)$/;

function isCellType(value: unknown): value is FixedCellType {
  return CELL_TYPES.includes(value as FixedCellType);
}

export function isDirection(value: unknown): value is Direction {
  return DIRECTIONS.includes(value as Direction);
}

function isTool(value: unknown): value is ToolType {
  return TOOLS.includes(value as ToolType);
}

/** Rounds and clamps a numeric field, using `fallback` when it is absent or not a finite number. */
function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function difficultyForSize(size: number): Difficulty {
  if (size === 5) return 'warmup';
  if (size === 7) return 'expert';
  if (size >= 9) return 'mega';
  return 'daily';
}

/**
 * Turns untrusted custom-level data (an API body, a stored row, or a decoded share token)
 * into a well-formed Puzzle, or returns null if it can't be played.
 *
 * Only `grid` is trusted for layout: `emitter`, `targets`, and `bonuses` are always derived
 * from it, so a payload can't describe one board and render another. Limits are clamped and
 * solution nodes are kept only when they sit on an empty in-bounds cell.
 */
export function normalizeCustomPuzzle(raw: unknown, id: string): Puzzle | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;

  const size = input.size;
  if (
    typeof size !== 'number' ||
    !Number.isInteger(size) ||
    size < MIN_CUSTOM_SIZE ||
    size > MAX_CUSTOM_SIZE
  ) {
    return null;
  }
  const rows = input.grid;
  if (!Array.isArray(rows) || rows.length !== size) return null;

  const grid: FixedCell[][] = [];
  const targets: Coord[] = [];
  const bonuses: Coord[] = [];
  let emitter: Puzzle['emitter'] | null = null;

  for (let r = 0; r < size; r++) {
    const row: unknown = rows[r];
    if (!Array.isArray(row) || row.length !== size) return null;
    const outRow: FixedCell[] = [];
    for (let c = 0; c < size; c++) {
      const cell: unknown = row[c];
      if (!cell || typeof cell !== 'object') return null;
      const { type, dir } = cell as { type?: unknown; dir?: unknown };
      if (!isCellType(type)) return null;
      if (type === 'emitter') {
        if (emitter || !isDirection(dir)) return null;
        emitter = { r, c, dir };
        outRow.push({ type, dir });
        continue;
      }
      if (type === 'target') targets.push({ r, c });
      if (type === 'bonus') bonuses.push({ r, c });
      outRow.push({ type });
    }
    grid.push(outRow);
  }

  if (!emitter || targets.length === 0) return null;

  const maxNodes = clampInt(input.maxNodes, 1, 20, 6);
  const parNodes = clampInt(input.parNodes, 1, maxNodes, maxNodes);
  const maxSplitters = clampInt(input.maxSplitters, 0, 10, 2);
  const label =
    typeof input.label === 'string' && input.label.trim()
      ? input.label.trim().slice(0, 32)
      : 'Custom Matrix';

  const solutionNodes: PlacedNodes = {};
  const rawSolution = input.solutionNodes;
  if (rawSolution && typeof rawSolution === 'object' && !Array.isArray(rawSolution)) {
    for (const [key, tool] of Object.entries(rawSolution)) {
      if (!isTool(tool)) continue;
      const match = COORD_KEY_RE.exec(key);
      if (!match) continue;
      const r = Number(match[1]);
      const c = Number(match[2]);
      if (coordKey(r, c) !== key || r >= size || c >= size) continue;
      if (grid[r][c].type !== 'empty') continue;
      solutionNodes[key] = tool;
    }
  }

  return {
    id,
    label,
    difficulty: difficultyForSize(size),
    size,
    emitter,
    grid,
    targets,
    bonuses,
    parNodes,
    maxNodes,
    maxSplitters,
    solutionNodes,
    isCustom: true,
  };
}
