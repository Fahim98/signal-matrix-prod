import React from 'react';
import { Flame, Gem, Play, Radio, Shield, Sparkles } from 'lucide-react';
import { DIR_DELTA } from '../game/raytrace';
import { coordKey } from '../game/types';
import type { Direction, PlacedNodes, Puzzle, SimulationResult, ToolType } from '../game/types';

export type EditorPaintBrush = 'emitter' | 'target' | 'wall' | 'hazard' | 'bonus' | 'erase';

interface MatrixBoardProps {
  puzzle: Puzzle;
  placed: PlacedNodes;
  sim: SimulationResult;
  activeTool: ToolType | 'erase';
  hintedKeys: Set<string>;
  /** When true, every cell is clickable so the Level Editor can paint terrain/fixtures directly. */
  editorMode?: boolean;
  editorBrush?: EditorPaintBrush;
  /** When true (Daily mode before pressing Start), board nodes cannot be interacted with. */
  locked?: boolean;
  /** When true (a completed Daily), the board stays visible and unblurred but can't be edited. */
  readOnly?: boolean;
  onUnlockStart?: () => void;
  onCellClick: (r: number, c: number) => void;
  onCellRightClick: (r: number, c: number) => void;
}

/** Maps cardinal direction to CSS rotation degrees (base icon points East/right). */
const EMITTER_ROTATION: Record<Direction, number> = {
  E: 0,
  S: 90,
  W: 180,
  N: 270,
};

const COL_LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'];

/**
 * Renders an optical node glyph (`/` mirror, `\` mirror, or `❖` splitter) inside a cell.
 * Shared between placed nodes and translucent hover previews.
 */
function ToolGlyph({ type, preview = false }: { type: ToolType; preview?: boolean }) {
  const opacity = preview ? 0.35 : 1;
  if (type === 'slash') {
    return (
      <svg viewBox="0 0 100 100" className="tool-svg" style={{ opacity }}>
        <line
          x1="22"
          y1="78"
          x2="78"
          y2="22"
          stroke="currentColor"
          strokeWidth="10"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (type === 'backslash') {
    return (
      <svg viewBox="0 0 100 100" className="tool-svg" style={{ opacity }}>
        <line
          x1="22"
          y1="22"
          x2="78"
          y2="78"
          stroke="currentColor"
          strokeWidth="10"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 100 100" className="tool-svg tool-splitter" style={{ opacity }}>
      <polygon
        points="50,17 83,50 50,83 17,50"
        fill="rgba(79, 70, 229, 0.1)"
        stroke="currentColor"
        strokeWidth="6.5"
        strokeLinejoin="round"
      />
      <circle cx="50" cy="50" r="7.5" fill="currentColor" />
    </svg>
  );
}

/**
 * Interactive optical grid + synchronized SVG laser beam overlay.
 * Coordinate system: each cell occupies a 100×100 unit square in `viewBox`, so cell `(r, c)`
 * has its exact center at `(c * 100 + 50, r * 100 + 50)`.
 */
export const MatrixBoard: React.FC<MatrixBoardProps> = ({
  puzzle,
  placed,
  sim,
  activeTool,
  hintedKeys,
  editorMode = false,
  editorBrush = 'wall',
  locked = false,
  readOnly = false,
  onUnlockStart,
  onCellClick,
  onCellRightClick,
}) => {
  const { size, grid } = puzzle;
  const viewSize = size * 100;

  const beamColor = sim.shortCircuit
    ? 'var(--beam-hazard)'
    : sim.solved
      ? 'var(--beam-solved)'
      : 'var(--beam-color)';
  const beamGlowColor = sim.shortCircuit
    ? 'var(--beam-hazard-glow)'
    : sim.solved
      ? 'var(--beam-solved-glow)'
      : 'var(--beam-glow)';

  return (
    <div
      className={`board-frame ${size >= 9 ? 'board-mega' : ''} ${
        sim.solved ? 'board-solved' : ''
      } ${sim.shortCircuit ? 'board-hazard' : ''} ${editorMode ? 'board-editing' : ''}`}
    >
      {/* Top column axis labels (A, B, C...) */}
      <div
        className="axis-cols"
        style={{ gridTemplateColumns: `repeat(${size}, minmax(0, 1fr))` }}
        aria-hidden="true"
      >
        {Array.from({ length: size }, (_, c) => (
          <span key={c}>{COL_LABELS[c] ?? c + 1}</span>
        ))}
      </div>

      <div className="board-inner-row">
        {/* Left row axis labels (1, 2, 3...) */}
        <div
          className="axis-rows"
          style={{ gridTemplateRows: `repeat(${size}, minmax(0, 1fr))` }}
          aria-hidden="true"
        >
          {Array.from({ length: size }, (_, r) => (
            <span key={r}>{r + 1}</span>
          ))}
        </div>

        <div className="board-canvas-wrap">
          <div
            className={`board-grid ${locked ? 'board-locked-blur' : ''}`}
            style={{
              gridTemplateColumns: `repeat(${size}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${size}, minmax(0, 1fr))`,
            }}
          >
            {grid.map((row, r) =>
              row.map((cell, c) => {
                const key = coordKey(r, c);
                const tool = placed[key];
                const isLitTarget = sim.litTargets.has(key);
                const isLitBonus = sim.litBonuses.has(key);
                const isHitHazard = sim.hitHazards.has(key);
                const isBeamCell = sim.beamCells.has(key);
                const isHinted = hintedKeys.has(key);
                const isInteractive =
                  !locked && !readOnly && (editorMode || cell.type === 'empty');

                return (
                  <button
                    key={key}
                    type="button"
                    className={[
                      'matrix-cell',
                      `cell-${cell.type}`,
                      tool ? 'cell-has-tool' : '',
                      isLitTarget ? 'is-lit-target' : '',
                      isLitBonus ? 'is-lit-bonus' : '',
                      isHitHazard ? 'is-hit-hazard' : '',
                      isBeamCell ? 'is-beam-cell' : '',
                      isHinted ? 'is-hinted' : '',
                      isInteractive ? 'is-interactive' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onClick={() => isInteractive && onCellClick(r, c)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      if (isInteractive) onCellRightClick(r, c);
                    }}
                    aria-label={`${COL_LABELS[c] ?? c + 1}${r + 1} ${
                      cell.type !== 'empty' ? cell.type : tool ?? 'empty'
                    }`}
                  >
                    {cell.type === 'emitter' && cell.dir && (
                      <div
                        className="emitter-icon"
                        style={{ transform: `rotate(${EMITTER_ROTATION[cell.dir]}deg)` }}
                        title={
                          editorMode
                            ? 'Laser Emitter (click again to rotate)'
                            : 'Laser Emitter'
                        }
                      >
                        <Radio size={20} strokeWidth={2.3} />
                        <span className="emitter-nozzle" />
                      </div>
                    )}

                    {cell.type === 'target' && (
                      <div className="target-icon" title="Target Receptor">
                        <span className="target-ring" />
                        <span className="target-core" />
                      </div>
                    )}

                    {cell.type === 'wall' && (
                      <div className="wall-icon" title="Wall Blocker">
                        <Shield size={18} strokeWidth={2} />
                      </div>
                    )}

                    {cell.type === 'hazard' && (
                      <div className="hazard-icon" title="Overload Mine — Do Not Hit">
                        <Flame size={19} strokeWidth={2.2} />
                      </div>
                    )}

                    {cell.type === 'bonus' && (
                      <div className="bonus-icon" title="Bonus Relay Crystal">
                        {isLitBonus ? (
                          <Sparkles size={19} strokeWidth={2.2} />
                        ) : (
                          <Gem size={18} strokeWidth={2} />
                        )}
                      </div>
                    )}

                    {cell.type === 'empty' && tool && (
                      <div className={`placed-node node-${tool}`}>
                        <ToolGlyph type={tool} />
                      </div>
                    )}

                    {isInteractive &&
                      !editorMode &&
                      cell.type === 'empty' &&
                      !tool &&
                      activeTool !== 'erase' && (
                      <div className="hover-preview">
                        <ToolGlyph type={activeTool} preview />
                      </div>
                    )}

                    {editorMode && cell.type === 'empty' && editorBrush !== 'erase' && (
                      <div className="hover-preview editor-hover-badge">
                        {editorBrush === 'emitter' && <Radio size={17} />}
                        {editorBrush === 'target' && <span className="mini-dot mini-green" />}
                        {editorBrush === 'wall' && <Shield size={16} />}
                        {editorBrush === 'hazard' && <Flame size={16} />}
                        {editorBrush === 'bonus' && <Gem size={16} />}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* SVG Laser Beam Overlay aligned directly over the inner grid */}
          <svg
            className="beam-overlay"
            viewBox={`0 0 ${viewSize} ${viewSize}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {sim.segments.map((seg, idx) => {
              const x1 = seg.from.c * 100 + 50;
              const y1 = seg.from.r * 100 + 50;
              let x2 = seg.to.c * 100 + 50;
              let y2 = seg.to.r * 100 + 50;

              if (seg.terminatedAtEdge) {
                const d = DIR_DELTA[seg.dir];
                x2 += d.c * 48;
                y2 += d.r * 48;
              }

              return (
                <g key={idx}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={beamGlowColor}
                    strokeWidth="11"
                    strokeLinecap="round"
                  />
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={beamColor}
                    strokeWidth="4.2"
                    strokeLinecap="round"
                  />
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke="#ffffff"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeDasharray="8 16"
                    opacity="0.75"
                    className="beam-pulse"
                  />
                </g>
              );
            })}
          </svg>

          {locked && onUnlockStart && (
            <div className="board-lock-overlay">
              <div className="board-lock-card">
                <strong>Daily Puzzle Ready</strong>
                <span>Press Start to unlock the board and begin your timer.</span>
                <button type="button" className="primary-btn" onClick={onUnlockStart}>
                  <Play size={16} /> Start
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
