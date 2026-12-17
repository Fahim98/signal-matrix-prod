/**
 * Cardinal directions a laser beam can travel on the grid.
 * N = North (up), E = East (right), S = South (down), W = West (left).
 */
export type Direction = 'N' | 'E' | 'S' | 'W';

/**
 * Optical tools the player can place on empty tiles to redirect or split beams.
 * - 'slash' (/): reflects 90° (N<->E, S<->W)
 * - 'backslash' (\): reflects 90° (N<->W, S<->E)
 * - 'splitter' (❖): splits 1 incoming ray into both perpendicular directions
 */
export type ToolType = 'slash' | 'backslash' | 'splitter';

/**
 * Immutable terrain/fixture types defined by a puzzle layout.
 */
export type FixedCellType = 'empty' | 'emitter' | 'target' | 'wall' | 'hazard' | 'bonus';

/** Zero-indexed row (r) and column (c) coordinate on the grid. */
export interface Coord {
  r: number;
  c: number;
}

/** Static cell definition inside Puzzle.grid. */
export interface FixedCell {
  type: FixedCellType;
  /** Firing direction; only populated when type === 'emitter'. */
  dir?: Direction;
}

/**
 * Sparse map of player-placed optical tools keyed by `"r,c"`.
 * Keeping placements separate from Puzzle.grid makes reset/undo/serialization O(placed).
 */
export type PlacedNodes = Record<string, ToolType>;

/** Puzzle difficulty preset (determines grid size, targets, and splitter budget). */
export type Difficulty = 'warmup' | 'daily' | 'expert' | 'mega';

/** Complete definition of a playable Signal Matrix puzzle. */
export interface Puzzle {
  id: string;
  label: string;
  dateKey?: string;
  puzzleNumber?: number;
  difficulty: Difficulty;
  size: number;
  emitter: { r: number; c: number; dir: Direction };
  grid: FixedCell[][];
  targets: Coord[];
  bonuses: Coord[];
  /** Target node count for an "On Par" / 3-bolt rating. */
  parNodes: number;
  /** Hard cap on how many optical nodes the player may place at once. */
  maxNodes: number;
  /** Hard cap on how many splitter prisms the player may place at once. */
  maxSplitters: number;
  /** Verified optimal placement used for Hint reveals (empty for unverified custom levels). */
  solutionNodes: PlacedNodes;
  /** True when loaded from the Level Editor or a shared URL. */
  isCustom?: boolean;
  /** Short database ID when loaded from `/api/levels/:shortId`. */
  shortId?: string;
}

/** A single straight-line laser segment produced by the raytracer for SVG rendering. */
export interface BeamSegment {
  from: Coord;
  to: Coord;
  dir: Direction;
  /** True if the ray exited the outer boundary of the grid rather than hitting a cell. */
  terminatedAtEdge: boolean;
  hitHazard: boolean;
  hitTarget: boolean;
}

/** Full evaluation result returned by simulateCircuit(). */
export interface SimulationResult {
  segments: BeamSegment[];
  litTargets: Set<string>;
  litBonuses: Set<string>;
  hitHazards: Set<string>;
  beamCells: Set<string>;
  /** True when any ray touches an Overload Mine; blocks victory. */
  shortCircuit: boolean;
  /** True when all targets are energized and no hazard was hit. */
  solved: boolean;
  /** True when solved AND every optional bonus crystal on the board is energized. */
  bonusComplete: boolean;
}

/** Persistent player telemetry for Daily Matrix mode stored in localStorage / backend DB. */
export interface DailyStats {
  played: number;
  won: number;
  currentStreak: number;
  maxStreak: number;
  optimalCount: number;
  lastSolvedDate: string | null;
  history: Record<
    string,
    {
      nodesUsed: number;
      parNodes: number;
      elapsedSec: number;
      bonusComplete: boolean;
      hintsUsed: number;
      score?: number;
      bolts?: 1 | 2 | 3;
    }
  >;
}

export interface CommunityBucket {
  id: string;
  label: string;
  count: number;
  pct: number;
  isUserBucket: boolean;
}

export interface CommunityComparison {
  dateKey: string;
  /** Rows the comparison is computed from (real solvers, plus the sample baseline if included). */
  totalPlayers: number;
  /** Real players who solved this day's puzzle. */
  realPlayers?: number;
  /** True while a synthetic baseline cohort is mixed in because few real players have solved yet. */
  includesSampleData?: boolean;
  avgTimeSec: number;
  medianTimeSec: number;
  avgNodes: number;
  avgScore: number;
  parRatePct: number;
  bonusRatePct: number;
  userPercentile: number | null;
  userScorePercentile: number | null;
  userResult: {
    elapsedSec: number;
    nodesUsed: number;
    parNodes: number;
    bonusComplete: boolean;
    hintsUsed: number;
    score: number;
    bolts: 1 | 2 | 3;
  } | null;
  timeBuckets: CommunityBucket[];
  pieceBuckets: CommunityBucket[];
  tierBuckets: CommunityBucket[];
}

export interface DailySessionState {
  dateKey: string;
  started: boolean;
  startedAt: number | null;
  lastHintAt?: number | null;
  hintCooldownSec?: number;
  serverNow?: number;
  placed: PlacedNodes;
  hintsUsed: number;
  completed: boolean;
  elapsedSec: number;
  nodesUsed: number | null;
  bonusComplete: boolean;
}

/** Converts (r, c) coordinates into a canonical map/set key like `"2,4"`. */
export function coordKey(r: number, c: number): string {
  return `${r},${c}`;
}

/** Parses a `"r,c"` key back into numeric row and column coordinates. */
export function parseKey(key: string): Coord {
  const [r, c] = key.split(',').map(Number);
  return { r, c };
}
