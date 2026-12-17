import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  Globe2,
  Lock,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { fetchAdminAnalytics } from '../game/api';
import type { AdminAnalyticsResponse } from '../game/api';

const ADMIN_SESSION_KEY = 'signal-matrix-admin-token';

interface AdminDashboardProps {
  onBackToGame: () => void;
}

function formatCountryName(
  code: string,
  displayNames: Intl.DisplayNames | null
): { label: string; badge: string } {
  if (!code || code === 'LOCAL') {
    return { label: 'Local / Development', badge: 'LOC' };
  }
  if (code === 'UNKNOWN') {
    return { label: 'Unknown Region', badge: 'UNK' };
  }
  try {
    const resolved = displayNames?.of(code);
    return { label: resolved || code, badge: code };
  } catch {
    return { label: code, badge: code };
  }
}

function formatIsoShort(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

/**
 * Authenticated `/admin` dashboard showing nation-level API access metrics,
 * endpoint usage, daily volume, and non-PII recent traffic logs.
 */
export const AdminDashboard: React.FC<AdminDashboardProps> = ({ onBackToGame }) => {
  const [tokenInput, setTokenInput] = useState('');
  const [activeToken, setActiveToken] = useState<string>(() => {
    try {
      return sessionStorage.getItem(ADMIN_SESSION_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [rangeDays, setRangeDays] = useState<number | 'all'>(7);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<AdminAnalyticsResponse | null>(null);

  const regionNames = useMemo(() => {
    try {
      return typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(['en'], { type: 'region' })
        : null;
    } catch {
      return null;
    }
  }, []);

  const loadAnalytics = useCallback(
    async (token: string, days: number | 'all') => {
      if (!token.trim()) return;
      setLoading(true);
      setErrorMsg(null);
      const res = await fetchAdminAnalytics(token, days);
      setLoading(false);

      if (res.status === 'ok') {
        setData(res.data);
        setActiveToken(token.trim());
        try {
          sessionStorage.setItem(ADMIN_SESSION_KEY, token.trim());
        } catch {
          // ignore storage restrictions
        }
        return;
      }

      if (res.status === 'unauthorized') {
        setActiveToken('');
        setData(null);
        try {
          sessionStorage.removeItem(ADMIN_SESSION_KEY);
        } catch {
          // ignore
        }
      }
      setErrorMsg(res.error);
    },
    []
  );

  useEffect(() => {
    if (activeToken) {
      void loadAnalytics(activeToken, rangeDays);
    }
  }, [activeToken, rangeDays, loadAnalytics]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim() || loading) return;
    await loadAnalytics(tokenInput, rangeDays);
  };

  const handleSignOut = () => {
    setActiveToken('');
    setTokenInput('');
    setData(null);
    setErrorMsg(null);
    try {
      sessionStorage.removeItem(ADMIN_SESSION_KEY);
    } catch {
      // ignore
    }
  };

  return (
    <div className="app-shell admin-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <ShieldCheck size={18} strokeWidth={2.3} />
          </div>
          <div>
            <h1>ADMIN ANALYTICS</h1>
            <span className="brand-sub">API Access &amp; Nations</span>
          </div>
        </div>

        <div className="topbar-actions">
          <button type="button" className="util-btn" onClick={onBackToGame}>
            <ArrowLeft size={15} /> Back to Game
          </button>
          {data && (
            <>
              <button
                type="button"
                className="icon-btn"
                onClick={() => void loadAnalytics(activeToken, rangeDays)}
                disabled={loading}
                aria-label="Refresh analytics"
                title="Refresh"
              >
                <RefreshCw size={16} className={loading ? 'spin-icon' : ''} />
              </button>
              <button
                type="button"
                className="icon-btn"
                onClick={handleSignOut}
                aria-label="Lock admin dashboard"
                title="Lock / Sign Out"
              >
                <LogOut size={16} />
              </button>
            </>
          )}
        </div>
      </header>

      {!data ? (
        <form className="editor-card admin-auth-card" onSubmit={handleUnlock}>
          <div className="admin-auth-header">
            <Lock size={18} />
            <h2>Protected Traffic Dashboard</h2>
          </div>
          <p className="admin-auth-note">
            Enter your server <code>ADMIN_TOKEN</code> to view country-level API requests and route
            metrics. Tokens are stored only in this browser tab’s session storage.
          </p>
          {errorMsg && <div className="alert-banner alert-danger">{errorMsg}</div>}
          <div className="editor-field">
            <label htmlFor="admin-token-input">Admin Token</label>
            <div className="import-box">
              <input
                id="admin-token-input"
                type="password"
                className="editor-input"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste ADMIN_TOKEN..."
                autoComplete="current-password"
              />
              <button type="submit" className="primary-btn" disabled={loading || !tokenInput.trim()}>
                {loading ? 'Checking…' : 'Unlock'}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <main className="admin-content">
          <div className="practice-bar" style={{ justifyContent: 'space-between', width: '100%' }}>
            <div className="practice-bar">
              {(
                [
                  [1, 'Today'],
                  [7, '7 Days'],
                  [30, '30 Days'],
                  ['all', 'All Time'],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={String(val)}
                  type="button"
                  className={`diff-chip ${rangeDays === val ? 'active' : ''}`}
                  onClick={() => setRangeDays(val)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="admin-since-tag">
              {data.summary.sinceDateKey ? `Since ${data.summary.sinceDateKey} UTC` : 'All recorded UTC dates'}
            </span>
          </div>

          <section className="stats-grid admin-kpi-grid">
            <div className="stat-box">
              <Activity size={18} className="stat-icon-cyan" />
              <span className="stat-num">{data.summary.totalRequests}</span>
              <span className="stat-label">API Requests</span>
            </div>
            <div className="stat-box">
              <Globe2 size={18} className="stat-icon-purple" />
              <span className="stat-num">{data.summary.uniqueCountries}</span>
              <span className="stat-label">Nations</span>
            </div>
            <div className="stat-box">
              <Users size={18} className="stat-icon-amber" />
              <span className="stat-num">{data.summary.uniquePlayers}</span>
              <span className="stat-label">Unique Players</span>
            </div>
            <div className="stat-box">
              <ShieldCheck size={18} className="stat-icon-cyan" />
              <span className="stat-num">{data.summary.dailySubmits}</span>
              <span className="stat-label">
                Daily Solves ({data.summary.customLevelsCreated} Custom)
              </span>
            </div>
          </section>

          <section className="editor-card">
            <div className="admin-section-title">
              <Globe2 size={16} />
              <h3>Requests by Nation</h3>
            </div>
            {data.countries.length === 0 ? (
              <p className="controls-tip" style={{ margin: 0 }}>
                No API traffic recorded in this time window yet.
              </p>
            ) : (
              <div className="admin-country-list">
                {data.countries.map((row) => {
                  const info = formatCountryName(row.country, regionNames);
                  return (
                    <div key={row.country} className="admin-country-row">
                      <div className="admin-country-meta">
                        <span className="admin-country-code">{info.badge}</span>
                        <span className="admin-country-name">{info.label}</span>
                      </div>
                      <div className="piece-track">
                        <div className="piece-fill" style={{ width: `${Math.max(4, row.pct)}%` }} />
                      </div>
                      <div className="admin-country-stats mono">
                        <strong>{row.requests}</strong> ({row.pct}%) · {row.uniquePlayers}p
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="admin-two-col">
            <div className="editor-card">
              <div className="admin-section-title">
                <Activity size={16} />
                <h3>By Endpoint</h3>
              </div>
              {data.routes.length === 0 ? (
                <p className="controls-tip" style={{ margin: 0 }}>
                  No route activity yet.
                </p>
              ) : (
                <div className="admin-kv-list">
                  {data.routes.map((r) => (
                    <div key={r.routeGroup} className="admin-kv-row">
                      <span className="mono">{r.routeGroup}</span>
                      <span className="mono">
                        <strong>{r.requests}</strong>
                        {r.errorCount > 0 ? ` (${r.errorCount} err)` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="editor-card">
              <div className="admin-section-title">
                <Activity size={16} />
                <h3>Daily Volume (UTC)</h3>
              </div>
              {data.dailyVolume.length === 0 ? (
                <p className="controls-tip" style={{ margin: 0 }}>
                  No daily totals yet.
                </p>
              ) : (
                <div className="admin-kv-list">
                  {data.dailyVolume.map((d) => (
                    <div key={d.dateKey} className="admin-kv-row">
                      <span className="mono">{d.dateKey}</span>
                      <span className="mono">
                        <strong>{d.requests}</strong> req · {d.uniquePlayers} players
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="editor-card">
            <div className="admin-section-title">
              <Activity size={16} />
              <h3>Recent API Requests (Non-PII)</h3>
            </div>
            {data.recentRequests.length === 0 ? (
              <p className="controls-tip" style={{ margin: 0 }}>
                No recent API events recorded yet.
              </p>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Nation</th>
                      <th>Endpoint</th>
                      <th>Status</th>
                      <th>Player Hash</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recentRequests.map((ev) => (
                      <tr key={ev.id}>
                        <td className="mono">{formatIsoShort(ev.createdAt)}</td>
                        <td>
                          <span className="admin-country-code">{ev.country}</span>
                        </td>
                        <td className="mono">
                          {ev.method} {ev.path}
                        </td>
                        <td className="mono">
                          <span
                            className={`admin-status-pill ${
                              ev.statusCode >= 400 ? 'is-err' : 'is-ok'
                            }`}
                          >
                            {ev.statusCode}
                          </span>
                        </td>
                        <td className="mono">{ev.playerHash}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </main>
      )}
    </div>
  );
};
