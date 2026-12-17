import { describe, expect, it } from 'vitest';
import {
  getPlayerId,
  looksLikeSharedPuzzleUrl,
  resolveSharedPuzzleInput,
  setPlayerId,
} from './api';
import {
  buildShareText,
  calculatePuzzleScore,
  computeLiveDailyElapsedSec,
  computeLiveHintCooldownSec,
  getCanonicalDateKey,
  getDailyPuzzle,
  getDailyPuzzleForDateKey,
  getMsUntilNextUtcMidnight,
  getPracticePuzzle,
  getPreviousDateKey,
  getPuzzleNumber,
  isValidDateKey,
  resolveDailyResumeState,
  validateDailyDateKey,
  validateDailyPlacements,
} from './daily';
import { normalizeCustomPuzzle } from './customLevel';
import { attachDailyRolloverWatcher } from './dailyRollover';
import { buildFallbackPuzzle } from './generator';
import { pickSafeNextHint } from './hints';
import { simulateCircuit } from './raytrace';
import { decodeCustomLevel, encodeCustomLevel } from './shareCode';
import type { DailySessionState, FixedCell, PlacedNodes, Puzzle } from './types';

function makeBlankPuzzle(size = 5): Puzzle {
  const grid: FixedCell[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => ({ type: 'empty' }))
  );
  return {
    id: 'test',
    label: 'Test',
    difficulty: 'warmup',
    size,
    emitter: { r: 0, c: 0, dir: 'E' },
    grid,
    targets: [],
    bonuses: [],
    parNodes: 2,
    maxNodes: 3,
    maxSplitters: 1,
    solutionNodes: {},
  };
}

describe('simulateCircuit', () => {
  it('reflects off slash and backslash mirrors and hits target', () => {
    const p = makeBlankPuzzle(5);
    p.grid[0][0] = { type: 'emitter', dir: 'E' };
    p.grid[4][3] = { type: 'target' };
    p.targets = [{ r: 4, c: 3 }];

    // (0,0) E -> (0,3) '\' -> goes S -> hits (4,3) target
    const sim = simulateCircuit(p, { '0,3': 'backslash' });
    expect(sim.solved).toBe(true);
    expect(sim.shortCircuit).toBe(false);
    expect(sim.litTargets.has('4,3')).toBe(true);
  });

  it('splits perpendicular beams and hits multiple targets', () => {
    const p = makeBlankPuzzle(5);
    p.emitter = { r: 2, c: 0, dir: 'E' };
    p.grid[2][0] = { type: 'emitter', dir: 'E' };
    p.grid[0][2] = { type: 'target' };
    p.grid[4][2] = { type: 'target' };
    p.targets = [
      { r: 0, c: 2 },
      { r: 4, c: 2 },
    ];

    const sim = simulateCircuit(p, { '2,2': 'splitter' });
    expect(sim.solved).toBe(true);
    expect(sim.litTargets.size).toBe(2);
  });

  it('short-circuits when any beam hits a hazard', () => {
    const p = makeBlankPuzzle(5);
    p.emitter = { r: 2, c: 0, dir: 'E' };
    p.grid[2][0] = { type: 'emitter', dir: 'E' };
    p.grid[0][2] = { type: 'target' };
    p.grid[4][2] = { type: 'hazard' };
    p.targets = [{ r: 0, c: 2 }];

    const sim = simulateCircuit(p, { '2,2': 'splitter' });
    expect(sim.shortCircuit).toBe(true);
    expect(sim.solved).toBe(false);
  });

  it('handles closed optical loops safely without infinite recursion', () => {
    const p = makeBlankPuzzle(5);
    p.emitter = { r: 2, c: 0, dir: 'E' };
    p.grid[2][0] = { type: 'emitter', dir: 'E' };
    p.grid[4][4] = { type: 'target' };
    p.targets = [{ r: 4, c: 4 }];

    const loopNodes: PlacedNodes = {
      '2,2': 'splitter', // E -> N & S
      '1,2': 'slash', // N -> E
      '1,4': 'backslash', // E -> S
      '3,4': 'slash', // S -> W
      '3,2': 'backslash', // W -> N -> back into splitter!
    };
    const sim = simulateCircuit(p, loopNodes);
    expect(sim.solved).toBe(false);
    expect(sim.segments.length).toBeGreaterThan(4);
  });
});

describe('puzzle generator', () => {
  it('generates 45 consecutive daily puzzles that are solvable, non-trivial, and have no 0-node freebies', () => {
    for (let i = 0; i < 45; i++) {
      const d = new Date(Date.UTC(2026, 11, 1 + i));
      const puzzle = getDailyPuzzle(d);

      expect(puzzle.id.endsWith('-fallback')).toBe(false);
      expect(puzzle.targets.length).toBeGreaterThanOrEqual(2);

      const emptySim = simulateCircuit(puzzle, {});
      expect(emptySim.litTargets.size).toBe(0);

      const solSim = simulateCircuit(puzzle, puzzle.solutionNodes);
      expect(solSim.solved).toBe(true);
      expect(solSim.bonusComplete).toBe(true);
      expect(solSim.shortCircuit).toBe(false);
    }
  });

  it('generates valid warmup, expert, and 9x9 mega puzzles', () => {
    for (let i = 1; i <= 10; i++) {
      for (const diff of ['warmup', 'expert', 'mega'] as const) {
        const p = getPracticePuzzle(diff, i);
        expect(p.id.endsWith('-fallback')).toBe(false);
        const solSim = simulateCircuit(p, p.solutionNodes);
        expect(solSim.solved).toBe(true);
        expect(solSim.bonusComplete).toBe(true);
      }
    }
  });
});

describe('custom level sharing codec', () => {
  it('round-trips a custom puzzle cleanly through encode/decode', () => {
    const base = getPracticePuzzle('daily', 3);
    base.label = 'Friend Trap';
    const token = encodeCustomLevel(base);
    const decoded = decodeCustomLevel(`https://example.com/?level=${token}`);

    expect(decoded).not.toBeNull();
    expect(decoded!.label).toBe('Friend Trap');
    expect(decoded!.size).toBe(base.size);
    expect(decoded!.emitter).toEqual(base.emitter);
    expect(decoded!.targets).toHaveLength(base.targets.length);
    expect(decoded!.targets).toEqual(expect.arrayContaining(base.targets));
    expect(decoded!.isCustom).toBe(true);
    expect(simulateCircuit(decoded!, decoded!.solutionNodes).solved).toBe(true);
  });

  it('rejects malformed or invalid level tokens safely', () => {
    expect(decodeCustomLevel('')).toBeNull();
    expect(decodeCustomLevel('not-valid-base64!!!')).toBeNull();
    expect(decodeCustomLevel('?level=e30')).toBeNull();
  });

  it('sanitizes missing splitter count and out-of-bounds hint solutions', () => {
    const token = btoa(
      JSON.stringify({
        v: 1,
        n: 'Sanitized',
        s: 5,
        p: 2,
        m: 3,
        g: 'S....' + '.....'.repeat(3) + '....T',
        sol: { '99,99': 'slash', '0,0': 'slash', '4,4': 'splitter', '2,2': 'slash' },
      })
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const decoded = decodeCustomLevel(token);
    expect(decoded).not.toBeNull();
    expect(decoded!.maxSplitters).toBe(2);
    expect(decoded!.solutionNodes).toEqual({ '2,2': 'slash' });
  });
});

describe('safe hint selector', () => {
  it('skips upstream nodes that throw the beam directly into an overload mine', () => {
    const p = makeBlankPuzzle(5);
    p.emitter = { r: 0, c: 1, dir: 'S' };
    p.grid[0][1] = { type: 'emitter', dir: 'S' };
    p.grid[2][4] = { type: 'hazard' };
    p.grid[0][3] = { type: 'target' };
    p.targets = [{ r: 0, c: 3 }];
    p.parNodes = 2;
    p.maxNodes = 3;
    // Insertion order intentionally puts the dangerous upstream mirror first
    p.solutionNodes = {
      '2,1': 'backslash',
      '2,3': 'slash',
    };

    const h1 = pickSafeNextHint(p, {});
    expect(h1).not.toBeNull();
    expect(h1!.key).toBe('2,3');
    expect(simulateCircuit(p, h1!.nextPlaced).shortCircuit).toBe(false);

    const h2 = pickSafeNextHint(p, h1!.nextPlaced);
    expect(h2).not.toBeNull();
    expect(h2!.key).toBe('2,1');
    const finalSim = simulateCircuit(p, h2!.nextPlaced);
    expect(finalSim.shortCircuit).toBe(false);
    expect(finalSim.solved).toBe(true);
  });

  it('never short-circuits across step-by-step hints on 100 generated boards', () => {
    const samples = [
      ...Array.from({ length: 30 }, (_, i) => getPracticePuzzle('daily', i + 1)),
      ...Array.from({ length: 30 }, (_, i) => getPracticePuzzle('warmup', i + 1)),
      ...Array.from({ length: 20 }, (_, i) => getPracticePuzzle('expert', i + 1)),
      ...Array.from({ length: 20 }, (_, i) => getPracticePuzzle('mega', i + 1)),
    ];

    for (const p of samples) {
      let current: PlacedNodes = {};
      for (let step = 0; step < Object.keys(p.solutionNodes).length + 2; step++) {
        const next = pickSafeNextHint(p, current);
        if (!next) break;
        current = next.nextPlaced;
        const sim = simulateCircuit(p, current);
        expect(sim.shortCircuit).toBe(false);
        if (sim.solved) break;
      }
      expect(simulateCircuit(p, current).solved).toBe(true);
    }
  });
});

describe('star and bolt tier scoring', () => {
  it('rewards optimal runs with 100 pts / 3 bolts and penalizes hints', () => {
    expect(
      calculatePuzzleScore({ nodesUsed: 4, parNodes: 4, bonusComplete: true, hintsUsed: 0 })
    ).toEqual({
      score: 100,
      bolts: 3,
      boltEmoji: '⚡⚡⚡',
      onPar: true,
      hintPenalty: 0,
    });

    // 1 hint: -15 pts and capped at 2 bolts even if On Par + Star
    expect(
      calculatePuzzleScore({ nodesUsed: 4, parNodes: 4, bonusComplete: true, hintsUsed: 1 })
    ).toEqual({
      score: 85,
      bolts: 2,
      boltEmoji: '⚡⚡',
      onPar: true,
      hintPenalty: 15,
    });

    // 2 hints: -30 pts and capped at 1 bolt
    expect(
      calculatePuzzleScore({ nodesUsed: 4, parNodes: 4, bonusComplete: true, hintsUsed: 2 })
    ).toEqual({
      score: 70,
      bolts: 1,
      boltEmoji: '⚡',
      onPar: true,
      hintPenalty: 30,
    });

    // Over Par + missed star + heavy hints clamps safely at 10 pts
    expect(
      calculatePuzzleScore({ nodesUsed: 6, parNodes: 4, bonusComplete: false, hintsUsed: 5 })
    ).toEqual({
      score: 10,
      bolts: 1,
      boltEmoji: '⚡',
      onPar: false,
      hintPenalty: 75,
    });
  });
});

describe('canonical UTC daily dates and placement validation', () => {
  it('validates strict YYYY-MM-DD calendar dates and computes UTC previous days cleanly', () => {
    expect(isValidDateKey('2026-01-01')).toBe(true);
    expect(isValidDateKey('2028-02-29')).toBe(true);
    expect(isValidDateKey('2026-02-29')).toBe(false);
    expect(isValidDateKey('2026-02-30')).toBe(false);
    expect(isValidDateKey('2026-04-31')).toBe(false);
    expect(isValidDateKey('2026-13-01')).toBe(false);
    expect(isValidDateKey('2026-3-8')).toBe(false);

    expect(getPreviousDateKey('2026-03-01')).toBe('2026-02-28');
    expect(getPreviousDateKey('2028-03-01')).toBe('2028-02-29');
    expect(getPreviousDateKey('2026-11-02')).toBe('2026-11-01');
  });

  it('produces identical canonical date keys and sequential puzzle numbers across DST transitions', () => {
    const instant = new Date('2026-03-08T07:30:00Z');
    const sameInstantCopy = new Date(instant.getTime());
    expect(getCanonicalDateKey(instant)).toBe('2026-03-08');
    expect(getDailyPuzzle(instant).id).toBe(getDailyPuzzle(sameInstantCopy).id);
    expect(getDailyPuzzle(instant).grid).toEqual(getDailyPuzzleForDateKey('2026-03-08').grid);

    // Verify strictly +1 progression across US spring-forward, EU spring-forward, US fall-back, and year rollover
    const spans: Array<[string, string]> = [
      ['2026-03-07', '2026-03-08'],
      ['2026-03-08', '2026-03-09'],
      ['2026-03-28', '2026-03-29'],
      ['2026-03-29', '2026-03-30'],
      ['2026-10-31', '2026-11-01'],
      ['2026-11-01', '2026-11-02'],
      ['2026-12-31', '2027-01-01'],
    ];
    for (const [prevKey, nextKey] of spans) {
      expect(getPuzzleNumber(nextKey)).toBe(getPuzzleNumber(prevKey) + 1);
      expect(getPreviousDateKey(nextKey)).toBe(prevKey);
    }
  });

  it('rejects out-of-bounds, fixed-cell, over-limit, hazard, and unsolved Daily placements', () => {
    const puzzle = getDailyPuzzleForDateKey('2026-12-01');
    expect(validateDailyPlacements(puzzle, puzzle.solutionNodes).ok).toBe(true);

    expect(validateDailyPlacements(puzzle, {}).ok).toBe(false);
    expect(validateDailyPlacements(puzzle, { '6,0': 'slash' }).ok).toBe(false);
    expect(validateDailyPlacements(puzzle, { '01,01': 'slash' }).ok).toBe(false);
    expect(validateDailyPlacements(puzzle, { '3,5': 'slash' }).ok).toBe(false); // emitter cell
    expect(validateDailyPlacements(puzzle, { '3,4': 'slash' }).ok).toBe(false); // hits hazard (4,4)

    // Find 6 empty cells to exceed maxNodes=5, and 3 empty cells for maxSplitters=2
    const empties: string[] = [];
    for (let r = 0; r < puzzle.size; r++) {
      for (let c = 0; c < puzzle.size; c++) {
        if (puzzle.grid[r][c].type === 'empty') empties.push(`${r},${c}`);
      }
    }
    const overNodes: PlacedNodes = {};
    for (let i = 0; i < puzzle.maxNodes + 1; i++) {
      overNodes[empties[i]] = 'slash';
    }
    expect(validateDailyPlacements(puzzle, overNodes).ok).toBe(false);

    const overSplitters: PlacedNodes = {};
    for (let i = 0; i < puzzle.maxSplitters + 1; i++) {
      overSplitters[empties[i]] = 'splitter';
    }
    expect(validateDailyPlacements(puzzle, overSplitters).ok).toBe(false);
  });

  it('enforces future/past/pre-epoch date policy and live wall-clock Daily timing calculations', () => {
    const nowMs = Date.parse('2026-12-02T14:30:00Z');
    expect(validateDailyDateKey('2026-12-02', nowMs, 'read').ok).toBe(true);
    expect(validateDailyDateKey('2026-12-02', nowMs, 'mutate').ok).toBe(true);

    // Future dates rejected for both read and mutate
    expect(validateDailyDateKey('2026-12-03', nowMs, 'read').ok).toBe(false);
    expect(validateDailyDateKey('2026-12-03', nowMs, 'mutate').ok).toBe(false);

    // Pre-epoch dates rejected for both read and mutate
    expect(validateDailyDateKey('2025-12-31', nowMs, 'read').ok).toBe(false);
    expect(validateDailyDateKey('2025-12-31', nowMs, 'mutate').ok).toBe(false);

    // Past dates allowed for read-only stats/community lookups but closed for active play/submissions
    expect(validateDailyDateKey('2026-12-01', nowMs, 'read').ok).toBe(true);
    expect(validateDailyDateKey('2026-12-01', nowMs, 'mutate').ok).toBe(false);

    const startedAt = Date.parse('2026-12-02T14:00:00Z');
    expect(computeLiveDailyElapsedSec(startedAt, startedAt + 12_400)).toBe(12);
    expect(computeLiveHintCooldownSec(startedAt, null, startedAt + 5_200)).toBe(15);
    expect(computeLiveHintCooldownSec(startedAt, null, startedAt + 21_000)).toBe(0);

    const hintAt = startedAt + 22_000;
    expect(computeLiveHintCooldownSec(startedAt, hintAt, hintAt + 8_500)).toBe(12);
    expect(computeLiveHintCooldownSec(startedAt, hintAt, hintAt + 20_000)).toBe(0);

    const beforeMidnight = Date.parse('2026-12-02T23:59:58.500Z');
    expect(getMsUntilNextUtcMidnight(beforeMidnight)).toBe(1550);
  });

  it('refreshes active Daily date across open midnight sessions, background resume, and polling', () => {
    let activeKey = '2026-12-02';
    let nowMs = Date.parse('2026-12-02T23:59:50.000Z');
    const rollovers: string[] = [];
    let sameDayResumes = 0;

    const docListeners = new Map<string, Set<() => void>>();
    const winListeners = new Map<string, Set<(e?: unknown) => void>>();
    const timeouts = new Map<number, () => void>();
    const intervals = new Map<number, () => void>();
    let nextTimerId = 1;

    const docMock = {
      visibilityState: 'visible',
      addEventListener(type: string, fn: () => void) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        docListeners.get(type)?.delete(fn);
      },
    };
    const winMock = {
      addEventListener(type: string, fn: (e?: unknown) => void) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e?: unknown) => void) {
        winListeners.get(type)?.delete(fn);
      },
      setTimeout(cb: () => void) {
        const id = nextTimerId++;
        timeouts.set(id, cb);
        return id;
      },
      clearTimeout(id: number) {
        timeouts.delete(id);
      },
      setInterval(cb: () => void) {
        const id = nextTimerId++;
        intervals.set(id, cb);
        return id;
      },
      clearInterval(id: number) {
        intervals.delete(id);
      },
    };

    const cleanup = attachDailyRolloverWatcher({
      getActiveDateKey: () => activeKey,
      getNowMs: () => nowMs,
      onRollover: (nextKey) => {
        activeKey = nextKey;
        rollovers.push(nextKey);
      },
      onResumeSameDay: () => {
        sameDayResumes++;
      },
      windowTarget: winMock,
      documentTarget: docMock,
    });

    // 1) Same-day resume after backgrounding fires onResumeSameDay without rolling date
    nowMs = Date.parse('2026-12-02T23:59:55.000Z');
    docMock.visibilityState = 'hidden';
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(sameDayResumes).toBe(0);

    docMock.visibilityState = 'visible';
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(sameDayResumes).toBe(1);
    expect(rollovers).toEqual([]);

    // 2) Staying open across UTC midnight fires scheduled midnight timeout -> rollover to 2026-12-03
    nowMs = Date.parse('2026-12-03T00:00:00.100Z');
    const pendingTimeouts = Array.from(timeouts.values());
    expect(pendingTimeouts.length).toBeGreaterThan(0);
    for (const cb of pendingTimeouts) cb();
    expect(rollovers).toEqual(['2026-12-03']);

    // 3) Backgrounded tab missing timers wakes on focus after another UTC day passes -> 2026-12-04
    nowMs = Date.parse('2026-12-04T08:15:00.000Z');
    for (const fn of winListeners.get('focus') ?? []) fn();
    expect(rollovers).toEqual(['2026-12-03', '2026-12-04']);

    // 4) Safety poll catches midnight crossing when focus didn't fire -> 2026-12-05
    nowMs = Date.parse('2026-12-05T00:00:05.000Z');
    for (const cb of intervals.values()) cb();
    expect(rollovers).toEqual(['2026-12-03', '2026-12-04', '2026-12-05']);

    cleanup();
    expect(timeouts.size).toBe(0);
    expect(intervals.size).toBe(0);
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0);
    expect(winListeners.get('focus')?.size ?? 0).toBe(0);
  });
});

describe('varied daily difficulty, score sharing, and friend link parsing', () => {
  it('generates both easier and tougher solvable Daily boards across 90 days starting 2026-12-04', () => {
    const parCounts = new Set<number>();
    const targetCounts = new Set<number>();

    for (let i = 0; i < 90; i++) {
      const d = new Date(Date.UTC(2026, 11, 4 + i));
      const puzzle = getDailyPuzzle(d);
      expect(puzzle.id.endsWith('-fallback')).toBe(false);

      const sol = simulateCircuit(puzzle, puzzle.solutionNodes);
      expect(sol.solved).toBe(true);
      expect(sol.bonusComplete).toBe(true);
      expect(sol.shortCircuit).toBe(false);

      parCounts.add(puzzle.parNodes);
      targetCounts.add(puzzle.targets.length);
    }

    // Easier days (par <= 3) and tougher days (par >= 5) plus distinct target counts both appear
    expect(Math.min(...parCounts)).toBeLessThanOrEqual(3);
    expect(Math.max(...parCounts)).toBeGreaterThanOrEqual(6);
    expect(targetCounts.size).toBeGreaterThanOrEqual(2);
  });

  it('formats spoiler-free score, time, and play URL share text without emoji grid lines', () => {
    const puzzle = getDailyPuzzleForDateKey('2026-12-04');
    const sim = simulateCircuit(puzzle, puzzle.solutionNodes);
    const text = buildShareText(puzzle, puzzle.solutionNodes, sim, 42, 0);

    expect(text).toContain(`SIGNAL MATRIX #${puzzle.puzzleNumber}`);
    expect(text).toContain('Score: 100/100 • Time: 00:42');
    expect(text).toContain('On Par');
    expect(text).toContain('play here: https://signalmatrix.vercel.app/');
    expect(text).not.toMatch(/[🟦🟩⬛🔹▫️]/);

    const hintText = buildShareText(puzzle, puzzle.solutionNodes, sim, 75, 1);
    expect(hintText).toContain('Score: 85/100 • Time: 01:15');
    expect(hintText).toContain('1 hint');

    const customShort = { ...puzzle, isCustom: true, shortId: 'ZyX987' };
    const customText = buildShareText(customShort, puzzle.solutionNodes, sim, 19, 0);
    expect(customText).toContain('play here: https://signalmatrix.vercel.app/?c=ZyX987');
  });

  it('detects and decodes pasted friend circuit links cleanly', async () => {
    const sample = getPracticePuzzle('warmup', 2);
    const token = encodeCustomLevel({ ...sample, label: 'Friend Spiral' });
    const fullUrl = `https://signalmatrix.vercel.app/?level=${token}`;

    expect(looksLikeSharedPuzzleUrl(fullUrl)).toBe(true);
    expect(looksLikeSharedPuzzleUrl('https://signalmatrix.vercel.app/?c=AbC123')).toBe(true);
    expect(looksLikeSharedPuzzleUrl('just normal clipboard text')).toBe(false);

    const resolved = await resolveSharedPuzzleInput(fullUrl);
    expect(resolved).not.toBeNull();
    expect(resolved!.label).toBe('Friend Spiral');
    expect(resolved!.grid).toEqual(sample.grid);
  });
});

describe('regression fixes', () => {
  it('ships a hand-crafted fallback puzzle whose own solution solves it with the bonus', () => {
    for (const difficulty of ['warmup', 'daily', 'expert', 'mega'] as const) {
      const p = buildFallbackPuzzle('seed', difficulty, { label: 'Fallback' });
      const sol = simulateCircuit(p, p.solutionNodes);
      expect(sol.solved).toBe(true);
      expect(sol.bonusComplete).toBe(true);
      expect(Object.keys(p.solutionNodes)).toHaveLength(p.parNodes);
      expect(simulateCircuit(p, {}).litTargets.size).toBe(0);
    }
  });

  it('hints remove an extra piece that blocks a board whose solution pieces are all placed', () => {
    const p = makeBlankPuzzle(5);
    p.emitter = { r: 0, c: 0, dir: 'E' };
    p.grid[0][0] = { type: 'emitter', dir: 'E' };
    p.grid[2][3] = { type: 'target' };
    p.targets = [{ r: 2, c: 3 }];
    p.parNodes = 1;
    p.maxNodes = 3;
    p.solutionNodes = { '0,3': 'backslash' };

    // (0,2) diverts the beam before it reaches the solution mirror; (4,4) is harmless.
    const placed: PlacedNodes = { '0,2': 'backslash', '0,3': 'backslash', '4,4': 'slash' };
    expect(simulateCircuit(p, placed).solved).toBe(false);

    const hint = pickSafeNextHint(p, placed);
    expect(hint).not.toBeNull();
    expect(hint!.action).toBe('remove');
    expect(hint!.key).toBe('0,2');
    expect(simulateCircuit(p, hint!.nextPlaced).solved).toBe(true);

    expect(pickSafeNextHint(p, hint!.nextPlaced)).toBeNull();
    expect(pickSafeNextHint(p, {})!.action).toBe('place');
  });

  it('normalizes untrusted custom levels from the grid and rejects unplayable ones', () => {
    const grid: FixedCell[][] = Array.from({ length: 5 }, () =>
      Array.from({ length: 5 }, () => ({ type: 'empty' as const }))
    );
    grid[0][1] = { type: 'emitter', dir: 'S' };
    grid[3][3] = { type: 'target' };
    grid[2][2] = { type: 'bonus' };

    // Missing bonuses/solutionNodes, forged emitter and targets, junk limits and extra fields.
    const level = normalizeCustomPuzzle(
      {
        size: 5,
        grid,
        emitter: { r: 'x', c: 99 },
        targets: ['junk'],
        maxNodes: 'lots',
        parNodes: 99,
        label: '  Hacked  ',
        isAdmin: true,
      },
      'db-abc'
    );
    expect(level).not.toBeNull();
    expect(level!.emitter).toEqual({ r: 0, c: 1, dir: 'S' });
    expect(level!.targets).toEqual([{ r: 3, c: 3 }]);
    expect(level!.bonuses).toEqual([{ r: 2, c: 2 }]);
    expect(level!.solutionNodes).toEqual({});
    expect(level!.maxNodes).toBe(6);
    expect(level!.parNodes).toBe(6);
    expect(level!.label).toBe('Hacked');
    expect(level).not.toHaveProperty('isAdmin');
    expect(() => simulateCircuit(level!, {})).not.toThrow();

    const twoEmitters = grid.map((row) => row.map((cell) => ({ ...cell })));
    twoEmitters[4][4] = { type: 'emitter', dir: 'N' };
    const noTarget = grid.map((row) => row.map((cell) => (cell.type === 'target' ? { type: 'empty' as const } : { ...cell })));
    const badCell = grid.map((row) => row.map((cell) => ({ ...cell })));
    badCell[1][1] = { type: 'lava' } as unknown as FixedCell;

    expect(normalizeCustomPuzzle({ size: 5, grid: twoEmitters }, 'x')).toBeNull();
    expect(normalizeCustomPuzzle({ size: 5, grid: noTarget }, 'x')).toBeNull();
    expect(normalizeCustomPuzzle({ size: 5, grid: badCell }, 'x')).toBeNull();
    expect(normalizeCustomPuzzle({ size: 5.5, grid }, 'x')).toBeNull();
    expect(normalizeCustomPuzzle({ size: 6, grid }, 'x')).toBeNull();
    expect(normalizeCustomPuzzle(null, 'x')).toBeNull();
    expect(normalizeCustomPuzzle([grid], 'x')).toBeNull();
  });

  it('restores newer local Daily placements over a stale cached server session', () => {
    const dateKey = '2026-12-17';
    const staleServer: DailySessionState = {
      dateKey,
      started: true,
      startedAt: 1000,
      lastHintAt: null,
      placed: {},
      hintsUsed: 1,
      completed: false,
      elapsedSec: 5,
      nodesUsed: null,
      bonusComplete: false,
    };
    const local = {
      dateKey,
      placed: { '1,1': 'slash', '2,2': 'backslash', '3,3': 'splitter' } as PlacedNodes,
      elapsedSec: 40,
      hintsUsed: 0,
      completed: false,
      started: true,
      startedAt: 1000,
      lastHintAt: null,
    };

    const resumed = resolveDailyResumeState(staleServer, local, dateKey)!;
    expect(resumed.placed).toEqual(local.placed);
    expect(resumed.hintsUsed).toBe(1);
    expect(resumed.startedAt).toBe(1000);
    expect(resumed.completed).toBe(false);

    const solvedPlaced: PlacedNodes = { '0,0': 'slash' };
    const completedServer = { ...staleServer, completed: true, placed: solvedPlaced };
    expect(resolveDailyResumeState(completedServer, local, dateKey)!.placed).toEqual(solvedPlaced);
    expect(resolveDailyResumeState(completedServer, local, dateKey)!.completed).toBe(true);

    expect(resolveDailyResumeState(null, local, dateKey)).toEqual(local);
    expect(resolveDailyResumeState({ ...staleServer, dateKey: '2026-12-16' }, local, dateKey)).toEqual(local);
    expect(resolveDailyResumeState(staleServer, null, dateKey)!.placed).toEqual({});
  });

  it('gives different shared levels different IDs and the same level a stable one', () => {
    const tokenA = encodeCustomLevel({ ...getPracticePuzzle('warmup', 1), label: 'Alpha' });
    const tokenB = encodeCustomLevel({ ...getPracticePuzzle('expert', 7), label: 'Beta' });
    const a = decodeCustomLevel(tokenA)!;
    const b = decodeCustomLevel(tokenB)!;
    expect(a.id).not.toBe(b.id);
    expect(decodeCustomLevel(tokenA)!.id).toBe(a.id);
  });

  it('keeps one stable, non-shared player ID when localStorage is unavailable', () => {
    // Vitest runs in Node here, where localStorage doesn't exist, like a storage-blocked browser.
    const first = getPlayerId();
    expect(first).not.toBe('anonymous');
    expect(first).toMatch(/^p-/);
    expect(getPlayerId()).toBe(first);
    expect(setPlayerId('anonymous')).toBe(first);
    expect(setPlayerId('my-sync-id')).toBe('my-sync-id');
    expect(getPlayerId()).toBe('my-sync-id');
  });
});
