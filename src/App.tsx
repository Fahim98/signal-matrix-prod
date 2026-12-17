import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Calendar,
  Check,
  Copy,
  Eraser,
  Grid3x3,
  Hammer,
  HelpCircle,
  Lightbulb,
  Link2,
  Moon,
  Pause,
  Play,
  RotateCcw,
  Shuffle,
  Sparkles,
  Sun,
  Undo2,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import { AdminDashboard } from './components/AdminDashboard';
import { DailyComparisonChart } from './components/DailyComparisonChart';
import { HowToPlayModal } from './components/HowToPlayModal';
import { LevelEditor } from './components/LevelEditor';
import { MatrixBoard } from './components/MatrixBoard';
import { StatsModal } from './components/StatsModal';
import {
  apiLoadCustomLevel,
  apiRecordCustomSolve,
  apiRequestDailyHint,
  apiSaveCustomLevel,
  apiSaveDailyProgress,
  apiStartDaily,
  apiSubmitDailyWin,
  fetchDailyBootstrap,
  fetchServerHealth,
  getPlayerId,
  looksLikeSharedPuzzleUrl,
  resolveSharedPuzzleInput,
  setPlayerId,
} from './game/api';
import {
  HINT_COOLDOWN_SEC,
  buildShareText,
  calculatePuzzleScore,
  clearSavedProgress,
  computeLiveDailyElapsedSec,
  computeLiveHintCooldownSec,
  defaultStats,
  expireDailyStreak,
  formatDuration,
  getCanonicalDateKey,
  getDailyPuzzleForDateKey,
  getPracticePuzzle,
  getPuzzleNumber,
  loadDailyBoard,
  loadStats,
  recordDailyWin,
  resolveDailyResumeState,
  saveDailyBoard,
} from './game/daily';
import { attachDailyRolloverWatcher } from './game/dailyRollover';
import { pickSafeNextHint } from './game/hints';
import type { HintSelection } from './game/hints';
import { simulateCircuit } from './game/raytrace';
import {
  buildCustomShareUrl,
  buildShortCustomShareUrl,
  decodeCustomLevel,
} from './game/shareCode';
import { sound } from './game/sound';
import { coordKey } from './game/types';
import type {
  CommunityComparison,
  DailySessionState,
  DailyStats,
  Difficulty,
  PlacedNodes,
  Puzzle,
  ToolType,
} from './game/types';

type Mode = 'daily' | 'practice' | 'mega' | 'custom' | 'editor';

interface ModeBoardSnapshot {
  placed: PlacedNodes;
  undoStack: PlacedNodes[];
  elapsedSec: number;
  hintsUsed: number;
  hintCooldownSec: number;
  hintedKeys: Set<string>;
  timerRunning: boolean;
  solved: boolean;
}

interface GameAppProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

function isAdminPath(): boolean {
  if (typeof window === 'undefined') return false;
  return window.location.pathname === '/admin' || window.location.pathname === '/admin/';
}

/**
 * Root router switching between the `/admin` analytics view and the game SPA.
 */
export function App() {
  const [isAdminRoute, setIsAdminRoute] = useState<boolean>(() => isAdminPath());
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('signal-matrix-theme');
      if (saved === 'dark' || saved === 'light') return saved;
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      localStorage.setItem('signal-matrix-theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    const onPopState = () => {
      setIsAdminRoute(isAdminPath());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    let robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (isAdminRoute) {
      if (!robotsMeta) {
        robotsMeta = document.createElement('meta');
        robotsMeta.name = 'robots';
        document.head.appendChild(robotsMeta);
      }
      robotsMeta.content = 'noindex, nofollow';
    } else if (robotsMeta) {
      robotsMeta.content = 'index, follow';
    }
  }, [isAdminRoute]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const exitAdminRoute = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.history.pushState({}, '', '/');
    }
    setIsAdminRoute(false);
  }, []);

  if (isAdminRoute) {
    return <AdminDashboard onBackToGame={exitAdminRoute} />;
  }

  return <GameApp theme={theme} onToggleTheme={toggleTheme} />;
}

/**
 * Main game component coordinating:
 * - Mode switching (Daily, Practice, Mega 9×9 Circuit, Shared Custom Level, Level Editor)
 * - Optical piece placement, cycling, undo/reset, and hints
 * - Live raytrace evaluation, sound cues, light/dark theme, and result sharing
 */
function GameApp({ theme, onToggleTheme: toggleTheme }: GameAppProps) {
  const [todayKey, setTodayKey] = useState<string>(() => getCanonicalDateKey());
  const dailyPuzzle = useMemo(() => getDailyPuzzleForDateKey(todayKey), [todayKey]);

  // Check URL on initial load for a shared `?level=<token>` or `?c=<shortId>` custom puzzle.
  const initialSharedPuzzle = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const params = new URLSearchParams(window.location.search);
    const levelParam = params.get('level');
    return levelParam ? decodeCustomLevel(levelParam) : null;
  }, []);

  const initialShortCode = useMemo(() => {
    if (typeof window === 'undefined') return null;
    return new URLSearchParams(window.location.search).get('c');
  }, []);

  const hasInitialSharedUrl = Boolean(initialSharedPuzzle || initialShortCode);

  const [mode, setMode] = useState<Mode>(() => (hasInitialSharedUrl ? 'custom' : 'daily'));
  const [practiceDifficulty, setPracticeDifficulty] = useState<Difficulty>('warmup');
  const [practiceIndex, setPracticeIndex] = useState<number>(1);
  const [megaIndex, setMegaIndex] = useState<number>(1);
  const [customPuzzle, setCustomPuzzle] = useState<Puzzle | null>(initialSharedPuzzle);

  const puzzle: Puzzle = useMemo(() => {
    if (mode === 'custom' && customPuzzle) return customPuzzle;
    if (mode === 'mega') return getPracticePuzzle('mega', megaIndex);
    if (mode === 'practice') return getPracticePuzzle(practiceDifficulty, practiceIndex);
    return dailyPuzzle;
  }, [mode, customPuzzle, megaIndex, practiceDifficulty, practiceIndex, dailyPuzzle]);

  const initialDaily = useMemo(() => loadDailyBoard(todayKey), [todayKey]);

  const [placed, setPlaced] = useState<PlacedNodes>(() =>
    hasInitialSharedUrl ? {} : initialDaily?.placed ?? {}
  );
  const [undoStack, setUndoStack] = useState<PlacedNodes[]>([]);
  const [activeTool, setActiveTool] = useState<ToolType | 'erase'>('slash');
  const [elapsedSec, setElapsedSec] = useState<number>(() => {
    if (hasInitialSharedUrl) return 0;
    if (initialDaily?.started && !initialDaily.completed && initialDaily.startedAt) {
      return computeLiveDailyElapsedSec(initialDaily.startedAt);
    }
    return initialDaily?.elapsedSec ?? 0;
  });
  const [hintsUsed, setHintsUsed] = useState<number>(() =>
    hasInitialSharedUrl ? 0 : initialDaily?.hintsUsed ?? 0
  );
  const [hintedKeys, setHintedKeys] = useState<Set<string>>(() => new Set());
  const [dailyCompleted, setDailyCompleted] = useState<boolean>(() => initialDaily?.completed ?? false);
  const [dailyStarted, setDailyStarted] = useState<boolean>(() =>
    Boolean(
      initialDaily?.started ||
        initialDaily?.completed ||
        Object.keys(initialDaily?.placed ?? {}).length > 0
    )
  );

  const [stats, setStats] = useState<DailyStats>(() => loadStats(todayKey));
  const [community, setCommunity] = useState<CommunityComparison | null>(null);
  const [playerId, setPlayerIdState] = useState<string>(() => getPlayerId());
  const [timerRunning, setTimerRunning] = useState<boolean>(
    () => Boolean(!hasInitialSharedUrl && initialDaily?.started && !initialDaily?.completed)
  );
  const [hintCooldownSec, setHintCooldownSec] = useState<number>(() => {
    if (hasInitialSharedUrl) return HINT_COOLDOWN_SEC;
    if (initialDaily?.started && !initialDaily.completed && initialDaily.startedAt) {
      return computeLiveHintCooldownSec(initialDaily.startedAt, initialDaily.lastHintAt);
    }
    if ((initialDaily?.hintsUsed ?? 0) === 0 && (initialDaily?.elapsedSec ?? 0) > 0) {
      return Math.max(0, HINT_COOLDOWN_SEC - (initialDaily?.elapsedSec ?? 0));
    }
    return HINT_COOLDOWN_SEC;
  });

  const modeRef = useRef<Mode>(mode);
  modeRef.current = mode;
  const todayKeyRef = useRef<string>(todayKey);
  todayKeyRef.current = todayKey;
  const dailyCompletedRef = useRef<boolean>(dailyCompleted);
  dailyCompletedRef.current = dailyCompleted;
  const elapsedSecRef = useRef<number>(elapsedSec);
  elapsedSecRef.current = elapsedSec;
  const serverClockOffsetRef = useRef<number>(0);
  const dailyStartedAtRef = useRef<number | null>(
    hasInitialSharedUrl ? null : (initialDaily?.startedAt ?? null)
  );
  const dailyLastHintAtRef = useRef<number | null>(
    hasInitialSharedUrl ? null : (initialDaily?.lastHintAt ?? null)
  );
  const dailyStartPromiseRef = useRef<Promise<unknown> | null>(null);
  const hintPendingRef = useRef<boolean>(false);
  const backendDailySessionRef = useRef<DailySessionState | null>(null);
  const practiceSnapshotRef = useRef<ModeBoardSnapshot | null>(null);
  const megaSnapshotRef = useRef<ModeBoardSnapshot | null>(null);
  const recordedCustomSolvesRef = useRef<Set<string>>(new Set());
  const [muted, setMuted] = useState<boolean>(false);
  const [showHelp, setShowHelp] = useState<boolean>(() => {
    try {
      return !localStorage.getItem('signal-matrix-seen-help');
    } catch {
      return false;
    }
  });
  const [showStats, setShowStats] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [toast, setToast] = useState<string | null>(null);
  const [customTransition, setCustomTransition] = useState<{
    phase: 'leaving' | 'entering';
    label: string;
  } | null>(() =>
    initialSharedPuzzle ? { phase: 'entering', label: initialSharedPuzzle.label } : null
  );
  const transitionTimersRef = useRef<number[]>([]);
  const pastePendingRef = useRef<boolean>(false);

  // Recompute the full laser circuit whenever the board or pieces change.
  const sim = useMemo(() => simulateCircuit(puzzle, placed), [puzzle, placed]);
  const prevSolvedRef = useRef<boolean>(sim.solved);
  const prevHazardRef = useRef<boolean>(sim.shortCircuit);

  const nodesUsed = Object.keys(placed).length;
  const splittersUsed = Object.values(placed).filter((t) => t === 'splitter').length;
  const hasSolutionHints = Object.keys(puzzle.solutionNodes).length > 0;
  const isDailyLocked = mode === 'daily' && !dailyStarted && !sim.solved;
  // A completed Daily is read-only so the board (and Share Score) always match the recorded result.
  const isDailyFinished = mode === 'daily' && dailyCompleted;
  const isBoardFrozen = isDailyLocked || isDailyFinished;

  const clearTransitionTimers = useCallback(() => {
    for (const id of transitionTimersRef.current) {
      window.clearTimeout(id);
    }
    transitionTimersRef.current = [];
  }, []);

  useEffect(() => {
    if (initialSharedPuzzle) {
      const id = window.setTimeout(() => {
        setCustomTransition(null);
      }, 520);
      transitionTimersRef.current.push(id);
    }
    return () => {
      clearTransitionTimers();
    };
  }, [initialSharedPuzzle, clearTransitionTimers]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(id);
  }, [toast]);

  // Load shared `?c=<shortId>` puzzle once on mount.
  useEffect(() => {
    if (!initialShortCode) return;
    let cancelled = false;
    void apiLoadCustomLevel(initialShortCode).then((loaded) => {
      if (cancelled) return;
      if (loaded) {
        playCustomLevelRef.current(loaded, { animateTransfer: true });
      } else {
        showToast('Shared custom level not found — switched to Daily.');
        setMode('daily');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [initialShortCode, showToast]);

  const getAuthoritativeNowMs = useCallback(
    () => Date.now() + serverClockOffsetRef.current,
    []
  );

  const applyDailyRollover = useCallback((nextKey: string) => {
    if (nextKey === todayKeyRef.current) return;
    const wasDaily = modeRef.current === 'daily';

    todayKeyRef.current = nextKey;
    setTodayKey(nextKey);
    backendDailySessionRef.current = null;
    dailyStartPromiseRef.current = null;
    hintPendingRef.current = false;
    setCommunity(null);
    setStats((prev) => {
      const localStats = loadStats(nextKey);
      return expireDailyStreak(localStats.won > 0 ? localStats : prev, nextKey);
    });

    const nextLocal = loadDailyBoard(nextKey);
    const nextStarted = Boolean(
      nextLocal?.started ||
        nextLocal?.completed ||
        Object.keys(nextLocal?.placed ?? {}).length > 0
    );
    dailyStartedAtRef.current = nextLocal?.startedAt ?? null;
    dailyLastHintAtRef.current = nextLocal?.lastHintAt ?? null;

    if (wasDaily) {
      const nowMs = Date.now() + serverClockOffsetRef.current;
      const nextCompleted = Boolean(nextLocal?.completed);
      const nextStartedAt = nextLocal?.startedAt ?? null;
      const liveElapsed =
        !nextCompleted && nextStarted && nextStartedAt
          ? computeLiveDailyElapsedSec(nextStartedAt, nowMs)
          : nextLocal?.elapsedSec ?? 0;
      const liveCooldown =
        !nextCompleted && nextStarted && nextStartedAt
          ? computeLiveHintCooldownSec(nextStartedAt, nextLocal?.lastHintAt, nowMs)
          : HINT_COOLDOWN_SEC;

      setPlaced(nextLocal?.placed ?? {});
      setUndoStack([]);
      setElapsedSec(liveElapsed);
      setHintsUsed(nextLocal?.hintsUsed ?? 0);
      setHintCooldownSec(liveCooldown);
      setHintedKeys(new Set());
      setDailyCompleted(nextCompleted);
      setDailyStarted(nextStarted);
      setTimerRunning(nextStarted && !nextCompleted);
      prevSolvedRef.current = nextCompleted;
      prevHazardRef.current = false;
      setToast(`Daily Matrix #${getPuzzleNumber(nextKey)} is now available!`);
    }
  }, []);

  // Refresh the active Daily board automatically at UTC midnight or when resuming from background.
  useEffect(() => {
    return attachDailyRolloverWatcher({
      getActiveDateKey: () => todayKeyRef.current,
      getNowMs: getAuthoritativeNowMs,
      onRollover: applyDailyRollover,
      onResumeSameDay: () => {
        if (
          modeRef.current === 'daily' &&
          dailyStartedAtRef.current &&
          !dailyCompletedRef.current
        ) {
          const nowMs = getAuthoritativeNowMs();
          setElapsedSec(computeLiveDailyElapsedSec(dailyStartedAtRef.current, nowMs));
          setHintCooldownSec(
            computeLiveHintCooldownSec(
              dailyStartedAtRef.current,
              dailyLastHintAtRef.current,
              nowMs
            )
          );
        }
      },
    });
  }, [applyDailyRollover, getAuthoritativeNowMs]);

  // Hydrate daily stats & backend session whenever todayKey or Sync ID (playerId) changes.
  useEffect(() => {
    let cancelled = false;

    void fetchDailyBootstrap(todayKey).then(async (data) => {
      if (cancelled) return;

      if (!data) {
        // Handle skewed client clock ahead of server UTC day by checking /api/health
        const health = await fetchServerHealth();
        if (cancelled || !health?.canonicalDateKey) return;
        if (typeof health.serverNow === 'number') {
          serverClockOffsetRef.current = health.serverNow - Date.now();
        }
        if (health.canonicalDateKey !== todayKeyRef.current) {
          applyDailyRollover(health.canonicalDateKey);
        }
        return;
      }

      if (typeof data.serverNow === 'number') {
        serverClockOffsetRef.current = data.serverNow - Date.now();
      }
      if (data.canonicalDateKey && data.canonicalDateKey !== todayKeyRef.current) {
        applyDailyRollover(data.canonicalDateKey);
        return;
      }

      setStats(data.stats);
      setCommunity(data.community);
      backendDailySessionRef.current = data.session;

      if (data.session) {
        const s = data.session;
        const hasStarted = Boolean(
          s.started || s.completed || Object.keys(s.placed ?? {}).length > 0
        );
        dailyStartedAtRef.current = s.startedAt ?? null;
        dailyLastHintAtRef.current = s.lastHintAt ?? null;

        // Keep localStorage mirrored to backend session so switching back to Daily stays synced.
        saveDailyBoard({
          dateKey: todayKey,
          placed: s.placed ?? {},
          elapsedSec: s.elapsedSec ?? 0,
          hintsUsed: s.hintsUsed ?? 0,
          completed: Boolean(s.completed),
          started: hasStarted,
          startedAt: s.startedAt,
          lastHintAt: s.lastHintAt ?? null,
        });

        // Only update active board UI if the user is currently viewing Daily mode.
        if (modeRef.current === 'daily') {
          const liveCooldown =
            typeof s.hintCooldownSec === 'number'
              ? s.hintCooldownSec
              : (s.hintsUsed ?? 0) === 0
                ? Math.max(0, HINT_COOLDOWN_SEC - (s.elapsedSec ?? 0))
                : HINT_COOLDOWN_SEC;
          setPlaced(s.placed ?? {});
          setElapsedSec(s.elapsedSec ?? 0);
          setHintsUsed(s.hintsUsed ?? 0);
          setHintCooldownSec(liveCooldown);
          setDailyCompleted(Boolean(s.completed));
          setDailyStarted(hasStarted);
          setTimerRunning(hasStarted && !s.completed);
          setUndoStack([]);
          setHintedKeys(new Set());
          prevSolvedRef.current = Boolean(s.completed);
          prevHazardRef.current = false;
        }
      } else {
        dailyStartedAtRef.current = null;
        dailyLastHintAtRef.current = null;

        // Fresh backend profile for today: ensure Daily state doesn't retain an old Sync ID's board.
        saveDailyBoard({
          dateKey: todayKey,
          placed: {},
          elapsedSec: 0,
          hintsUsed: 0,
          completed: false,
          started: false,
          startedAt: null,
          lastHintAt: null,
        });
        if (modeRef.current === 'daily') {
          setPlaced({});
          setElapsedSec(0);
          setHintsUsed(0);
          setHintCooldownSec(HINT_COOLDOWN_SEC);
          setDailyCompleted(false);
          setDailyStarted(false);
          setTimerRunning(false);
          setUndoStack([]);
          setHintedKeys(new Set());
          prevSolvedRef.current = false;
          prevHazardRef.current = false;
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [todayKey, playerId, applyDailyRollover]);

  // Increment solve timer: Daily mode uses wall-clock anchor (`startedAt`) so refreshes/tabs stay consistent.
  useEffect(() => {
    if (!timerRunning || mode === 'editor' || sim.solved) return;
    if (mode === 'daily') {
      const syncDailyClock = () => {
        if (!dailyStartedAtRef.current) return;
        const nowMs = getAuthoritativeNowMs();
        setElapsedSec(computeLiveDailyElapsedSec(dailyStartedAtRef.current, nowMs));
        setHintCooldownSec(
          computeLiveHintCooldownSec(dailyStartedAtRef.current, dailyLastHintAtRef.current, nowMs)
        );
      };
      syncDailyClock();
      const id = window.setInterval(syncDailyClock, 500);
      return () => window.clearInterval(id);
    }
    const id = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [timerRunning, mode, sim.solved, puzzle.id, getAuthoritativeNowMs]);

  // Tick down the 20-second hint cooldown in non-Daily modes (Daily derives cooldown from wall clock).
  useEffect(() => {
    if (mode === 'daily' || mode === 'editor' || sim.solved || hintCooldownSec <= 0) return;
    const id = window.setInterval(() => {
      setHintCooldownSec((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [mode, sim.solved, hintCooldownSec, puzzle.id]);

  // Auto-save today's Daily Matrix board state locally + sync placement edits to backend SQLite.
  useEffect(() => {
    if (mode !== 'daily') return;
    saveDailyBoard({
      dateKey: todayKey,
      placed,
      elapsedSec,
      hintsUsed,
      completed: dailyCompleted || sim.solved,
      started: dailyStarted,
      startedAt: dailyStartedAtRef.current,
      lastHintAt: dailyLastHintAtRef.current,
    });
  }, [mode, todayKey, placed, elapsedSec, hintsUsed, dailyCompleted, dailyStarted, sim.solved]);

  useEffect(() => {
    if (mode !== 'daily' || !dailyStarted || sim.solved || dailyCompleted) return;
    const id = window.setTimeout(() => {
      void (async () => {
        if (dailyStartPromiseRef.current) {
          await dailyStartPromiseRef.current.catch(() => null);
        }
        await apiSaveDailyProgress(todayKey, {
          placed,
          elapsedSec: elapsedSecRef.current,
          hintsUsed,
        });
      })();
    }, 500);
    return () => window.clearTimeout(id);
  }, [mode, todayKey, placed, dailyStarted, sim.solved, dailyCompleted, hintsUsed]);

  // Trigger audio cues and persist daily win streaks + community comparison on state transitions.
  useEffect(() => {
    if (mode === 'editor') return;

    if (sim.shortCircuit && !prevHazardRef.current) {
      sound.playHazard();
    }
    prevHazardRef.current = sim.shortCircuit;

    if (sim.solved && !prevSolvedRef.current) {
      setTimerRunning(false);
      const isOptimal = nodesUsed <= puzzle.parNodes && sim.bonusComplete;
      sound.playWin(isOptimal);
      if (mode === 'daily') {
        const submitKey = todayKeyRef.current;
        setDailyCompleted(true);
        setStats((prev) =>
          recordDailyWin(prev, submitKey, {
            nodesUsed,
            parNodes: puzzle.parNodes,
            elapsedSec,
            bonusComplete: sim.bonusComplete,
            hintsUsed,
          })
        );
        void (async () => {
          if (dailyStartPromiseRef.current) {
            await dailyStartPromiseRef.current.catch(() => null);
          }
          const res = await apiSubmitDailyWin(submitKey, {
            placed,
            nodesUsed,
            parNodes: puzzle.parNodes,
            elapsedSec: Math.max(1, elapsedSec),
            bonusComplete: sim.bonusComplete,
            hintsUsed,
          });
          if (res && todayKeyRef.current === submitKey) {
            setStats(res.stats);
            setCommunity(res.community);
            backendDailySessionRef.current = res.session;
            if (res.session && modeRef.current === 'daily') {
              setElapsedSec(res.session.elapsedSec);
              setHintsUsed(res.session.hintsUsed);
            }
          }
        })();
      } else if (
        mode === 'custom' &&
        customPuzzle?.shortId &&
        !recordedCustomSolvesRef.current.has(customPuzzle.shortId)
      ) {
        // Count one solve per level per page load: removing and re-placing a piece re-solves
        // the board, which shouldn't inflate the creator's solve counter.
        recordedCustomSolvesRef.current.add(customPuzzle.shortId);
        void apiRecordCustomSolve(customPuzzle.shortId);
      }
    }
    prevSolvedRef.current = sim.solved;
  }, [
    mode,
    customPuzzle,
    sim.solved,
    sim.shortCircuit,
    sim.bonusComplete,
    placed,
    nodesUsed,
    puzzle.parNodes,
    todayKey,
    elapsedSec,
    hintsUsed,
  ]);

  /** Pushes current placements onto the undo stack before applying a board change. */
  const commitPlacement = useCallback(
    (next: PlacedNodes) => {
      setUndoStack((prev) => [...prev.slice(-30), placed]);
      setPlaced(next);
    },
    [placed]
  );

  /** Handles left-clicking an empty interactive square: places, cycles, or erases a piece. */
  const handleCellClick = useCallback(
    (r: number, c: number) => {
      if (isBoardFrozen) return;
      const key = coordKey(r, c);
      const current = placed[key];

      if (activeTool === 'erase') {
        if (!current) return;
        const next = { ...placed };
        delete next[key];
        commitPlacement(next);
        sound.playRemove();
        return;
      }

      if (!current) {
        if (nodesUsed >= puzzle.maxNodes) {
          showToast(`Max pieces used (${puzzle.maxNodes}). Tap a piece to remove it.`);
          return;
        }
        if (activeTool === 'splitter' && splittersUsed >= puzzle.maxSplitters) {
          showToast(`No splitters left (${puzzle.maxSplitters} max).`);
          return;
        }
        commitPlacement({ ...placed, [key]: activeTool });
        sound.playPlace();
        return;
      }

      // Clicking an existing piece cycles: / -> \ -> splitter (if available) -> remove.
      const cycleOrder: Array<ToolType | null> =
        splittersUsed < puzzle.maxSplitters || current === 'splitter'
          ? ['slash', 'backslash', 'splitter', null]
          : ['slash', 'backslash', null];

      const idx = cycleOrder.indexOf(current);
      const nextTool = cycleOrder[(idx + 1) % cycleOrder.length];
      const next = { ...placed };
      if (nextTool === null) {
        delete next[key];
        sound.playRemove();
      } else {
        next[key] = nextTool;
        sound.playRotate();
      }
      commitPlacement(next);
    },
    [
      placed,
      activeTool,
      nodesUsed,
      puzzle.maxNodes,
      puzzle.maxSplitters,
      splittersUsed,
      commitPlacement,
      showToast,
      isBoardFrozen,
    ]
  );

  /** Right-clicking any placed piece removes it immediately. */
  const handleCellRightClick = useCallback(
    (r: number, c: number) => {
      if (isBoardFrozen) return;
      const key = coordKey(r, c);
      if (!placed[key]) return;
      const next = { ...placed };
      delete next[key];
      commitPlacement(next);
      sound.playRemove();
    },
    [placed, commitPlacement, isBoardFrozen]
  );

  const handleUndo = useCallback(() => {
    if (isBoardFrozen || undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setPlaced(prev);
    sound.playRemove();
  }, [undoStack, isBoardFrozen]);

  /**
   * In Daily mode: clears placed pieces while keeping the daily timer running.
   * In Practice / Mega / Custom mode: resets the entire game AND resets the timer to 00:00.
   */
  const handleReset = useCallback(() => {
    if (isBoardFrozen) return;
    if (mode === 'daily') {
      if (Object.keys(placed).length === 0 && hintedKeys.size === 0) return;
      commitPlacement({});
      setHintedKeys(new Set());
      sound.playRemove();
      return;
    }

    if (Object.keys(placed).length === 0 && elapsedSec === 0 && !timerRunning) return;
    setPlaced({});
    setUndoStack([]);
    setHintedKeys(new Set());
    setHintsUsed(0);
    setHintCooldownSec(HINT_COOLDOWN_SEC);
    setElapsedSec(0);
    setTimerRunning(false);
    prevSolvedRef.current = false;
    prevHazardRef.current = false;
    sound.playRemove();
  }, [isBoardFrozen, mode, placed, hintedKeys.size, elapsedSec, timerRunning, commitPlacement]);

  /** Plays feedback for an applied hint; a removal hint also explains why a piece vanished. */
  const announceHint = useCallback(
    (hint: HintSelection) => {
      if (hint.action === 'remove') {
        sound.playRemove();
        showToast('Hint: removed a piece that was blocking the beam.');
      } else {
        sound.playPlace();
      }
    },
    [showToast]
  );

  /** Reveals one safe solution piece after the 20-second cooldown, skipping mine-tripping steps. */
  const handleHint = useCallback(() => {
    if (isBoardFrozen || hintPendingRef.current) return;
    if (Object.keys(puzzle.solutionNodes).length === 0) {
      showToast('Hints are not saved for this custom puzzle.');
      return;
    }
    if (hintCooldownSec > 0) {
      showToast(`Wait ${hintCooldownSec}s before using the next hint.`);
      return;
    }

    if (mode === 'daily') {
      const targetKey = todayKeyRef.current;
      hintPendingRef.current = true;
      void (async () => {
        try {
          if (dailyStartPromiseRef.current) {
            await dailyStartPromiseRef.current.catch(() => null);
          }
          const res = await apiRequestDailyHint(targetKey, placed);
          if (todayKeyRef.current !== targetKey) return;

          if (res.status === 'rejected') {
            showToast(res.error);
            return;
          }

          if (res.status === 'ok') {
            const { session, hint, serverNow } = res.data;
            if (typeof serverNow === 'number') {
              serverClockOffsetRef.current = serverNow - Date.now();
            }
            if (session) {
              backendDailySessionRef.current = session;
              dailyStartedAtRef.current = session.startedAt;
              dailyLastHintAtRef.current = session.lastHintAt ?? null;
            }
            if (modeRef.current !== 'daily') {
              // The player left Daily while the hint was in flight: store it on the saved Daily
              // board (where switchToDaily reads placements) instead of the board now on screen.
              const savedBoard = loadDailyBoard(targetKey);
              if (savedBoard) {
                saveDailyBoard({
                  ...savedBoard,
                  placed: hint.nextPlaced,
                  hintsUsed: session?.hintsUsed ?? savedBoard.hintsUsed + 1,
                  lastHintAt: session?.lastHintAt ?? getAuthoritativeNowMs(),
                });
              }
              return;
            }
            if (session) {
              setHintsUsed(session.hintsUsed);
              setElapsedSec(session.elapsedSec);
              setHintCooldownSec(session.hintCooldownSec ?? HINT_COOLDOWN_SEC);
            } else {
              dailyLastHintAtRef.current = getAuthoritativeNowMs();
              setHintsUsed((h) => h + 1);
              setHintCooldownSec(HINT_COOLDOWN_SEC);
            }
            commitPlacement(hint.nextPlaced);
            setHintedKeys((prev) => new Set(prev).add(hint.key));
            announceHint(hint);
            return;
          }

          // Offline / static-host fallback when backend API is unavailable
          if (modeRef.current !== 'daily') return;
          const selection = pickSafeNextHint(puzzle, placed);
          if (!selection) {
            showToast('All answer pieces are already placed!');
            return;
          }
          dailyLastHintAtRef.current = getAuthoritativeNowMs();
          commitPlacement(selection.nextPlaced);
          setHintsUsed((h) => h + 1);
          setHintCooldownSec(HINT_COOLDOWN_SEC);
          setHintedKeys((prev) => new Set(prev).add(selection.key));
          announceHint(selection);
        } finally {
          hintPendingRef.current = false;
        }
      })();
      return;
    }

    const selection = pickSafeNextHint(puzzle, placed);
    if (!selection) {
      showToast('All answer pieces are already placed!');
      return;
    }

    commitPlacement(selection.nextPlaced);
    setHintsUsed((h) => h + 1);
    setHintCooldownSec(HINT_COOLDOWN_SEC);
    setHintedKeys((prev) => new Set(prev).add(selection.key));
    announceHint(selection);
  }, [
    mode,
    puzzle,
    placed,
    commitPlacement,
    showToast,
    isBoardFrozen,
    hintCooldownSec,
    getAuthoritativeNowMs,
    announceHint,
  ]);

  /** Unlocks today's Daily board and starts its authoritative clock (syncing start timestamp to backend). */
  const handleStartDaily = () => {
    const latestKey = getCanonicalDateKey(new Date(getAuthoritativeNowMs()));
    if (latestKey !== todayKeyRef.current) {
      applyDailyRollover(latestKey);
      return;
    }

    const localNow = getAuthoritativeNowMs();
    dailyStartedAtRef.current = localNow;
    dailyLastHintAtRef.current = null;
    setDailyStarted(true);
    setTimerRunning(true);
    setElapsedSec(0);
    setHintCooldownSec(HINT_COOLDOWN_SEC);
    sound.playPlace();

    const startPromise = apiStartDaily(latestKey).then((res) => {
      if (!res || todayKeyRef.current !== latestKey) return;
      if (typeof res.serverNow === 'number') {
        serverClockOffsetRef.current = res.serverNow - Date.now();
      }
      if (res.session) {
        backendDailySessionRef.current = res.session;
        dailyStartedAtRef.current = res.session.startedAt ?? localNow;
        dailyLastHintAtRef.current = res.session.lastHintAt ?? null;
      }
    });
    dailyStartPromiseRef.current = startPromise;
  };

  const resetBoardMeta = () => {
    setPlaced({});
    setUndoStack([]);
    setElapsedSec(0);
    setTimerRunning(false);
    setHintsUsed(0);
    setHintCooldownSec(HINT_COOLDOWN_SEC);
    setHintedKeys(new Set());
    prevSolvedRef.current = false;
    prevHazardRef.current = false;
  };

  const saveCurrentModeSnapshot = () => {
    const snap: ModeBoardSnapshot = {
      placed,
      undoStack,
      elapsedSec,
      hintsUsed,
      hintCooldownSec,
      hintedKeys: new Set(hintedKeys),
      timerRunning: false, // Pause background timer when switching away
      solved: sim.solved,
    };
    if (mode === 'practice') practiceSnapshotRef.current = snap;
    else if (mode === 'mega') megaSnapshotRef.current = snap;
  };

  const restoreSnapshot = (snap: ModeBoardSnapshot) => {
    setPlaced(snap.placed);
    setUndoStack(snap.undoStack);
    setElapsedSec(snap.elapsedSec);
    setHintsUsed(snap.hintsUsed);
    setHintCooldownSec(snap.hintCooldownSec);
    setHintedKeys(new Set(snap.hintedKeys));
    setTimerRunning(snap.timerRunning);
    prevSolvedRef.current = snap.solved;
    prevHazardRef.current = false;
  };

  const switchToDaily = () => {
    clearTransitionTimers();
    setCustomTransition(null);
    const latestKey = getCanonicalDateKey(new Date(getAuthoritativeNowMs()));
    const rolledOver = latestKey !== todayKeyRef.current;
    if (mode === 'daily' && !rolledOver) return;
    if (mode !== 'daily') {
      saveCurrentModeSnapshot();
    }
    if (rolledOver) {
      applyDailyRollover(latestKey);
    }

    const source = resolveDailyResumeState(
      backendDailySessionRef.current,
      loadDailyBoard(latestKey),
      latestKey
    );
    const savedSolved = Boolean(source?.completed);
    const savedStarted = Boolean(
      source?.started ||
        source?.completed ||
        Object.keys(source?.placed ?? {}).length > 0
    );

    const sourceStartedAt = source?.startedAt ?? null;
    const sourceLastHintAt = source?.lastHintAt ?? null;
    dailyStartedAtRef.current = sourceStartedAt;
    dailyLastHintAtRef.current = sourceLastHintAt;

    const nowMs = getAuthoritativeNowMs();
    const liveElapsed =
      !savedSolved && savedStarted && sourceStartedAt
        ? computeLiveDailyElapsedSec(sourceStartedAt, nowMs)
        : source?.elapsedSec ?? 0;
    const liveCooldown =
      !savedSolved && savedStarted && sourceStartedAt
        ? computeLiveHintCooldownSec(sourceStartedAt, sourceLastHintAt, nowMs)
        : (source?.hintsUsed ?? 0) === 0
          ? Math.max(0, HINT_COOLDOWN_SEC - (source?.elapsedSec ?? 0))
          : HINT_COOLDOWN_SEC;

    setMode('daily');
    setPlaced(source?.placed ?? {});
    setElapsedSec(liveElapsed);
    setDailyStarted(savedStarted);
    setTimerRunning(savedStarted && !savedSolved);
    setHintsUsed(source?.hintsUsed ?? 0);
    setHintCooldownSec(liveCooldown);
    setDailyCompleted(savedSolved);
    setUndoStack([]);
    setHintedKeys(new Set());
    prevSolvedRef.current = savedSolved;
    prevHazardRef.current = false;
  };

  const startPractice = (diff: Difficulty, nextIdx?: number, preserveSnapshot = false) => {
    clearTransitionTimers();
    setCustomTransition(null);
    saveCurrentModeSnapshot();
    setMode('practice');
    setPracticeDifficulty(diff);
    if (nextIdx !== undefined) {
      setPracticeIndex(nextIdx);
    }
    if (preserveSnapshot && practiceSnapshotRef.current) {
      restoreSnapshot(practiceSnapshotRef.current);
      return;
    }
    resetBoardMeta();
    practiceSnapshotRef.current = null;
  };

  const startMega = (nextIdx?: number, preserveSnapshot = false) => {
    clearTransitionTimers();
    setCustomTransition(null);
    saveCurrentModeSnapshot();
    setMode('mega');
    if (nextIdx !== undefined) {
      setMegaIndex(nextIdx);
    }
    if (preserveSnapshot && megaSnapshotRef.current) {
      restoreSnapshot(megaSnapshotRef.current);
      return;
    }
    resetBoardMeta();
    megaSnapshotRef.current = null;
  };

  const playCustomLevel = (custom: Puzzle, options?: { animateTransfer?: boolean }) => {
    clearTransitionTimers();

    const activateCustomBoard = () => {
      saveCurrentModeSnapshot();
      setCustomPuzzle(custom);
      setMode('custom');
      resetBoardMeta();
      setCustomTransition({ phase: 'entering', label: custom.label });
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
      const clearId = window.setTimeout(() => {
        setCustomTransition(null);
      }, 540);
      transitionTimersRef.current.push(clearId);
    };

    if (!options?.animateTransfer) {
      activateCustomBoard();
      return;
    }

    setCustomTransition({ phase: 'leaving', label: custom.label });
    const swapId = window.setTimeout(() => {
      activateCustomBoard();
    }, 280);
    transitionTimersRef.current.push(swapId);
  };
  const playCustomLevelRef = useRef(playCustomLevel);
  playCustomLevelRef.current = playCustomLevel;

  const handleShareResult = async () => {
    const text = buildShareText(puzzle, placed, sim, elapsedSec, hintsUsed);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      showToast('Score card copied!');
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      showToast('Clipboard unavailable — copy manually.');
    }
  };

  const handleCopyLevelLink = async () => {
    if (!customPuzzle) return;
    let url: string;
    if (customPuzzle.shortId) {
      url = buildShortCustomShareUrl(customPuzzle.shortId);
    } else {
      const saved = await apiSaveCustomLevel(customPuzzle);
      if (saved) {
        setCustomPuzzle({ ...customPuzzle, shortId: saved.shortId });
        url = buildShortCustomShareUrl(saved.shortId);
      } else {
        url = buildCustomShareUrl(customPuzzle);
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      showToast('Custom puzzle link copied!');
    } catch {
      showToast('Clipboard unavailable.');
    }
  };

  // Global keyboard shortcuts for fast desktop play
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (mode === 'editor' || isDailyLocked) return;
      if (showHelp || showStats) {
        if (e.key === 'Escape') {
          setShowHelp(false);
          setShowStats(false);
        }
        return;
      }
      // Leave browser/OS shortcuts (Ctrl+R reload, Cmd+Z, …) and typing in fields alone.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === '1') setActiveTool('slash');
      else if (e.key === '2') setActiveTool('backslash');
      else if (e.key === '3') setActiveTool('splitter');
      else if (e.key === '0' || e.key === 'e' || e.key === 'E') setActiveTool('erase');
      else if (e.key === 'z' || e.key === 'Z') handleUndo();
      else if (e.key === 'r' || e.key === 'R') handleReset();
      else if (e.key === 'h' || e.key === 'H') handleHint();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, isDailyLocked, showHelp, showStats, handleUndo, handleReset, handleHint]);

  // Allow pasting a friend's shared `?c=` / `?level=` URL directly on any board page
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const text = e.clipboardData?.getData('text') ?? '';
      if (!looksLikeSharedPuzzleUrl(text) || pastePendingRef.current) return;

      e.preventDefault();
      pastePendingRef.current = true;
      void resolveSharedPuzzleInput(text)
        .then((loaded) => {
          if (loaded) {
            playCustomLevelRef.current(loaded, { animateTransfer: true });
          } else {
            showToast('Invalid shared circuit link.');
          }
        })
        .finally(() => {
          pastePendingRef.current = false;
        });
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [showToast]);

  const closeHelp = () => {
    setShowHelp(false);
    try {
      localStorage.setItem('signal-matrix-seen-help', '1');
    } catch {
      // ignore
    }
  };

  const handleClearProgress = () => {
    clearSavedProgress();
    const freshId = `p-${Date.now().toString(36).slice(-5)}-${Math.random().toString(36).slice(2, 6)}`;
    backendDailySessionRef.current = null;
    dailyStartedAtRef.current = null;
    dailyLastHintAtRef.current = null;
    dailyStartPromiseRef.current = null;
    hintPendingRef.current = false;
    setPlayerIdState(setPlayerId(freshId));
    setStats(defaultStats());
    setDailyCompleted(false);
    setDailyStarted(false);
    setCommunity(null);
    resetBoardMeta();
    setShowStats(false);
    showToast('Saved progress cleared.');
  };

  const handleUpdatePlayerId = (nextId: string) => {
    const updated = setPlayerId(nextId);
    backendDailySessionRef.current = null;
    setPlayerIdState(updated);
    showToast(`Synced profile: ${updated}`);
  };

  const toggleMute = () => {
    sound.muted = !muted;
    setMuted(!muted);
  };

  const scoreInfo = calculatePuzzleScore({
    nodesUsed,
    parNodes: puzzle.parNodes,
    bonusComplete: sim.bonusComplete,
    hintsUsed,
  });
  const isOptimal = sim.solved && scoreInfo.bolts === 3;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <Zap size={18} strokeWidth={2.5} />
          </div>
          <div>
            <h1>SIGNAL MATRIX</h1>
            <span className="brand-sub">Laser Logic Puzzle</span>
          </div>
        </div>

        <nav className="mode-switch" aria-label="Game Modes">
          <button
            type="button"
            className={`mode-pill ${mode === 'daily' ? 'active' : ''}`}
            onClick={switchToDaily}
          >
            <Calendar size={14} />
            Daily
          </button>
          <button
            type="button"
            className={`mode-pill ${mode === 'practice' ? 'active' : ''}`}
            onClick={() => {
              if (mode !== 'practice') startPractice(practiceDifficulty, undefined, true);
            }}
          >
            <Shuffle size={14} />
            Practice
          </button>
          <button
            type="button"
            className={`mode-pill ${mode === 'mega' ? 'active' : ''}`}
            onClick={() => {
              if (mode !== 'mega') startMega(undefined, true);
            }}
          >
            <Grid3x3 size={14} />
            Mega 9×9
          </button>
          <button
            type="button"
            className={`mode-pill mode-editor ${mode === 'editor' ? 'active' : ''}`}
            onClick={() => {
              clearTransitionTimers();
              setCustomTransition(null);
              saveCurrentModeSnapshot();
              setMode('editor');
            }}
          >
            <Hammer size={14} />
            Create
          </button>
        </nav>

        <div className="topbar-actions">
          <button
            type="button"
            className="icon-btn"
            onClick={toggleTheme}
            aria-label={theme === 'light' ? 'Switch to dark mode' : 'Switch to light mode'}
            title={theme === 'light' ? 'Dark mode' : 'Light mode'}
          >
            {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={toggleMute}
            aria-label={muted ? 'Unmute audio' : 'Mute audio'}
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted ? <VolumeX size={18} /> : <Volume2 size={18} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowStats(true)}
            aria-label="Daily stats"
            title="Stats"
          >
            <BarChart3 size={18} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowHelp(true)}
            aria-label="How to play"
            title="How to play"
          >
            <HelpCircle size={18} />
          </button>
        </div>
      </header>

      <main
        className={`game-stage ${
          customTransition?.phase === 'leaving'
            ? 'is-stage-leaving'
            : customTransition?.phase === 'entering'
              ? 'is-stage-entering'
              : ''
        }`}
      >
        {/* Kept mounted (just hidden) outside Create mode so the draft survives a test play. */}
        <div className="editor-host" hidden={mode !== 'editor'}>
          <LevelEditor onPlayCustom={playCustomLevel} onToast={showToast} />
        </div>
        {mode !== 'editor' && (
          <>
            {mode === 'practice' && (
              <div className="practice-bar">
                {(['warmup', 'daily', 'expert'] as Difficulty[]).map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`diff-chip ${practiceDifficulty === d ? 'active' : ''}`}
                    onClick={() => startPractice(d, practiceIndex + 1)}
                  >
                    {d === 'warmup' ? 'Easy 5×5' : d === 'daily' ? 'Medium 6×6' : 'Hard 7×7'}
                  </button>
                ))}
                <button
                  type="button"
                  className="new-seed-btn"
                  onClick={() => startPractice(practiceDifficulty, practiceIndex + 1)}
                >
                  <Shuffle size={14} /> New Puzzle
                </button>
              </div>
            )}

            {mode === 'mega' && (
              <div className="practice-bar">
                <span className="mega-badge">9×9 Mega Circuit • 5 Goals</span>
                <button
                  type="button"
                  className="new-seed-btn"
                  onClick={() => startMega(megaIndex + 1)}
                >
                  <Shuffle size={14} /> New Mega Circuit
                </button>
              </div>
            )}

            {mode === 'custom' && customPuzzle && (
              <div className="custom-banner">
                <div className="custom-banner-left">
                  <Link2 size={15} />
                  <span>Custom Level: {customPuzzle.label}</span>
                </div>
                <div className="victory-actions">
                  <button type="button" className="util-btn" onClick={handleCopyLevelLink}>
                    <Copy size={14} /> Copy Link
                  </button>
                  <button
                    type="button"
                    className="util-btn"
                    onClick={() => {
                      clearTransitionTimers();
                      setCustomTransition(null);
                      saveCurrentModeSnapshot();
                      setMode('editor');
                    }}
                  >
                    <Hammer size={14} /> Make Your Own
                  </button>
                </div>
              </div>
            )}

            {/* Clean 3-pill status bar */}
            <section className="hud-strip hud-simple">
              <div className="hud-pill">
                <span className="hud-label">Goals Lit</span>
                <span
                  className={`hud-value ${
                    sim.litTargets.size === puzzle.targets.length ? 'text-green' : ''
                  }`}
                >
                  {sim.litTargets.size} / {puzzle.targets.length}
                </span>
              </div>
              <div className="hud-pill">
                <span className="hud-label">Pieces Used (Goal ≤ {puzzle.parNodes})</span>
                <span className={`hud-value ${nodesUsed > puzzle.parNodes ? 'text-amber' : ''}`}>
                  {nodesUsed} / {puzzle.maxNodes}
                </span>
              </div>
              <div className="hud-pill hud-time-pill">
                <span className="hud-label">Time</span>
                <div className="hud-time-row">
                  <span className="hud-value mono">{formatDuration(elapsedSec)}</span>
                  {!sim.solved && isDailyLocked && (
                    <button
                      type="button"
                      className="timer-toggle-btn"
                      onClick={handleStartDaily}
                      aria-label="Start daily challenge"
                    >
                      <Play size={12} /> Start
                    </button>
                  )}
                  {!sim.solved && mode !== 'daily' && (
                    <button
                      type="button"
                      className={`timer-toggle-btn ${timerRunning ? 'is-running' : ''}`}
                      onClick={() => setTimerRunning((r) => !r)}
                      aria-label={timerRunning ? 'Pause timer' : 'Start timer'}
                    >
                      {timerRunning ? <Pause size={12} /> : <Play size={12} />}
                      {timerRunning ? 'Pause' : elapsedSec > 0 ? 'Resume' : 'Start Timer'}
                    </button>
                  )}
                </div>
              </div>
            </section>

            {/* Simple 1-line guidance */}
            {!sim.shortCircuit && !sim.solved && (
              <p className="simple-hint-line">
                {isDailyLocked
                  ? 'Press Start to unlock today’s board and start the clock.'
                  : `Click empty squares to bounce the laser into every green goal.${
                      puzzle.bonuses.length > 0
                        ? ` Pass through ${
                            puzzle.bonuses.length > 1 ? 'the gold stars' : 'the gold star'
                          } for a bonus!`
                        : ''
                    }`}
              </p>
            )}

            {sim.shortCircuit && (
              <div className="alert-banner alert-danger">
                Trap hit! Move a mirror or splitter so the beam avoids the red flame.
              </div>
            )}

            {sim.solved && (
              <div className="victory-banner">
                <div className="victory-text">
                  <div className="victory-title">
                    <Sparkles size={18} />
                    {isOptimal
                      ? `PERFECT CIRCUIT! (${scoreInfo.boltEmoji} • ${scoreInfo.score}/100)`
                      : `PUZZLE SOLVED! (${scoreInfo.boltEmoji} • ${scoreInfo.score}/100)`}
                  </div>
                  <p>
                    {nodesUsed} {nodesUsed === 1 ? 'piece' : 'pieces'} used •{' '}
                    {puzzle.bonuses.length === 0
                      ? 'All goals lit'
                      : sim.bonusComplete
                        ? 'Bonus star collected'
                        : 'Missed optional star'}{' '}
                    • {formatDuration(elapsedSec)}
                    {hintsUsed > 0
                      ? ` • ${hintsUsed} hint${hintsUsed > 1 ? 's' : ''} (-${scoreInfo.hintPenalty} pts)`
                      : ''}
                  </p>
                </div>
                <div className="victory-actions">
                  <button type="button" className="primary-btn" onClick={handleShareResult}>
                    {copied ? <Check size={15} /> : <Copy size={15} />}
                    {copied ? 'Copied!' : 'Share Score'}
                  </button>
                  {(mode === 'practice' || mode === 'mega') && (
                    <button
                      type="button"
                      className="secondary-btn"
                      onClick={() =>
                        mode === 'mega'
                          ? startMega(megaIndex + 1)
                          : startPractice(practiceDifficulty, practiceIndex + 1)
                      }
                    >
                      Next Puzzle
                    </button>
                  )}
                </div>
              </div>
            )}

            {sim.solved && mode === 'daily' && community && (
              <DailyComparisonChart community={community} />
            )}

            <MatrixBoard
              puzzle={puzzle}
              placed={placed}
              sim={sim}
              activeTool={activeTool}
              hintedKeys={hintedKeys}
              locked={isDailyLocked}
              readOnly={isDailyFinished}
              onUnlockStart={handleStartDaily}
              onCellClick={handleCellClick}
              onCellRightClick={handleCellRightClick}
            />

            <section className="dock">
              <div className="tool-group" role="toolbar" aria-label="Puzzle Pieces">
                <button
                  type="button"
                  className={`tool-btn ${activeTool === 'slash' ? 'active' : ''}`}
                  onClick={() => setActiveTool('slash')}
                  disabled={isBoardFrozen}
                >
                  <span className="tool-symbol">/</span>
                  <span className="tool-name">Mirror</span>
                  <kbd>1</kbd>
                </button>

                <button
                  type="button"
                  className={`tool-btn ${activeTool === 'backslash' ? 'active' : ''}`}
                  onClick={() => setActiveTool('backslash')}
                  disabled={isBoardFrozen}
                >
                  <span className="tool-symbol">\</span>
                  <span className="tool-name">Mirror</span>
                  <kbd>2</kbd>
                </button>

                <button
                  type="button"
                  className={`tool-btn tool-btn-splitter ${
                    activeTool === 'splitter' ? 'active' : ''
                  }`}
                  onClick={() => setActiveTool('splitter')}
                  disabled={isBoardFrozen}
                >
                  <span className="tool-symbol">❖</span>
                  <span className="tool-name">
                    Split ({Math.max(0, puzzle.maxSplitters - splittersUsed)})
                  </span>
                  <kbd>3</kbd>
                </button>

                <button
                  type="button"
                  className={`tool-btn ${activeTool === 'erase' ? 'active' : ''}`}
                  onClick={() => setActiveTool('erase')}
                  disabled={isBoardFrozen}
                >
                  <Eraser size={16} />
                  <span className="tool-name">Erase</span>
                  <kbd>0</kbd>
                </button>
              </div>

              <div className="utility-group">
                <button
                  type="button"
                  className="util-btn"
                  onClick={handleUndo}
                  disabled={isBoardFrozen || undoStack.length === 0}
                  title="Undo (Z)"
                >
                  <Undo2 size={16} /> Undo
                </button>
                <button
                  type="button"
                  className="util-btn"
                  onClick={handleReset}
                  disabled={
                    isBoardFrozen ||
                    (mode === 'daily'
                      ? nodesUsed === 0 && hintedKeys.size === 0
                      : nodesUsed === 0 && elapsedSec === 0 && !timerRunning)
                  }
                  title={
                    mode === 'daily'
                      ? 'Clear placed pieces (R)'
                      : 'Reset game & timer (R)'
                  }
                >
                  <RotateCcw size={16} /> {mode === 'daily' ? 'Clear' : 'Reset'}
                </button>
                <button
                  type="button"
                  className="util-btn util-hint"
                  onClick={handleHint}
                  disabled={
                    isBoardFrozen || sim.solved || !hasSolutionHints || hintCooldownSec > 0
                  }
                  title={
                    !hasSolutionHints
                      ? 'No hints stored for this custom puzzle'
                      : hintCooldownSec > 0
                        ? `Wait ${hintCooldownSec}s before using a hint`
                        : 'Place 1 safe piece (H)'
                  }
                >
                  <Lightbulb size={16} />{' '}
                  {hasSolutionHints && !sim.solved && !isBoardFrozen && hintCooldownSec > 0
                    ? `Hint (${hintCooldownSec}s)`
                    : 'Hint'}
                </button>
              </div>
            </section>
          </>
        )}
      </main>

      {customTransition?.phase === 'leaving' && (
        <div className="circuit-transfer-overlay" role="status" aria-live="polite">
          <div className="circuit-transfer-card">
            <div className="circuit-transfer-badge">
              <Zap size={16} />
              <span>Signal Link Locked</span>
            </div>
            <div className="circuit-transfer-title">
              Entering {customTransition.label || 'Friend’s Circuit'}…
            </div>
            <div className="circuit-transfer-track" aria-hidden="true">
              <span className="circuit-transfer-beam" />
            </div>
          </div>
        </div>
      )}

      {toast && <div className="toast-pill">{toast}</div>}

      <HowToPlayModal open={showHelp} onClose={closeHelp} />
      <StatsModal
        open={showStats}
        onClose={() => setShowStats(false)}
        stats={stats}
        community={community}
        dailySolved={dailyCompleted || (mode === 'daily' && sim.solved)}
        canShare={mode !== 'editor' && (sim.solved || dailyCompleted)}
        copied={copied}
        playerId={playerId}
        onUpdatePlayerId={handleUpdatePlayerId}
        onShare={handleShareResult}
        onClearProgress={handleClearProgress}
      />
    </div>
  );
}

export default App;
