import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Copy,
  Eraser,
  Flame,
  Gem,
  Link2,
  Play,
  Radio,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { apiSaveCustomLevel, resolveSharedPuzzleInput } from '../game/api';
import { simulateCircuit } from '../game/raytrace';
import {
  buildCustomShareUrl,
  buildShortCustomShareUrl,
  encodeCustomLevel,
} from '../game/shareCode';
import { sound } from '../game/sound';
import { coordKey } from '../game/types';
import type {
  Coord,
  Difficulty,
  Direction,
  FixedCell,
  PlacedNodes,
  Puzzle,
  ToolType,
} from '../game/types';
import { MatrixBoard } from './MatrixBoard';
import type { EditorPaintBrush } from './MatrixBoard';

interface LevelEditorProps {
  onPlayCustom: (puzzle: Puzzle, options?: { animateTransfer?: boolean }) => void;
  onToast: (msg: string) => void;
}

const DIR_CYCLE: Direction[] = ['N', 'E', 'S', 'W'];

/** Creates a starter grid with 1 laser and 1 goal so the board works out of the box. */
function makeStarterGrid(size: number): FixedCell[][] {
  const grid: FixedCell[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => ({ type: 'empty' }))
  );
  grid[0][1] = { type: 'emitter', dir: 'S' };
  grid[size - 2][size - 2] = { type: 'target' };
  return grid;
}

/**
 * Streamlined 3-step Custom Level Editor:
 * 1. Choose board size & name
 * 2. Paint squares (Laser, Goals, Walls, Traps, Stars) or switch to Test Puzzle
 * 3. Copy Share Link to send to friends
 */
export const LevelEditor: React.FC<LevelEditorProps> = ({ onPlayCustom, onToast }) => {
  const [size, setSize] = useState<number>(6);
  const [title, setTitle] = useState<string>('My Puzzle');
  const [grid, setGrid] = useState<FixedCell[][]>(() => makeStarterGrid(6));
  const [parNodes, setParNodes] = useState<number>(4);
  const [maxNodes, setMaxNodes] = useState<number>(6);
  const [maxSplitters, setMaxSplitters] = useState<number>(2);
  const [showLimits, setShowLimits] = useState<boolean>(false);

  const [subMode, setSubMode] = useState<'paint' | 'test'>('paint');
  const [brush, setBrush] = useState<EditorPaintBrush>('target');
  const [testTool, setTestTool] = useState<ToolType | 'erase'>('slash');
  const [testPlaced, setTestPlaced] = useState<PlacedNodes>({});
  const [verifiedSolution, setVerifiedSolution] = useState<PlacedNodes>({});
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [importInput, setImportInput] = useState<string>('');
  const [isOpeningLink, setIsOpeningLink] = useState<boolean>(false);
  const lastSharedRef = useRef<{ contentKey: string; shortId: string } | null>(null);

  /** Rebuilds a live Puzzle object from the current grid for simulation & sharing. */
  const draftPuzzle: Puzzle = useMemo(() => {
    let emitter: { r: number; c: number; dir: Direction } = { r: 0, c: 0, dir: 'E' };
    const targets: Coord[] = [];
    const bonuses: Coord[] = [];

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const cell = grid[r][c];
        if (cell.type === 'emitter' && cell.dir) {
          emitter = { r, c, dir: cell.dir };
        } else if (cell.type === 'target') {
          targets.push({ r, c });
        } else if (cell.type === 'bonus') {
          bonuses.push({ r, c });
        }
      }
    }

    const difficulty: Difficulty =
      size === 5 ? 'warmup' : size === 7 ? 'expert' : size >= 9 ? 'mega' : 'daily';

    return {
      id: 'editor-draft',
      label: title.trim() || 'My Puzzle',
      difficulty,
      size,
      emitter,
      grid,
      targets,
      bonuses,
      parNodes: Math.min(parNodes, maxNodes),
      maxNodes,
      maxSplitters,
      solutionNodes: verifiedSolution,
      isCustom: true,
    };
  }, [grid, size, title, parNodes, maxNodes, maxSplitters, verifiedSolution]);

  const activePlaced = subMode === 'test' ? testPlaced : {};
  const emptySim = useMemo(() => simulateCircuit(draftPuzzle, {}), [draftPuzzle]);
  const sim = useMemo(() => simulateCircuit(draftPuzzle, activePlaced), [draftPuzzle, activePlaced]);

  const testNodesUsed = Object.keys(testPlaced).length;
  const testSplittersUsed = Object.values(testPlaced).filter((t) => t === 'splitter').length;
  const verifiedNodesCount = Object.keys(verifiedSolution).length;
  const verifiedSplittersCount = Object.values(verifiedSolution).filter((t) => t === 'splitter').length;
  const isVerified =
    verifiedNodesCount > 0 &&
    verifiedNodesCount <= maxNodes &&
    verifiedSplittersCount <= maxSplitters &&
    !emptySim.solved;
  const canShare = draftPuzzle.targets.length > 0;

  /** Resizes the grid cleanly and resets test placements. */
  const handleResize = (nextSize: number) => {
    setSize(nextSize);
    setGrid(makeStarterGrid(nextSize));
    setTestPlaced({});
    setVerifiedSolution({});
    setSubMode('paint');
    // Scale default piece cap comfortably for larger circuits.
    if (nextSize >= 9) {
      setMaxNodes(12);
      setParNodes(8);
      setMaxSplitters(4);
    } else if (nextSize === 7) {
      setMaxNodes(8);
      setParNodes(6);
      setMaxSplitters(3);
    } else {
      setMaxNodes(6);
      setParNodes(4);
      setMaxSplitters(2);
    }
  };

  /** Handles clicking a grid square in either Build or Test mode. */
  const handleCellClick = (r: number, c: number) => {
    if (subMode === 'paint') {
      const current = grid[r][c];
      const nextGrid = grid.map((row) => row.map((cell) => ({ ...cell })));

      if (brush === 'emitter') {
        if (current.type === 'emitter' && current.dir) {
          const nextDir = DIR_CYCLE[(DIR_CYCLE.indexOf(current.dir) + 1) % DIR_CYCLE.length];
          nextGrid[r][c] = { type: 'emitter', dir: nextDir };
          sound.playRotate();
        } else {
          for (let rr = 0; rr < size; rr++) {
            for (let cc = 0; cc < size; cc++) {
              if (nextGrid[rr][cc].type === 'emitter') {
                nextGrid[rr][cc] = { type: 'empty' };
              }
            }
          }
          nextGrid[r][c] = { type: 'emitter', dir: draftPuzzle.emitter.dir };
          sound.playPlace();
        }
      } else if (brush === 'erase') {
        if (current.type === 'emitter') {
          onToast('Keep 1 Laser on the board — select Laser to move or rotate it.');
          return;
        }
        nextGrid[r][c] = { type: 'empty' };
        sound.playRemove();
      } else {
        if (current.type === 'emitter') {
          onToast('Move the Laser first before replacing this square.');
          return;
        }
        if (current.type === brush) {
          nextGrid[r][c] = { type: 'empty' };
          sound.playRemove();
        } else {
          nextGrid[r][c] = { type: brush };
          sound.playPlace();
        }
      }

      setGrid(nextGrid);
      setVerifiedSolution({});
      setTestPlaced((prev) => {
        const cleaned: PlacedNodes = {};
        for (const [k, v] of Object.entries(prev)) {
          const [rr, cc] = k.split(',').map(Number);
          if (nextGrid[rr]?.[cc]?.type === 'empty') cleaned[k] = v;
        }
        return cleaned;
      });
      return;
    }

    // Test mode: place mirrors & splitters on empty squares
    if (grid[r][c].type !== 'empty') return;
    const key = coordKey(r, c);
    const currentTool = testPlaced[key];

    if (testTool === 'erase') {
      if (!currentTool) return;
      const next = { ...testPlaced };
      delete next[key];
      setTestPlaced(next);
      sound.playRemove();
      return;
    }

    const next = { ...testPlaced };
    if (!currentTool) {
      if (testNodesUsed >= maxNodes) {
        onToast(`Reached max pieces (${maxNodes}). Open Piece Limits to raise it.`);
        return;
      }
      if (testTool === 'splitter' && testSplittersUsed >= maxSplitters) {
        onToast(`Reached max splitters (${maxSplitters}).`);
        return;
      }
      next[key] = testTool;
      sound.playPlace();
    } else {
      const cycle: Array<ToolType | null> =
        testSplittersUsed < maxSplitters || currentTool === 'splitter'
          ? ['slash', 'backslash', 'splitter', null]
          : ['slash', 'backslash', null];
      const nextVal = cycle[(cycle.indexOf(currentTool) + 1) % cycle.length];
      if (nextVal === null) {
        delete next[key];
        sound.playRemove();
      } else {
        next[key] = nextVal;
        sound.playRotate();
      }
    }

    setTestPlaced(next);
    const check = simulateCircuit(draftPuzzle, next);
    if (check.solved) {
      if (emptySim.solved) {
        setVerifiedSolution({});
        onToast('Goals are already hit with 0 pieces — add a wall or move a goal!');
        return;
      }
      const used = Object.keys(next).length;
      if (used === 0) return;
      setVerifiedSolution(next);
      setParNodes(used);
      sound.playWin(check.bonusComplete);
      onToast(`Solved! Goal pieces set to ${used} and puzzle verified.`);
    }
  };

  const handleCellRightClick = (r: number, c: number) => {
    if (subMode === 'paint') {
      if (grid[r][c].type === 'emitter') {
        onToast('Click the Laser square with the Laser tool to rotate it.');
        return;
      }
      const nextGrid = grid.map((row) => row.map((cell) => ({ ...cell })));
      nextGrid[r][c] = { type: 'empty' };
      setGrid(nextGrid);
      setVerifiedSolution({});
      sound.playRemove();
    } else {
      const key = coordKey(r, c);
      if (!testPlaced[key]) return;
      const next = { ...testPlaced };
      delete next[key];
      setTestPlaced(next);
      sound.playRemove();
    }
  };

  const handleCopyShareLink = async () => {
    if (!canShare) {
      onToast('Add at least 1 Green Goal before sharing.');
      return;
    }
    // Reuse the short link while the level is unchanged, rather than storing a new copy per click.
    const contentKey = encodeCustomLevel(draftPuzzle);
    let shortId =
      lastSharedRef.current?.contentKey === contentKey ? lastSharedRef.current.shortId : null;
    if (!shortId) {
      const saved = await apiSaveCustomLevel(draftPuzzle);
      if (saved) {
        shortId = saved.shortId;
        lastSharedRef.current = { contentKey, shortId };
      }
    }
    const url = shortId ? buildShortCustomShareUrl(shortId) : buildCustomShareUrl(draftPuzzle);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
      onToast(
        shortId
          ? 'Short share link copied! Send it to a friend.'
          : 'Share link copied! Send it to a friend.'
      );
      window.setTimeout(() => setCopiedUrl(false), 2400);
    } catch {
      onToast('Clipboard unavailable — copy URL from address bar.');
    }
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = importInput.trim();
    if (!raw || isOpeningLink) return;

    setIsOpeningLink(true);
    try {
      const resolved = await resolveSharedPuzzleInput(raw);
      if (!resolved) {
        onToast('Invalid level link or code.');
        return;
      }
      setImportInput('');
      onPlayCustom(resolved, { animateTransfer: true });
    } finally {
      setIsOpeningLink(false);
    }
  };

  return (
    <div className="editor-shell">
      {/* Step 1: Size & Name */}
      <div className="editor-card">
        <div className="editor-row">
          <div className="editor-field">
            <label htmlFor="level-title">1. Name Your Puzzle</label>
            <input
              id="level-title"
              className="editor-input"
              maxLength={32}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Corner Bounce"
            />
          </div>

          <div className="editor-field editor-field-auto">
            <span className="editor-group-label">Board Size</span>
            <div className="practice-bar">
              {[5, 6, 7, 9].map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`diff-chip ${size === s ? 'active' : ''}`}
                  onClick={() => handleResize(s)}
                >
                  {s === 9 ? '9×9 Mega' : `${s}×${s}`}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="editor-row">
          <button
            type="button"
            className="util-btn"
            onClick={() => setShowLimits((v) => !v)}
          >
            <SlidersHorizontal size={14} />
            {showLimits ? 'Hide Piece Limits' : `Piece Limits (Max ${maxNodes}, Splits ${maxSplitters})`}
          </button>
          <span className={`status-badge ${isVerified ? 'status-verified' : 'status-unverified'}`}>
            {isVerified ? <CheckCircle2 size={14} /> : null}
            {isVerified ? 'Tested & Solvable' : 'Not Tested Yet'}
          </span>
        </div>

        {showLimits && (
          <div className="editor-row">
            <div className="editor-field">
              <span className="editor-group-label">Max Pieces Allowed</span>
              <div className="stepper">
                <button
                  type="button"
                  onClick={() => {
                    const next = Math.max(1, maxNodes - 1);
                    setMaxNodes(next);
                    setParNodes((p) => Math.min(p, next));
                    if (Object.keys(verifiedSolution).length > next) {
                      setVerifiedSolution({});
                    }
                  }}
                >
                  -
                </button>
                <span>{maxNodes}</span>
                <button type="button" onClick={() => setMaxNodes((v) => Math.min(20, v + 1))}>
                  +
                </button>
              </div>
            </div>

            <div className="editor-field">
              <span className="editor-group-label">Max Splitters</span>
              <div className="stepper">
                <button
                  type="button"
                  onClick={() => {
                    const next = Math.max(0, maxSplitters - 1);
                    setMaxSplitters(next);
                    const solSplits = Object.values(verifiedSolution).filter((t) => t === 'splitter').length;
                    if (solSplits > next) {
                      setVerifiedSolution({});
                    }
                  }}
                >
                  -
                </button>
                <span>{maxSplitters}</span>
                <button type="button" onClick={() => setMaxSplitters((v) => Math.min(10, v + 1))}>
                  +
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Step 2: Build vs Test Toggle */}
      <div className="mode-switch">
        <button
          type="button"
          className={`mode-pill ${subMode === 'paint' ? 'active' : ''}`}
          onClick={() => setSubMode('paint')}
        >
          <Wrench size={14} /> 2. Build Board
        </button>
        <button
          type="button"
          className={`mode-pill mode-editor ${subMode === 'test' ? 'active' : ''}`}
          onClick={() => setSubMode('test')}
        >
          <Play size={14} /> 3. Test Solution
        </button>
      </div>

      <p className="simple-hint-line">
        {subMode === 'paint'
          ? 'Pick a tool below, then click squares. Click the Laser again to rotate it.'
          : 'Place mirrors and splitters to test your puzzle. Solving it marks it Ready to Share!'}
      </p>

      <MatrixBoard
        puzzle={draftPuzzle}
        placed={activePlaced}
        sim={sim}
        activeTool={testTool}
        hintedKeys={new Set()}
        editorMode={subMode === 'paint'}
        editorBrush={brush}
        onCellClick={handleCellClick}
        onCellRightClick={handleCellRightClick}
      />

      {subMode === 'paint' ? (
        <div className="dock">
          <div className="tool-group tool-group-paint" role="toolbar" aria-label="Build Tools">
            <button
              type="button"
              className={`tool-btn ${brush === 'emitter' ? 'active' : ''}`}
              onClick={() => setBrush('emitter')}
            >
              <Radio size={16} /> Laser
            </button>
            <button
              type="button"
              className={`tool-btn ${brush === 'target' ? 'active' : ''}`}
              onClick={() => setBrush('target')}
            >
              <Sparkles size={16} /> Goal
            </button>
            <button
              type="button"
              className={`tool-btn ${brush === 'wall' ? 'active' : ''}`}
              onClick={() => setBrush('wall')}
            >
              <Shield size={16} /> Wall
            </button>
            <button
              type="button"
              className={`tool-btn ${brush === 'hazard' ? 'active' : ''}`}
              onClick={() => setBrush('hazard')}
            >
              <Flame size={16} /> Trap
            </button>
            <button
              type="button"
              className={`tool-btn ${brush === 'bonus' ? 'active' : ''}`}
              onClick={() => setBrush('bonus')}
            >
              <Gem size={16} /> Star
            </button>
            <button
              type="button"
              className={`tool-btn ${brush === 'erase' ? 'active' : ''}`}
              onClick={() => setBrush('erase')}
            >
              <Eraser size={16} /> Clear
            </button>
          </div>
        </div>
      ) : (
        <div className="dock">
          <div className="tool-group" role="toolbar" aria-label="Test Pieces">
            <button
              type="button"
              className={`tool-btn ${testTool === 'slash' ? 'active' : ''}`}
              onClick={() => setTestTool('slash')}
            >
              <span className="tool-symbol">/</span> Mirror
            </button>
            <button
              type="button"
              className={`tool-btn ${testTool === 'backslash' ? 'active' : ''}`}
              onClick={() => setTestTool('backslash')}
            >
              <span className="tool-symbol">\</span> Mirror
            </button>
            <button
              type="button"
              className={`tool-btn tool-btn-splitter ${testTool === 'splitter' ? 'active' : ''}`}
              onClick={() => setTestTool('splitter')}
            >
              <span className="tool-symbol">❖</span> Split ({maxSplitters - testSplittersUsed})
            </button>
            <button
              type="button"
              className={`tool-btn ${testTool === 'erase' ? 'active' : ''}`}
              onClick={() => setTestTool('erase')}
            >
              <Eraser size={16} /> Erase
            </button>
          </div>

          <div className="utility-group">
            <button
              type="button"
              className="util-btn"
              onClick={() => setTestPlaced({})}
              disabled={testNodesUsed === 0}
            >
              <RotateCcw size={15} /> Clear Test Pieces
            </button>
          </div>
        </div>
      )}

      {/* Share & Play Actions */}
      <div className="editor-status-bar">
        <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>
          {draftPuzzle.targets.length} {draftPuzzle.targets.length === 1 ? 'Goal' : 'Goals'} •{' '}
          {draftPuzzle.bonuses.length} {draftPuzzle.bonuses.length === 1 ? 'Star' : 'Stars'}
        </span>

        <div className="victory-actions">
          <button
            type="button"
            className="secondary-btn"
            disabled={!canShare}
            onClick={() => onPlayCustom(draftPuzzle)}
          >
            <Play size={15} /> Play Now
          </button>
          <button
            type="button"
            className="primary-btn"
            disabled={!canShare}
            onClick={handleCopyShareLink}
          >
            {copiedUrl ? <Check size={15} /> : <Copy size={15} />}
            {copiedUrl ? 'Link Copied!' : 'Share with Friend'}
          </button>
        </div>
      </div>

      <form className="editor-card" onSubmit={handleImport}>
        <div className="editor-field">
          <label htmlFor="import-level">Open a Friend&apos;s Puzzle Link</label>
          <div className="import-box">
            <input
              id="import-level"
              className="editor-input"
              value={importInput}
              onChange={(e) => setImportInput(e.target.value)}
              placeholder="Paste their shared link here..."
            />
            <button type="submit" className="secondary-btn" disabled={isOpeningLink}>
              <Link2 size={15} /> {isOpeningLink ? 'Opening…' : 'Open'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
