import { DIR_DELTA, reflectBackslash, reflectSlash, simulateCircuit, splitPerpendicular } from './raytrace.ts';
import { coordKey } from './types.ts';
import type {
  Coord,
  Difficulty,
  Direction,
  FixedCell,
  PlacedNodes,
  Puzzle,
  ToolType,
} from './types.ts';

/** FNV-1a 32-bit string hash used to turn human-readable date/seed keys into PRNG seeds. */
function hashString(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Deterministic Mulberry32 PRNG.
 * Guarantees every player around the world gets the exact same Daily Matrix for a given date.
 */
function createRng(seed: string): () => number {
  let a = hashString(seed) || 1;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

/** Fisher-Yates shuffle using our deterministic PRNG. */
function shuffle<T>(rng: () => number, arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

interface DifficultyConfig {
  size: number;
  targets: number;
  splitters: number;
  minPar: number;
  maxPar: number;
  walls: number;
  hazards: number;
  bonuses: number;
  varied?: boolean;
}

/**
 * Date cutoff so historical/active Daily boards prior to 2026-12-04 preserve their exact layouts,
 * while 2026-12-04 onward use higher-variety Daily difficulty profiles.
 */
export const DAILY_VARIETY_START_DATE = '2026-12-04';

const DIFFICULTY_CONFIG: Record<Difficulty, DifficultyConfig> = {
  warmup: {
    size: 5,
    targets: 2,
    splitters: 1,
    minPar: 3,
    maxPar: 4,
    walls: 2,
    hazards: 2,
    bonuses: 1,
  },
  daily: {
    size: 6,
    targets: 3,
    splitters: 2,
    minPar: 4,
    maxPar: 6,
    walls: 4,
    hazards: 3,
    bonuses: 1,
  },
  expert: {
    size: 7,
    targets: 4,
    splitters: 3,
    minPar: 5,
    maxPar: 8,
    walls: 6,
    hazards: 4,
    bonuses: 2,
  },
  mega: {
    size: 9,
    targets: 5,
    splitters: 4,
    minPar: 7,
    maxPar: 12,
    walls: 10,
    hazards: 6,
    bonuses: 2,
  },
};

/**
 * Selects a seeded Daily configuration that spans easier breezy puzzles (~30%),
 * balanced puzzles (~42%), and tougher multi-target/high-par puzzles (~28%).
 */
function resolveDifficultyConfig(
  seed: string,
  difficulty: Difficulty,
  meta: { dateKey?: string }
): DifficultyConfig {
  if (difficulty !== 'daily') {
    return DIFFICULTY_CONFIG[difficulty];
  }
  if (meta.dateKey && meta.dateKey < DAILY_VARIETY_START_DATE) {
    return DIFFICULTY_CONFIG.daily;
  }

  const profileRng = createRng(`${seed}:${difficulty}:variety-v2`);
  const roll = profileRng();

  if (roll < 0.3) {
    // Easier / breezy Daily (~30%): fewer targets, 0–2 mines, shorter par 2–4
    const targets = profileRng() < 0.65 ? 2 : 3;
    const splitters = targets === 2 ? 1 : profileRng() < 0.55 ? 1 : 2;
    return {
      size: 6,
      targets,
      splitters,
      minPar: 2,
      maxPar: 4,
      walls: randInt(profileRng, 1, 3),
      hazards: randInt(profileRng, 1, 2),
      bonuses: 1,
      varied: true,
    };
  }

  if (roll < 0.72) {
    // Classic / balanced Daily (~42%)
    return {
      size: 6,
      targets: 3,
      splitters: profileRng() < 0.35 ? 1 : 2,
      minPar: 3,
      maxPar: 5,
      walls: randInt(profileRng, 3, 5),
      hazards: randInt(profileRng, 2, 4),
      bonuses: 1,
      varied: true,
    };
  }

  // Tougher / tactical Daily (~28%): 3–4 targets, higher par 5–7, extra traps & walls
  const targets = profileRng() < 0.5 ? 4 : 3;
  const splitters = targets === 4 ? randInt(profileRng, 2, 3) : randInt(profileRng, 1, 3);
  return {
    size: 6,
    targets,
    splitters,
    minPar: 5,
    maxPar: 7,
    walls: targets === 4 ? randInt(profileRng, 2, 4) : randInt(profileRng, 4, 6),
    hazards: targets === 4 ? randInt(profileRng, 2, 4) : randInt(profileRng, 3, 5),
    bonuses: targets === 4 ? 1 : profileRng() < 0.4 ? 2 : 1,
    varied: true,
  };
}

interface Tip {
  r: number;
  c: number;
  dir: Direction;
  bounces: number;
}

function inBounds(r: number, c: number, size: number): boolean {
  return r >= 0 && r < size && c >= 0 && c < size;
}

/** Places the emitter on one of the outer edges, pointing inward into the matrix. */
function pickEmitter(
  rng: () => number,
  size: number,
  allowCorners = false
): { r: number; c: number; dir: Direction } {
  const side = randInt(rng, 0, 3);
  const offset = allowCorners ? randInt(rng, 0, size - 1) : randInt(rng, 1, size - 2);
  switch (side) {
    case 0:
      return { r: 0, c: offset, dir: 'S' };
    case 1:
      return { r: size - 1, c: offset, dir: 'N' };
    case 2:
      return { r: offset, c: 0, dir: 'E' };
    default:
      return { r: offset, c: size - 1, dir: 'W' };
  }
}

/**
 * Constructive "Solution-First" Puzzle Builder:
 * 1. Places an emitter and grows a branching tree of laser paths using mirrors & splitters.
 * 2. Tracks `rayCells` (every tile traversed straight by an existing ray) so new nodes/targets
 *    are never placed on top of an earlier straight ray—preventing accidental self-interference.
 * 3. Places Target Receptors at branch tips (requiring >= 1 bounce so no target is a straight freebie).
 * 4. Places Bonus Crystals along bounced straight segments.
 * 5. Places Hazards and Walls outside the solution rays (prioritizing cells 1 step past mirrors
 *    so overshooting feels tactile and punishes blind splitter spam).
 * 6. Runs `simulateCircuit` verification to confirm solvability, 0 freebies, and no 1-node shortcuts.
 */
function tryBuildPuzzle(
  rng: () => number,
  seed: string,
  difficulty: Difficulty,
  cfg: DifficultyConfig,
  meta: { label: string; dateKey?: string; puzzleNumber?: number }
): Puzzle | null {
  const size = cfg.size;
  const varied = Boolean(cfg.varied);
  const dfsChance = varied ? 0.15 + rng() * 0.65 : 0;
  const spaceBias = varied ? 0.45 + rng() * 0.45 : 0.78;
  const splitChanceEarly = varied ? 0.45 + rng() * 0.42 : 0.72;
  const splitChanceBase = varied ? 0.25 + rng() * 0.45 : 0.45;

  const grid: FixedCell[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => ({ type: 'empty' }))
  );

  const emitter = pickEmitter(rng, size, varied && rng() < 0.35);
  grid[emitter.r][emitter.c] = { type: 'emitter', dir: emitter.dir };

  const solutionNodes: PlacedNodes = {};
  const targets: Coord[] = [];
  const targetKeys = new Set<string>();
  const rayCells = new Set<string>(); // cells passed straight through by any solution ray
  const straightBonusCandidates: Coord[] = [];
  const overshootCells: Coord[] = []; // cells 1 step past a mirror/splitter (ideal for hazards)

  rayCells.add(coordKey(emitter.r, emitter.c));

  const tips: Tip[] = [{ r: emitter.r, c: emitter.c, dir: emitter.dir, bounces: 0 }];
  let splittersUsed = 0;
  let mirrorsUsed = 0;

  let guard = 0;
  while (tips.length > 0 && guard < 70) {
    guard++;
    const tip = varied && rng() < dfsChance ? tips.pop()! : tips.shift()!;
    const delta = DIR_DELTA[tip.dir];

    // Collect open cells along `tip.dir` until hitting a boundary or placed fixture.
    const walkCells: Coord[] = [];
    let cr = tip.r;
    let cc = tip.c;
    while (true) {
      cr += delta.r;
      cc += delta.c;
      if (!inBounds(cr, cc, size)) break;
      const key = coordKey(cr, cc);
      if (
        grid[cr][cc].type !== 'empty' ||
        solutionNodes[key] !== undefined ||
        targetKeys.has(key)
      ) {
        break;
      }
      walkCells.push({ r: cr, c: cc });
    }

    if (walkCells.length === 0) {
      return null;
    }

    // Only stop on cells not already traversed straight by an earlier ray.
    const validStops: number[] = [];
    for (let i = 0; i < walkCells.length; i++) {
      const key = coordKey(walkCells[i].r, walkCells[i].c);
      if (!rayCells.has(key)) {
        validStops.push(i);
      }
    }

    if (validStops.length === 0) {
      return null;
    }

    const totalPotentialBranches = targets.length + tips.length + 1;
    const needMoreBranches = totalPotentialBranches < cfg.targets;
    const canTerminateHere =
      tip.bounces >= 1 &&
      (!needMoreBranches || splittersUsed >= cfg.splitters) &&
      targets.length + tips.length < cfg.targets + 1;

    // Choose whether to split (to create more ray tips), bend with a mirror, or end at a target.
    let action: 'split' | 'mirror' | 'target' = 'mirror';

    if (needMoreBranches && splittersUsed < cfg.splitters && tip.bounces >= 1 && rng() < splitChanceEarly) {
      action = 'split';
    } else if (needMoreBranches && splittersUsed < cfg.splitters && rng() < splitChanceBase) {
      action = 'split';
    } else if (
      tip.bounces >= 1 &&
      !needMoreBranches &&
      (mirrorsUsed + splittersUsed >= cfg.minPar || tip.bounces >= 2 || rng() < 0.55)
    ) {
      action = 'target';
    } else if (mirrorsUsed + splittersUsed >= cfg.maxPar && canTerminateHere) {
      action = 'target';
    } else {
      action = 'mirror';
    }

    // Bias toward stepping at least 1 empty tile before turning so beams look spacious.
    const preferredStops = validStops.filter((idx) => idx >= 1);
    const pool = preferredStops.length > 0 && rng() < spaceBias ? preferredStops : validStops;
    const stopIdx = pool[randInt(rng, 0, pool.length - 1)];
    const stop = walkCells[stopIdx];
    const stopKey = coordKey(stop.r, stop.c);

    // Reserve traversed cells so later branches don't drop obstacles on top of this ray.
    for (let i = 0; i < stopIdx; i++) {
      const c = walkCells[i];
      rayCells.add(coordKey(c.r, c.c));
      if (tip.bounces >= 1) {
        straightBonusCandidates.push(c);
      }
    }

    // Track the tile immediately behind this stop for strategic hazard/wall placement.
    const overR = stop.r + delta.r;
    const overC = stop.c + delta.c;
    if (inBounds(overR, overC, size)) {
      overshootCells.push({ r: overR, c: overC });
    }

    if (action === 'target') {
      if (tip.bounces === 0) return null;
      grid[stop.r][stop.c] = { type: 'target' };
      targets.push(stop);
      targetKeys.add(stopKey);
      continue;
    }

    if (action === 'split') {
      const [d1, d2] = splitPerpendicular(tip.dir);
      const next1 = { r: stop.r + DIR_DELTA[d1].r, c: stop.c + DIR_DELTA[d1].c };
      const next2 = { r: stop.r + DIR_DELTA[d2].r, c: stop.c + DIR_DELTA[d2].c };
      if (
        !inBounds(next1.r, next1.c, size) ||
        !inBounds(next2.r, next2.c, size) ||
        grid[next1.r][next1.c].type !== 'empty' ||
        grid[next2.r][next2.c].type !== 'empty'
      ) {
        action = 'mirror';
      } else {
        solutionNodes[stopKey] = 'splitter';
        splittersUsed++;
        tips.push({ r: stop.r, c: stop.c, dir: d1, bounces: tip.bounces + 1 });
        tips.push({ r: stop.r, c: stop.c, dir: d2, bounces: tip.bounces + 1 });
        continue;
      }
    }

    // Place a `/` or `\` mirror whose reflected direction still has open space ahead.
    const mirrorOptions: ToolType[] = shuffle(rng, ['slash', 'backslash']);
    let placedMirror = false;
    for (const m of mirrorOptions) {
      const outDir = m === 'slash' ? reflectSlash(tip.dir) : reflectBackslash(tip.dir);
      const nr = stop.r + DIR_DELTA[outDir].r;
      const nc = stop.c + DIR_DELTA[outDir].c;
      if (inBounds(nr, nc, size) && grid[nr][nc].type === 'empty') {
        solutionNodes[stopKey] = m;
        mirrorsUsed++;
        tips.push({ r: stop.r, c: stop.c, dir: outDir, bounces: tip.bounces + 1 });
        placedMirror = true;
        break;
      }
    }

    if (!placedMirror) {
      if (tip.bounces >= 1 && targets.length < cfg.targets) {
        grid[stop.r][stop.c] = { type: 'target' };
        targets.push(stop);
        targetKeys.add(stopKey);
      } else {
        return null;
      }
    }
  }

  if (targets.length !== cfg.targets) {
    return null;
  }

  const parNodes = Object.keys(solutionNodes).length;
  if (parNodes < cfg.minPar || parNodes > cfg.maxPar) {
    return null;
  }

  // Place optional Bonus Crystal(s) on bounced straight segments of the solution.
  const bonuses: Coord[] = [];
  const uniqueBonusSpots = shuffle(
    rng,
    straightBonusCandidates.filter((c, idx, self) => {
      const k = coordKey(c.r, c.c);
      return (
        grid[c.r][c.c].type === 'empty' &&
        solutionNodes[k] === undefined &&
        self.findIndex((x) => x.r === c.r && x.c === c.c) === idx
      );
    })
  );

  for (const spot of uniqueBonusSpots) {
    if (bonuses.length >= cfg.bonuses) break;
    grid[spot.r][spot.c] = { type: 'bonus' };
    bonuses.push(spot);
  }

  const draftPuzzle: Puzzle = {
    id: `${difficulty}-${seed}`,
    label: meta.label,
    dateKey: meta.dateKey,
    puzzleNumber: meta.puzzleNumber,
    difficulty,
    size,
    emitter,
    grid,
    targets,
    bonuses,
    parNodes,
    maxNodes: parNodes + 1,
    maxSplitters: Math.max(1, splittersUsed),
    solutionNodes,
  };

  // Run the raytracer on the candidate solution to collect all cells touched by solution rays.
  const solSim = simulateCircuit(draftPuzzle, solutionNodes);
  if (!solSim.solved || !solSim.bonusComplete) {
    return null;
  }

  // Only place hazards & walls on cells completely untouched by the solution beam.
  const safeEmpty: Coord[] = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const k = coordKey(r, c);
      if (grid[r][c].type === 'empty' && !solSim.beamCells.has(k) && solutionNodes[k] === undefined) {
        safeEmpty.push({ r, c });
      }
    }
  }

  const overshootKeys = new Set(overshootCells.map((c) => coordKey(c.r, c.c)));
  const overshootBias = varied ? 0.35 + rng() * 0.65 : 1;
  const orderedNonOvershoot = shuffle(
    rng,
    safeEmpty.filter((c) => !overshootKeys.has(coordKey(c.r, c.c)))
  );
  const orderedOvershoot = shuffle(
    rng,
    safeEmpty.filter((c) => overshootKeys.has(coordKey(c.r, c.c)))
  );
  const prioritized =
    rng() < overshootBias
      ? [...orderedOvershoot, ...orderedNonOvershoot]
      : shuffle(rng, safeEmpty);

  const initialRaySim = simulateCircuit(draftPuzzle, {});

  let hazardsPlaced = 0;
  let wallsPlaced = 0;
  for (const cell of prioritized) {
    const cellKey = coordKey(cell.r, cell.c);
    const onInitialRay = initialRaySim.beamCells.has(cellKey);
    const preferWallFirst = varied && rng() < 0.38;
    if (preferWallFirst && wallsPlaced < cfg.walls) {
      grid[cell.r][cell.c] = { type: 'wall' };
      wallsPlaced++;
    } else if (!onInitialRay && hazardsPlaced < cfg.hazards) {
      grid[cell.r][cell.c] = { type: 'hazard' };
      hazardsPlaced++;
    } else if (wallsPlaced < cfg.walls) {
      grid[cell.r][cell.c] = { type: 'wall' };
      wallsPlaced++;
    } else if (hazardsPlaced < cfg.hazards && !onInitialRay) {
      grid[cell.r][cell.c] = { type: 'hazard' };
      hazardsPlaced++;
    } else if (wallsPlaced >= cfg.walls && hazardsPlaced >= cfg.hazards) {
      break;
    }
  }

  // Final quality checks: solvable with solutionNodes, 0 targets/hazards hit empty, no 1-node win.
  const finalSol = simulateCircuit(draftPuzzle, solutionNodes);
  if (!finalSol.solved || !finalSol.bonusComplete) {
    return null;
  }

  const emptySim = simulateCircuit(draftPuzzle, {});
  if (emptySim.litTargets.size > 0 || emptySim.shortCircuit) {
    return null;
  }

  const tools: ToolType[] = ['slash', 'backslash', 'splitter'];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c].type !== 'empty') continue;
      for (const t of tools) {
        const testSim = simulateCircuit(draftPuzzle, { [coordKey(r, c)]: t });
        if (testSim.solved) {
          return null;
        }
      }
    }
  }

  return draftPuzzle;
}

/**
 * Generates a deterministic, verified-solvable Puzzle for a given seed and difficulty.
 * Retries up to 600 seeds before falling back to a guaranteed hand-crafted puzzle.
 */
export function generatePuzzle(
  seed: string,
  difficulty: Difficulty,
  meta: { label: string; dateKey?: string; puzzleNumber?: number }
): Puzzle {
  const cfg = resolveDifficultyConfig(seed, difficulty, meta);
  for (let attempt = 0; attempt < 600; attempt++) {
    const rng = createRng(`${seed}:${difficulty}:${attempt}`);
    const puzzle = tryBuildPuzzle(rng, seed, difficulty, cfg, meta);
    if (puzzle) return puzzle;
  }

  // Fallback with base balanced config if a particularly tight varied profile missed 600 tries
  if (cfg.varied) {
    const baseCfg = DIFFICULTY_CONFIG[difficulty];
    for (let attempt = 600; attempt < 1000; attempt++) {
      const rng = createRng(`${seed}:${difficulty}:${attempt}`);
      const puzzle = tryBuildPuzzle(rng, seed, difficulty, baseCfg, meta);
      if (puzzle) return puzzle;
    }
  }

  return buildFallbackPuzzle(seed, difficulty, meta);
}

/**
 * Hand-crafted deterministic fallback, used only if every seeded attempt above misses.
 * Exported so tests can check its solution directly, since normal generation never reaches it.
 *
 * Solution path: the emitter fires S, `\` at (2,1) turns it E into the splitter at (2,2), which
 * sends one ray S into the (4,2) goal and one N into `/` at (0,2), which turns it E through
 * the (0,3) bonus into the (0,4) goal.
 */
export function buildFallbackPuzzle(
  seed: string,
  difficulty: Difficulty,
  meta: { label: string; dateKey?: string; puzzleNumber?: number }
): Puzzle {
  const fallbackSize = DIFFICULTY_CONFIG[difficulty].size;
  const grid: FixedCell[][] = Array.from({ length: fallbackSize }, () =>
    Array.from({ length: fallbackSize }, () => ({ type: 'empty' }))
  );
  grid[0][1] = { type: 'emitter', dir: 'S' };
  grid[0][3] = { type: 'bonus' };
  grid[0][4] = { type: 'target' };
  grid[4][2] = { type: 'target' };
  grid[3][1] = { type: 'wall' };
  grid[3][3] = { type: 'hazard' };

  return {
    id: `${difficulty}-${seed}-fallback`,
    label: meta.label,
    dateKey: meta.dateKey,
    puzzleNumber: meta.puzzleNumber,
    difficulty,
    size: fallbackSize,
    emitter: { r: 0, c: 1, dir: 'S' },
    grid,
    targets: [
      { r: 0, c: 4 },
      { r: 4, c: 2 },
    ],
    bonuses: [{ r: 0, c: 3 }],
    parNodes: 3,
    maxNodes: 4,
    maxSplitters: 1,
    solutionNodes: {
      '2,1': 'backslash',
      '2,2': 'splitter',
      '0,2': 'slash',
    },
  };
}
