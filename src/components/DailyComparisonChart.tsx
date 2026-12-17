import React from 'react';
import { BarChart2, Clock, Users, Zap } from 'lucide-react';
import { formatDuration } from '../game/daily';
import type { CommunityComparison } from '../game/types';

interface DailyComparisonChartProps {
  community: CommunityComparison | null;
  compact?: boolean;
}

/**
 * Krillion-inspired Daily Performance Comparison graph.
 * Shows how the player's solve time, score/bolt tier, and pieces-used compare
 * to everyone else who played today's identical Daily Matrix puzzle.
 */
export const DailyComparisonChart: React.FC<DailyComparisonChartProps> = ({
  community,
  compact = false,
}) => {
  if (!community) return null;

  const maxTimePct = Math.max(20, ...community.timeBuckets.map((b) => b.pct));
  // Older servers don't send realPlayers; fall back to the overall count.
  const realPlayers = community.realPlayers ?? community.totalPlayers;

  return (
    <section className={`comparison-card ${compact ? 'comparison-compact' : ''}`}>
      <div className="comparison-header">
        <div className="comparison-title">
          <BarChart2 size={16} />
          <span>How You Compare Today</span>
        </div>
        <span className="comparison-count">
          <Users size={13} /> {realPlayers} {realPlayers === 1 ? 'solver' : 'solvers'}
        </span>
      </div>

      {community.includesSampleData && (
        <p className="comparison-sample-note">
          Few players have solved today&apos;s puzzle yet, so these charts include a sample
          baseline. It drops out once more real solvers join.
        </p>
      )}

      {community.userPercentile !== null && community.userResult && (
        <div className="percentile-callout">
          <Zap size={16} />
          <span>
            <strong>{community.userResult.score}/100</strong> ({'⚡'.repeat(community.userResult.bolts)})
            {' • '}Faster than <strong>{community.userPercentile}%</strong> today
          </span>
        </div>
      )}

      <div className="comparison-metrics">
        <div className="metric-chip">
          <span>
            Avg Score: <strong>{community.avgScore}/100</strong>
          </span>
        </div>
        <div className="metric-chip">
          <Clock size={13} />
          <span>
            Avg Time: <strong>{formatDuration(community.avgTimeSec)}</strong>
          </span>
        </div>
        <div className="metric-chip">
          <span>
            Avg Pieces: <strong>{community.avgNodes}</strong>
          </span>
        </div>
        <div className="metric-chip">
          <span>
            On Par: <strong>{community.parRatePct}%</strong>
          </span>
        </div>
      </div>

      {/* Star/Bolt Tiers Breakdown */}
      {community.tierBuckets && community.tierBuckets.length > 0 && (
        <div className="chart-section">
          <span className="chart-subtitle">Star / Bolt Tiers</span>
          <div className="piece-bars">
            {community.tierBuckets.map((bucket) => (
              <div
                key={bucket.id}
                className={`piece-row ${bucket.isUserBucket ? 'is-user' : ''}`}
              >
                <span className="piece-row-label">
                  {bucket.label}
                  {bucket.isUserBucket ? ' • You' : ''}
                </span>
                <div className="piece-track">
                  <div
                    className="piece-fill"
                    style={{ width: `${Math.max(4, bucket.pct)}%` }}
                  />
                </div>
                <span className="piece-row-pct">{bucket.pct}%</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Solve Time Histogram */}
      <div className="chart-section">
        <span className="chart-subtitle">Solve Time Distribution</span>
        <div className="histogram-grid">
          {community.timeBuckets.map((bucket) => {
            const barHeightPct = Math.max(6, Math.round((bucket.pct / maxTimePct) * 100));
            return (
              <div
                key={bucket.id}
                className={`hist-col ${bucket.isUserBucket ? 'is-user' : ''}`}
              >
                <span className="hist-pct">
                  {bucket.isUserBucket ? 'YOU' : `${bucket.pct}%`}
                </span>
                <div className="hist-track">
                  <div
                    className="hist-bar"
                    style={{ height: `${barHeightPct}%` }}
                    title={`${bucket.label}: ${bucket.count} players (${bucket.pct}%)`}
                  />
                </div>
                <span className="hist-label">{bucket.label}</span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Pieces Used Breakdown */}
      <div className="chart-section">
        <span className="chart-subtitle">Pieces Used vs Par</span>
        <div className="piece-bars">
          {community.pieceBuckets.map((bucket) => (
            <div
              key={bucket.id}
              className={`piece-row ${bucket.isUserBucket ? 'is-user' : ''}`}
            >
              <span className="piece-row-label">
                {bucket.label}
                {bucket.isUserBucket ? ' • You' : ''}
              </span>
              <div className="piece-track">
                <div
                  className="piece-fill"
                  style={{ width: `${Math.max(4, bucket.pct)}%` }}
                />
              </div>
              <span className="piece-row-pct">{bucket.pct}%</span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};
