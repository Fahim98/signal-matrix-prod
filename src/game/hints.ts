import { simulateCircuit } from './raytrace.ts';
import type { PlacedNodes, Puzzle, ToolType } from './types.ts';

export interface HintSelection {
  key: string;
  tool: ToolType;
  nextPlaced: PlacedNodes;
  /**
   * 'place' adds a solution piece at `key`; 'remove' takes away the extra (non-solution) piece
   * at `key` that blocks a board whose solution pieces are all already placed.
   */
  action: 'place' | 'remove';
}

/**
 * Called when every solution piece is placed but the board still isn't solved, which means an
 * extra player-placed piece is diverting the beam. Picks the extra piece whose removal helps most.
 */
function pickBlockingPieceToRemove(puzzle: Puzzle, placed: PlacedNodes): HintSelection | null {
  const extras = Object.entries(placed).filter(([key, tool]) => puzzle.solutionNodes[key] !== tool);
  if (extras.length === 0) return null;

  const ranked = extras.map(([key, tool]) => {
    const nextPlaced: PlacedNodes = { ...placed };
    delete nextPlaced[key];
    const sim = simulateCircuit(puzzle, nextPlaced);
    return {
      key,
      tool,
      nextPlaced,
      solves: sim.solved,
      hazardsCount: sim.hitHazards.size,
      litTargets: sim.litTargets.size,
    };
  });

  ranked.sort((a, b) => {
    if (a.solves !== b.solves) return a.solves ? -1 : 1;
    if (a.hazardsCount !== b.hazardsCount) return a.hazardsCount - b.hazardsCount;
    return b.litTargets - a.litTargets;
  });

  const best = ranked[0];
  return { key: best.key, tool: best.tool, nextPlaced: best.nextPlaced, action: 'remove' };
}

/**
 * Applies a single solution node to `basePlaced`, evicting one off-solution node (or
 * off-solution splitter) if placing it would exceed the puzzle's `maxNodes` / `maxSplitters`.
 */
function applySolutionNode(puzzle: Puzzle, basePlaced: PlacedNodes, key: string, tool: ToolType): PlacedNodes {
  const next: PlacedNodes = { ...basePlaced };
  const isReplacingSameCell = next[key] !== undefined;

  if (!isReplacingSameCell && Object.keys(next).length >= puzzle.maxNodes) {
    const expendable = Object.keys(next).find((k) => puzzle.solutionNodes[k] !== next[k]);
    if (expendable) delete next[expendable];
  }

  if (
    tool === 'splitter' &&
    next[key] !== 'splitter' &&
    Object.values(next).filter((t) => t === 'splitter').length >= puzzle.maxSplitters
  ) {
    const extraSplitter = Object.keys(next).find(
      (k) => next[k] === 'splitter' && puzzle.solutionNodes[k] !== 'splitter'
    );
    if (extraSplitter) delete next[extraSplitter];
  }

  next[key] = tool;
  return next;
}

/**
 * Selects the best next hint node from `puzzle.solutionNodes` while skipping any node
 * that would shoot the active laser directly into an Overload Mine (`shortCircuit`).
 *
 * Why: Upstream mirrors/splitters often point toward a downstream mirror that has an
 * Overload Mine right behind it. Placing the downstream mirror first (when it isn't on the
 * live beam yet) keeps the circuit hazard-free at every single hint step.
 */
export function pickSafeNextHint(puzzle: Puzzle, placed: PlacedNodes): HintSelection | null {
  const missing = Object.entries(puzzle.solutionNodes).filter(([key, tool]) => placed[key] !== tool);
  const currentSim = simulateCircuit(puzzle, placed);
  if (missing.length === 0) {
    return currentSim.solved ? null : pickBlockingPieceToRemove(puzzle, placed);
  }

  interface CandidateScore {
    key: string;
    tool: ToolType;
    nextPlaced: PlacedNodes;
    shortCircuit: boolean;
    hazardsCount: number;
    targetsGain: number;
    onActiveBeam: boolean;
    solves: boolean;
  }

  const evaluated: CandidateScore[] = missing.map(([key, tool]) => {
    const nextPlaced = applySolutionNode(puzzle, placed, key, tool);
    const nextSim = simulateCircuit(puzzle, nextPlaced);
    return {
      key,
      tool,
      nextPlaced,
      shortCircuit: nextSim.shortCircuit,
      hazardsCount: nextSim.hitHazards.size,
      targetsGain: nextSim.litTargets.size - currentSim.litTargets.size,
      onActiveBeam: currentSim.beamCells.has(key),
      solves: nextSim.solved,
    };
  });

  // 1. Prefer candidates that keep the circuit completely hazard-free.
  const safeCandidates = evaluated.filter((c) => !c.shortCircuit);
  const pool = safeCandidates.length > 0 ? safeCandidates : evaluated;

  // 2. Rank candidates:
  //    a) Lowest hazard count (0 preferred)
  //    b) Solves immediately
  //    c) Lights up more targets
  //    d) Sits on the currently active beam (gives immediate visual laser feedback safely)
  pool.sort((a, b) => {
    if (a.hazardsCount !== b.hazardsCount) return a.hazardsCount - b.hazardsCount;
    if (a.solves !== b.solves) return a.solves ? -1 : 1;
    if (a.targetsGain !== b.targetsGain) return b.targetsGain - a.targetsGain;
    if (a.onActiveBeam !== b.onActiveBeam) return a.onActiveBeam ? -1 : 1;
    return 0;
  });

  const best = pool[0];
  return {
    key: best.key,
    tool: best.tool,
    nextPlaced: best.nextPlaced,
    action: 'place',
  };
}
