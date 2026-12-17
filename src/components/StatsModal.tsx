import React, { useEffect, useState } from 'react';
import { Award, Check, Copy, Flame, RefreshCw, Trash2, Trophy, X } from 'lucide-react';
import type { CommunityComparison, DailyStats } from '../game/types';
import { DailyComparisonChart } from './DailyComparisonChart';

interface StatsModalProps {
  open: boolean;
  onClose: () => void;
  stats: DailyStats;
  community: CommunityComparison | null;
  dailySolved: boolean;
  canShare: boolean;
  copied: boolean;
  playerId: string;
  onUpdatePlayerId: (nextId: string) => void;
  onShare: () => void;
  onClearProgress: () => void;
}

export const StatsModal: React.FC<StatsModalProps> = ({
  open,
  onClose,
  stats,
  community,
  dailySolved,
  canShare,
  copied,
  playerId,
  onUpdatePlayerId,
  onShare,
  onClearProgress,
}) => {
  const [syncInput, setSyncInput] = useState(playerId);

  useEffect(() => {
    setSyncInput(playerId);
  }, [playerId, open]);

  if (!open) return null;

  const winRate = stats.played > 0 ? Math.round((stats.won / stats.played) * 100) : 0;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide modal-scroll" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Daily Stats</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="stats-grid">
          <div className="stat-box">
            <Trophy size={18} className="stat-icon-cyan" />
            <span className="stat-num">{stats.won}</span>
            <span className="stat-label">Solved ({winRate}%)</span>
          </div>
          <div className="stat-box">
            <Flame size={18} className="stat-icon-amber" />
            <span className="stat-num">{stats.currentStreak}</span>
            <span className="stat-label">Streak</span>
          </div>
          <div className="stat-box">
            <Award size={18} className="stat-icon-purple" />
            <span className="stat-num">{stats.optimalCount}</span>
            <span className="stat-label">Perfect Runs</span>
          </div>
          <div className="stat-box">
            <span className="stat-num">{stats.maxStreak}</span>
            <span className="stat-label">Best Streak</span>
          </div>
        </div>

        {dailySolved && community ? (
          <DailyComparisonChart community={community} compact />
        ) : (
          <p className="controls-tip" style={{ margin: 0, textAlign: 'center' }}>
            Solve today&apos;s Daily puzzle to see how your time compares to everyone else!
          </p>
        )}

        {canShare && (
          <button type="button" className="primary-btn full-width share-btn" onClick={onShare}>
            {copied ? <Check size={16} /> : <Copy size={16} />}
            {copied ? 'Copied Score to Clipboard!' : 'Share Today’s Result'}
          </button>
        )}

        <form
          className="sync-row"
          onSubmit={(e) => {
            e.preventDefault();
            onUpdatePlayerId(syncInput);
          }}
        >
          <label htmlFor="sync-player-id">Sync ID (use across browsers)</label>
          <div className="import-box">
            <input
              id="sync-player-id"
              className="editor-input"
              value={syncInput}
              onChange={(e) => setSyncInput(e.target.value)}
              maxLength={32}
            />
            <button type="submit" className="secondary-btn">
              <RefreshCw size={14} /> Sync
            </button>
          </div>
        </form>

        <button type="button" className="secondary-btn full-width" onClick={onClearProgress}>
          <Trash2 size={15} /> Clear Saved Progress
        </button>
      </div>
    </div>
  );
};
