import fs from 'node:fs';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ANONYMOUS_PLAYER_ID,
  ValidationError,
  emptyPlayerStats,
  getAdminAnalytics,
  getCommunityComparison,
  getCustomLevel,
  getDailySession,
  getPlayerStats,
  openDatabase,
  recordApiRequestLog,
  recordCustomLevelSolve,
  requestDailyHint,
  saveCustomLevel,
  saveDailyProgress,
  startDailySession,
  submitDailyWin,
} from './db.mjs';
import { getCanonicalDateKey, validateDailyDateKey } from '../src/game/dailyCore.ts';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req) {
  if ('body' in req && req.body !== undefined) {
    let parsedBody;
    try {
      parsedBody = req.body;
    } catch {
      throw new HttpError(400, 'Invalid JSON body');
    }
    if (typeof parsedBody === 'string') {
      if (!parsedBody) return {};
      try {
        return JSON.parse(parsedBody);
      } catch {
        throw new HttpError(400, 'Invalid JSON body');
      }
    }
    if (Buffer.isBuffer(parsedBody)) {
      const raw = parsedBody.toString('utf8');
      if (!raw) return {};
      try {
        return JSON.parse(raw);
      } catch {
        throw new HttpError(400, 'Invalid JSON body');
      }
    }
    if (typeof parsedBody === 'object' && parsedBody !== null) {
      return parsedBody;
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 256 * 1024) {
      throw new HttpError(413, 'Payload too large');
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function resolvePlayerId(req, url) {
  const headerId = req.headers['x-player-id'];
  const queryId = url.searchParams.get('playerId');
  const raw = (typeof headerId === 'string' ? headerId : queryId || '').trim();
  return raw.slice(0, 64) || ANONYMOUS_PLAYER_ID;
}

function resolveRequestCountry(req) {
  const raw = req.headers['x-vercel-ip-country'] || req.headers['cf-ipcountry'] || '';
  const code = (Array.isArray(raw) ? raw[0] : String(raw)).trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1') {
    return code;
  }
  return 'LOCAL';
}

function classifyApiRoute(method, pathname) {
  if (pathname === '/api/health' || pathname.startsWith('/api/admin')) {
    return null;
  }
  const dailyMatch = pathname.match(/^\/api\/daily\/[^/]+(?:\/([^/]+))?$/);
  if (dailyMatch) {
    return `daily:${dailyMatch[1] || 'bootstrap'}`;
  }
  if (pathname === '/api/levels' && method === 'POST') return 'levels:create';
  if (/^\/api\/levels\/[^/]+\/solve$/.test(pathname)) return 'levels:solve';
  if (/^\/api\/levels\/[^/]+$/.test(pathname)) return 'levels:load';
  if (pathname.startsWith('/api/')) return 'api:other';
  return null;
}

/**
 * Best-effort client IP for rate limiting. Vercel sets `x-real-ip` / `x-forwarded-for` itself;
 * when running `server/index.mjs` directly, put it behind a proxy that does the same, since
 * these headers are client-controlled otherwise.
 */
function resolveClientIp(req) {
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * Fixed-window rate limiter kept in memory. On serverless platforms each warm instance keeps
 * its own counts, so this is a speed bump against scripted spam rather than a hard global cap.
 */
function createFixedWindowLimiter({ max, windowMs }) {
  const windows = new Map();
  return {
    hit(key, nowMs) {
      if (windows.size > 5000) {
        for (const [k, w] of windows) {
          if (nowMs - w.startMs >= windowMs) windows.delete(k);
        }
      }
      let entry = windows.get(key);
      if (!entry || nowMs - entry.startMs >= windowMs) {
        entry = { startMs: nowMs, count: 0 };
        windows.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > max) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((entry.startMs + windowMs - nowMs) / 1000)),
        };
      }
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

function verifyBearerToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string') return false;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const providedDigest = crypto.createHash('sha256').update(match[1].trim()).digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedToken).digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Pure request listener wired to the given SQLite database instance.
 * Exported separately so tests can exercise the full HTTP routing layer without opening TCP sockets.
 */
export function createRequestListener({
  db,
  distDir = path.resolve(process.cwd(), 'dist'),
  now = () => Date.now(),
  adminToken = process.env.ADMIN_TOKEN,
  levelCreateLimit = { max: 20, windowMs: 10 * 60_000 },
}) {
  const distRoot = distDir === null ? null : path.resolve(distDir);
  const levelCreateLimiter = createFixedWindowLimiter(levelCreateLimit);

  return async (req, res) => {
    let pathname = '/';
    let method = 'GET';
    let nowMs = now();
    let playerId = ANONYMOUS_PLAYER_ID;
    let responseStatus = 200;

    const replyJson = (status, data, extraHeaders) => {
      responseStatus = status;
      if (extraHeaders) {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ...extraHeaders,
        });
        res.end(JSON.stringify(data));
        return;
      }
      return sendJson(res, status, data);
    };

    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const rewrittenApiPath = url.searchParams.get('__path');
      pathname =
        rewrittenApiPath !== null
          ? `/api/${rewrittenApiPath.replace(/^\/+/, '')}`
          : url.pathname;
      method = req.method || 'GET';
      nowMs = now();
      playerId = resolvePlayerId(req, url);

      if (pathname === '/api/health' && method === 'GET') {
        return replyJson(200, {
          ok: true,
          canonicalDateKey: getCanonicalDateKey(new Date(nowMs)),
          serverNow: nowMs,
        });
      }

      // Authenticated admin analytics endpoint (requires ADMIN_TOKEN env var + Bearer header)
      if (pathname === '/api/admin/analytics') {
        if (method !== 'GET') {
          return replyJson(405, { error: 'Method not allowed' });
        }
        const configuredToken = (adminToken ?? '').trim();
        if (!configuredToken) {
          return replyJson(503, {
            error: 'Admin analytics disabled: set ADMIN_TOKEN in environment variables.',
          });
        }
        if (!verifyBearerToken(req.headers.authorization, configuredToken)) {
          return replyJson(
            401,
            { error: 'Unauthorized: valid admin token required.' },
            { 'WWW-Authenticate': 'Bearer' }
          );
        }

        const rawDays = url.searchParams.get('days');
        let days = 7;
        if (rawDays === 'all' || rawDays === '0') {
          days = 0;
        } else if (rawDays !== null) {
          const parsed = Number(rawDays);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
            return replyJson(400, { error: 'Invalid days parameter (expected 1–90 or all).' });
          }
          days = parsed;
        }

        const analytics = await getAdminAnalytics(db, { days, nowMs });
        return replyJson(200, analytics);
      }

      // Daily routes: /api/daily/:dateKey[/start|/progress|/hint|/submit|/community]
      const dailyMatch = pathname.match(
        /^\/api\/daily\/([^/]+)(?:\/(start|progress|hint|submit|community))?$/
      );
      if (dailyMatch) {
        const dateKey = dailyMatch[1];
        const action = dailyMatch[2] || null;
        const access =
          action === 'start' || action === 'progress' || action === 'hint' || action === 'submit'
            ? 'mutate'
            : 'read';
        const dateCheck = validateDailyDateKey(dateKey, nowMs, access);
        if (!dateCheck.ok) {
          return replyJson(400, { error: dateCheck.error });
        }

        // Requests without a player ID all resolve to 'anonymous'. Letting them play would make
        // every such client share one Daily session, so they may only read community data.
        const isAnonymous = playerId === ANONYMOUS_PLAYER_ID;
        if (access === 'mutate' && isAnonymous) {
          return replyJson(400, {
            error: 'A player ID (X-Player-Id header) is required to play the Daily.',
          });
        }
        const viewerId = isAnonymous ? null : playerId;

        if (!action && method === 'GET') {
          const [session, stats, community] = await Promise.all([
            viewerId ? getDailySession(db, viewerId, dateKey, nowMs) : null,
            viewerId ? getPlayerStats(db, viewerId, dateKey, nowMs) : emptyPlayerStats(),
            getCommunityComparison(db, dateKey, viewerId, nowMs),
          ]);
          return replyJson(200, {
            session,
            stats,
            community,
            canonicalDateKey: dateCheck.todayKey,
            serverNow: nowMs,
          });
        }

        if (action === 'community' && method === 'GET') {
          const community = await getCommunityComparison(db, dateKey, viewerId, nowMs);
          return replyJson(200, community);
        }

        if (action === 'start' && method === 'POST') {
          await readJsonBody(req);
          const session = await startDailySession(db, playerId, dateKey, nowMs);
          return replyJson(200, {
            session,
            canonicalDateKey: dateCheck.todayKey,
            serverNow: nowMs,
          });
        }

        if (action === 'progress' && method === 'PUT') {
          const body = await readJsonBody(req);
          const session = await saveDailyProgress(db, playerId, dateKey, body, nowMs);
          return replyJson(200, { session });
        }

        if (action === 'hint' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await requestDailyHint(db, playerId, dateKey, body, nowMs);
          return replyJson(200, result);
        }

        if (action === 'submit' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await submitDailyWin(db, playerId, dateKey, body, nowMs);
          return replyJson(200, result);
        }

        return replyJson(405, { error: 'Method not allowed' });
      }

      // Custom level short-link routes: POST /api/levels, GET /api/levels/:shortId, POST /api/levels/:shortId/solve
      if (pathname === '/api/levels' && method === 'POST') {
        const limit = levelCreateLimiter.hit(resolveClientIp(req), nowMs);
        if (!limit.allowed) {
          return replyJson(
            429,
            { error: 'Too many custom levels created. Please wait a few minutes and try again.' },
            { 'Retry-After': String(limit.retryAfterSec) }
          );
        }
        const body = await readJsonBody(req);
        // saveCustomLevel normalizes the payload and throws ValidationError (-> 400) if it is unplayable.
        const saved = await saveCustomLevel(db, body);
        return replyJson(201, saved);
      }

      const levelSolveMatch = pathname.match(/^\/api\/levels\/([A-Za-z0-9_-]{4,16})\/solve$/);
      if (levelSolveMatch && method === 'POST') {
        const updated = await recordCustomLevelSolve(db, levelSolveMatch[1]);
        if (!updated) return replyJson(404, { error: 'Custom puzzle not found' });
        return replyJson(200, { ok: true });
      }

      const levelMatch = pathname.match(/^\/api\/levels\/([A-Za-z0-9_-]{4,16})$/);
      if (levelMatch && method === 'GET') {
        const level = await getCustomLevel(db, levelMatch[1]);
        if (!level) return replyJson(404, { error: 'Custom puzzle not found' });
        return replyJson(200, level);
      }

      // Unknown API paths get a JSON 404 rather than falling through to the SPA's index.html.
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return replyJson(404, { error: 'Not found' });
      }

      // Serve production static files from `dist/` when built (single-port production deployment)
      if (distRoot !== null && method === 'GET' && fs.existsSync(distRoot)) {
        const safePath = pathname === '/' ? '/index.html' : pathname;
        const resolved = path.resolve(distRoot, `.${safePath}`);
        // Compare against the root plus a separator, so a sibling such as `dist-old/` can't match.
        const insideDist = resolved.startsWith(distRoot + path.sep);
        const fileToServe =
          insideDist && fs.existsSync(resolved) && fs.statSync(resolved).isFile()
            ? resolved
            : path.join(distRoot, 'index.html');

        if (fs.existsSync(fileToServe)) {
          const ext = path.extname(fileToServe);
          // Vite fingerprints everything under assets/, so it can be cached forever;
          // index.html must be revalidated so new deploys are picked up.
          const isHashedAsset = fileToServe.startsWith(path.join(distRoot, 'assets') + path.sep);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
          });
          const stream = fs.createReadStream(fileToServe);
          stream.on('error', () => res.destroy());
          stream.pipe(res);
          return;
        }
      }

      return replyJson(404, { error: 'Not found' });
    } catch (err) {
      const status =
        err instanceof HttpError ? err.status : err instanceof ValidationError ? 400 : 500;
      return replyJson(status, { error: err instanceof Error ? err.message : 'Server error' });
    } finally {
      const routeGroup = classifyApiRoute(method, pathname);
      if (routeGroup) {
        try {
          await recordApiRequestLog(
            db,
            {
              country: resolveRequestCountry(req),
              method,
              routeGroup,
              path: pathname,
              statusCode: responseStatus,
              playerId,
            },
            nowMs
          );
        } catch {
          // Never fail an API response if analytics logging encounters a transient error
        }
      }
    }
  };
}

/** Creates a Node `http.Server` wrapping `createRequestListener`. */
export function createAppServer(options) {
  return http.createServer(createRequestListener(options));
}

// Start the server directly when executed as the main entry point (`node server/index.mjs`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.PORT || 3001);
  const db = await openDatabase();
  const server = createAppServer({ db });
  server.listen(port, () => {
    console.log(`Signal Matrix API server listening on http://localhost:${port}`);
  });
}
