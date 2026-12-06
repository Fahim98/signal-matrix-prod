import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './db.mjs';
import { createRequestListener } from './index.mjs';
import { createVercelHandler } from './vercel.mjs';
import { getDailyPuzzleForDateKey } from '../src/game/dailyCore.ts';

describe('backend SQLite API & canonical Daily mode', () => {
  const cleanups = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      fn();
    }
  });

  async function setupApp({
    initialNowMs = Date.parse('2026-12-01T12:00:00Z'),
    libsqlClient = null,
    adminToken = '',
  } = {}) {
    let nowMs = initialNowMs;
    const db = libsqlClient
      ? await openDatabase({ libsqlClient })
      : await openDatabase(':memory:');
    const listener = createRequestListener({
      db,
      distDir: '__nonexistent__',
      now: () => nowMs,
      adminToken,
    });
    cleanups.push(() => db.close());

    async function call(method, urlPath, { body, playerId, headers: extraHeaders } = {}) {
      const payload = body !== undefined ? JSON.stringify(body) : '';
      const req = Readable.from(payload ? [Buffer.from(payload)] : []);
      req.method = method;
      req.url = urlPath;
      req.headers = {
        host: 'localhost',
        ...(playerId ? { 'x-player-id': playerId } : {}),
        ...(extraHeaders || {}),
      };

      return await new Promise((resolve) => {
        const chunks = [];
        let status = 200;
        const headers = {};
        const res = {
          writeHead(code, hdrs) {
            status = code;
            Object.assign(headers, hdrs || {});
          },
          end(chunk) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status,
              headers,
              json: text ? JSON.parse(text) : null,
            });
          },
        };
        void listener(req, res);
      });
    }

    return {
      call,
      db,
      getNowMs: () => nowMs,
      setNowMs: (ms) => {
        nowMs = ms;
      },
      advanceMs: (deltaMs) => {
        nowMs += deltaMs;
      },
    };
  }

  it('tracks daily start, progress, authoritative hint, validated submission, and community distribution', async () => {
    const { call, advanceMs } = await setupApp({ initialNowMs: Date.parse('2026-12-01T10:00:00Z') });
    const dateKey = '2026-12-01';
    const dailyPuzzle = getDailyPuzzleForDateKey(dateKey);

    const startRes = await call('POST', `/api/daily/${dateKey}/start`, {
      playerId: 'player-a',
      body: {},
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.session.started, true);

    advanceMs(12_000);
    const progRes = await call('PUT', `/api/daily/${dateKey}/progress`, {
      playerId: 'player-a',
      body: { placed: { '1,1': 'slash' } },
    });
    assert.equal(progRes.status, 200);
    assert.deepEqual(progRes.json.session.placed, { '1,1': 'slash' });
    assert.equal(progRes.json.session.elapsedSec, 12);

    advanceMs(6_000); // 18s total from start
    const submitRes = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'player-a',
      body: {
        placed: dailyPuzzle.solutionNodes,
        elapsedSec: 18,
        hintsUsed: 0,
      },
    });
    assert.equal(submitRes.status, 200);
    const submitJson = submitRes.json;

    assert.equal(submitJson.stats.won, 1);
    assert.equal(submitJson.stats.optimalCount, 1);
    assert.equal(submitJson.session.elapsedSec, 18);
    assert.equal(submitJson.community.userResult.score, 100);
    assert.equal(submitJson.community.userResult.bolts, 3);
    assert.ok(submitJson.community.avgScore > 0);
    assert.ok(submitJson.community.totalPlayers >= 65);
    assert.ok(submitJson.community.userPercentile >= 80);

    const userTimeBucket = submitJson.community.timeBuckets.find((b) => b.isUserBucket);
    assert.equal(userTimeBucket?.id, 'u20');

    const userPieceBucket = submitJson.community.pieceBuckets.find((b) => b.isUserBucket);
    assert.equal(userPieceBucket?.id, 'par');

    const userTierBucket = submitJson.community.tierBuckets.find((b) => b.isUserBucket);
    assert.equal(userTierBucket?.id, 'b3');

    // Second player starts, waits 21s to unlock hint, uses 1 hint, then solves over par at 75s
    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'player-b', body: {} });
    advanceMs(21_000);
    const hintRes = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'player-b',
      body: { placed: {} },
    });
    assert.equal(hintRes.status, 200);
    assert.equal(hintRes.json.session.hintsUsed, 1);

    advanceMs(54_000); // 75s total
    const submit2Res = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'player-b',
      body: {
        placed: { ...dailyPuzzle.solutionNodes, '2,1': 'slash' },
      },
    });
    assert.equal(submit2Res.status, 200);
    assert.equal(submit2Res.json.community.userResult.nodesUsed, 5);
    assert.equal(submit2Res.json.community.userResult.elapsedSec, 75);
    assert.equal(submit2Res.json.community.userResult.hintsUsed, 1);
    assert.equal(submit2Res.json.community.userResult.score, 65);
    assert.equal(submit2Res.json.community.userResult.bolts, 2);
    assert.equal(submit2Res.json.community.totalPlayers, submitJson.community.totalPlayers + 1);
  });

  it('prevents fabricated solve times, rejects implausibly fast submissions, and keeps refresh timer consistent', async () => {
    const startMs = Date.parse('2026-12-01T12:00:00Z');
    const { call, db, advanceMs } = await setupApp({ initialNowMs: startMs });
    const dateKey = '2026-12-01';
    const puzzle = getDailyPuzzleForDateKey(dateKey);

    // 1) Implausibly fast solve (500ms after start) is rejected even if client claims 45s
    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'speed-bot', body: {} });
    advanceMs(500);
    const tooFast = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'speed-bot',
      body: {
        placed: puzzle.solutionNodes,
        elapsedSec: 45,
        hintsUsed: 0,
      },
    });
    assert.equal(tooFast.status, 400);
    assert.match(tooFast.json.error, /too quickly/i);

    const realSubsAfterFast = (
      await db.get(
        'SELECT COUNT(*) AS cnt FROM daily_submissions WHERE date_key = ? AND is_seed = 0',
        dateKey
      )
    ).cnt;
    assert.equal(realSubsAfterFast, 0);

    // 2) Refresh/bootstrap keeps authoritative elapsed clock synced to startedAt (even after idle pause)
    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'slow-forger', body: {} });
    advanceMs(25_000);
    const refreshRes = await call('GET', `/api/daily/${dateKey}`, { playerId: 'slow-forger' });
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.json.session.elapsedSec, 25);
    assert.equal(refreshRes.json.session.hintCooldownSec, 0);

    // 3) Client fabricating a 2s solve time after 65s real elapsed time gets server's 65s in community
    advanceMs(40_000); // 65s total for slow-forger
    const forgedTimeRes = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'slow-forger',
      body: {
        placed: puzzle.solutionNodes,
        elapsedSec: 2,
        hintsUsed: 0,
      },
    });
    assert.equal(forgedTimeRes.status, 200);
    assert.equal(forgedTimeRes.json.session.elapsedSec, 65);
    assert.equal(forgedTimeRes.json.stats.history[dateKey].elapsedSec, 65);
    assert.equal(forgedTimeRes.json.community.userResult.elapsedSec, 65);
    const bucket = forgedTimeRes.json.community.timeBuckets.find((b) => b.isUserBucket);
    assert.equal(bucket?.id, '1_2m');
  });

  it('rejects future dates across all endpoints and closes past dates to new submissions', async () => {
    const { call, db } = await setupApp({ initialNowMs: Date.parse('2026-12-01T15:00:00Z') });
    const futurePuzzle = getDailyPuzzleForDateKey('2026-12-02');
    const pastPuzzle = getDailyPuzzleForDateKey('2026-11-30');

    // Future date rejected on bootstrap, community, start, progress, hint, submit
    const futureEndpoints = [
      ['GET', '/api/daily/2026-12-02'],
      ['GET', '/api/daily/2026-12-02/community'],
      ['POST', '/api/daily/2026-12-02/start', {}],
      ['PUT', '/api/daily/2026-12-02/progress', { placed: {} }],
      ['POST', '/api/daily/2026-12-02/hint', { placed: {} }],
      ['POST', '/api/daily/2026-12-02/submit', { placed: futurePuzzle.solutionNodes }],
      ['GET', '/api/daily/2025-12-31'],
      ['POST', '/api/daily/2025-12-31/submit', { placed: {} }],
    ];
    for (const [method, url, body] of futureEndpoints) {
      const res = await call(method, url, { playerId: 'time-traveler', body });
      assert.equal(res.status, 400, `Expected 400 for ${method} ${url}`);
    }

    // Closed past date rejects play mutations (`start`, `progress`, `hint`, `submit`)
    const pastMutations = [
      ['POST', '/api/daily/2026-11-30/start', {}],
      ['PUT', '/api/daily/2026-11-30/progress', { placed: {} }],
      ['POST', '/api/daily/2026-11-30/hint', { placed: {} }],
      ['POST', '/api/daily/2026-11-30/submit', { placed: pastPuzzle.solutionNodes }],
    ];
    for (const [method, url, body] of pastMutations) {
      const res = await call(method, url, { playerId: 'backfiller', body });
      assert.equal(res.status, 400, `Expected 400 for ${method} ${url}`);
    }

    // Read-only past historical stats & community remain viewable (`200`)
    const pastRead = await call('GET', '/api/daily/2026-11-30', { playerId: 'backfiller' });
    assert.equal(pastRead.status, 200);
    assert.equal(pastRead.json.stats.won, 0);

    const pastCommunity = await call('GET', '/api/daily/2026-11-30/community', {
      playerId: 'backfiller',
    });
    assert.equal(pastCommunity.status, 200);

    const futureSeeded = (
      await db.get("SELECT COUNT(*) AS cnt FROM daily_submissions WHERE date_key = '2026-12-02'")
    ).cnt;
    assert.equal(futureSeeded, 0);
  });

  it('requires active Daily session and tracks hint usage authoritatively against forged claims', async () => {
    const { call, db, advanceMs } = await setupApp({ initialNowMs: Date.parse('2026-12-01T12:00:00Z') });
    const dateKey = '2026-12-01';
    const puzzle = getDailyPuzzleForDateKey(dateKey);

    // Missing session: submit, hint, and progress all fail before mutating DB
    const noStartSubmit = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'no-session',
      body: { placed: puzzle.solutionNodes, elapsedSec: 20, hintsUsed: 0 },
    });
    assert.equal(noStartSubmit.status, 400);

    const noStartHint = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'no-session',
      body: { placed: {} },
    });
    assert.equal(noStartHint.status, 400);

    const noStartProg = await call('PUT', `/api/daily/${dateKey}/progress`, {
      playerId: 'no-session',
      body: { placed: {} },
    });
    assert.equal(noStartProg.status, 400);

    const sessionCheck = (
      await db.get('SELECT COUNT(*) AS cnt FROM daily_sessions WHERE player_id = ?', 'no-session')
    ).cnt;
    assert.equal(sessionCheck, 0);

    // Start session, verify hint cooldown (< 20s rejected, >= 20s allowed)
    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'hint-cheater', body: {} });
    advanceMs(5_000);
    const earlyHint = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'hint-cheater',
      body: { placed: {} },
    });
    assert.equal(earlyHint.status, 400);

    advanceMs(17_000); // 22s total -> hint 1 unlocked
    const hint1 = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'hint-cheater',
      body: { placed: {} },
    });
    assert.equal(hint1.status, 200);
    assert.equal(hint1.json.session.hintsUsed, 1);

    // Cooldown restarts for another 20s after using hint 1
    advanceMs(8_000); // 8s after hint 1
    const earlyHint2 = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'hint-cheater',
      body: { placed: hint1.json.hint.nextPlaced },
    });
    assert.equal(earlyHint2.status, 400);

    // Refresh 8s after hint 1 reports 12s remaining cooldown
    const midSession = await call('GET', `/api/daily/${dateKey}`, { playerId: 'hint-cheater' });
    assert.equal(midSession.json.session.hintCooldownSec, 12);
    assert.equal(midSession.json.session.hintsUsed, 1);

    // Attempting to overwrite hintsUsed via PUT /progress cannot lower server count
    await call('PUT', `/api/daily/${dateKey}/progress`, {
      playerId: 'hint-cheater',
      body: { placed: hint1.json.hint.nextPlaced, hintsUsed: 0 },
    });

    // Submitting forged negative/fractional hint count is rejected
    const badHintSubmit = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'hint-cheater',
      body: { placed: puzzle.solutionNodes, hintsUsed: -1 },
    });
    assert.equal(badHintSubmit.status, 400);

    // Claiming hintsUsed: 0 after using 1 hint cannot avoid the -15 penalty or 2-bolt cap
    const zeroClaimSubmit = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'hint-cheater',
      body: { placed: puzzle.solutionNodes, hintsUsed: 0 },
    });
    assert.equal(zeroClaimSubmit.status, 200);
    assert.equal(zeroClaimSubmit.json.session.hintsUsed, 1);
    assert.equal(zeroClaimSubmit.json.stats.optimalCount, 0);
    assert.equal(zeroClaimSubmit.json.stats.history[dateKey].hintsUsed, 1);
    assert.equal(zeroClaimSubmit.json.stats.history[dateKey].score, 85);
    assert.equal(zeroClaimSubmit.json.stats.history[dateKey].bolts, 2);
    assert.equal(zeroClaimSubmit.json.community.userResult.hintsUsed, 1);
    assert.equal(zeroClaimSubmit.json.community.userResult.score, 85);
    assert.equal(zeroClaimSubmit.json.community.userResult.bolts, 2);
  });

  it('rejects forged or invalid Daily submissions without mutating stats or community counts', async () => {
    const { call, db, advanceMs } = await setupApp({ initialNowMs: Date.parse('2026-12-01T12:00:00Z') });
    const dateKey = '2026-12-01';
    const puzzle = getDailyPuzzleForDateKey(dateKey);

    // Invalid calendar date rejected on all daily endpoints
    const badDateSubmit = await call('POST', '/api/daily/2026-02-30/submit', {
      playerId: 'cheater',
      body: { placed: puzzle.solutionNodes, elapsedSec: 10, hintsUsed: 0 },
    });
    assert.equal(badDateSubmit.status, 400);

    const badDateGet = await call('GET', '/api/daily/not-a-date', { playerId: 'cheater' });
    assert.equal(badDateGet.status, 400);

    // Start valid session and advance past min plausible delay so placement checks are isolated
    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'forger', body: {} });
    advanceMs(10_000);

    // Find valid empty coordinates on 2026-12-01 for limit tests
    const empties = [];
    for (let r = 0; r < puzzle.size; r++) {
      for (let c = 0; c < puzzle.size; c++) {
        if (puzzle.grid[r][c].type === 'empty') empties.push(`${r},${c}`);
      }
    }
    const overNodeLimit = {};
    for (let i = 0; i < puzzle.maxNodes + 1; i++) {
      overNodeLimit[empties[i]] = 'slash';
    }
    const overSplitterLimit = {};
    for (let i = 0; i < puzzle.maxSplitters + 1; i++) {
      overSplitterLimit[empties[i]] = 'splitter';
    }

    const invalidCases = [
      { placed: {}, elapsedSec: 15, hintsUsed: 0 }, // 0 nodes
      { placed: { '1,1': 'slash' }, elapsedSec: 15, hintsUsed: 0 }, // unsolved
      { placed: { '3,4': 'slash' }, elapsedSec: 15, hintsUsed: 0 }, // hits hazard at (4,4)
      { placed: { ...puzzle.solutionNodes, '6,0': 'slash' }, elapsedSec: 15, hintsUsed: 0 }, // out of bounds
      { placed: { ...puzzle.solutionNodes, '3,5': 'slash' }, elapsedSec: 15, hintsUsed: 0 }, // fixed emitter cell
      { placed: { ...puzzle.solutionNodes, '4,1': 'slash' }, elapsedSec: 15, hintsUsed: 0 }, // fixed wall cell
      { placed: overNodeLimit, elapsedSec: 15, hintsUsed: 0 }, // exceeds maxNodes
      { placed: overSplitterLimit, elapsedSec: 15, hintsUsed: 0 }, // exceeds maxSplitters
      { placed: puzzle.solutionNodes, elapsedSec: -5, hintsUsed: 0 }, // invalid elapsed time
      { placed: puzzle.solutionNodes, elapsedSec: 15, hintsUsed: -1 }, // invalid negative hints
    ];

    for (const badBody of invalidCases) {
      const res = await call('POST', `/api/daily/${dateKey}/submit`, {
        playerId: 'forger',
        body: badBody,
      });
      assert.equal(res.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}`);
    }

    const afterRes = await call('GET', `/api/daily/${dateKey}`, { playerId: 'forger' });
    assert.equal(afterRes.status, 200);
    assert.equal(afterRes.json.session.completed, false);
    assert.equal(afterRes.json.stats.won, 0);
    assert.equal(afterRes.json.stats.played, 0);
    assert.equal(afterRes.json.community.userResult, null);

    const realSubCount = (
      await db.get(
        'SELECT COUNT(*) AS cnt FROM daily_submissions WHERE date_key = ? AND is_seed = 0',
        dateKey
      )
    ).cnt;
    assert.equal(realSubCount, 0);
  });

  it('derives trusted node count, par, bonus, time, and hints on server regardless of forged client fields', async () => {
    const { call, advanceMs } = await setupApp({ initialNowMs: Date.parse('2026-12-03T12:00:00Z') });
    const dateKey = '2026-12-03';
    const puzzle = getDailyPuzzleForDateKey(dateKey);
    assert.equal(puzzle.parNodes, 4);

    await call('POST', `/api/daily/${dateKey}/start`, { playerId: 'spoof-tester', body: {} });
    advanceMs(22_000);
    const hintRes = await call('POST', `/api/daily/${dateKey}/hint`, {
      playerId: 'spoof-tester',
      body: { placed: {} },
    });
    assert.equal(hintRes.status, 200);
    advanceMs(20_000); // 42s total

    // Valid 5-piece win that skips bonus crystal (2,5), while spoofing optimal client fields
    const nonBonusFiveNodes = {
      '4,2': 'splitter',
      '0,2': 'splitter',
      '4,4': 'slash',
      '3,4': 'slash',
      '3,5': 'slash',
    };

    const submitRes = await call('POST', `/api/daily/${dateKey}/submit?par=99`, {
      playerId: 'spoof-tester',
      body: {
        placed: nonBonusFiveNodes,
        nodesUsed: 1,
        parNodes: 99,
        elapsedSec: 3,
        bonusComplete: true,
        hintsUsed: 0,
      },
    });
    assert.equal(submitRes.status, 200);

    const { session, stats, community } = submitRes.json;
    assert.equal(session.nodesUsed, 5);
    assert.equal(session.bonusComplete, false);
    assert.equal(session.elapsedSec, 42);
    assert.equal(session.hintsUsed, 1);

    assert.equal(stats.optimalCount, 0);
    assert.equal(stats.history[dateKey].nodesUsed, 5);
    assert.equal(stats.history[dateKey].parNodes, 4);
    assert.equal(stats.history[dateKey].bonusComplete, false);
    assert.equal(stats.history[dateKey].elapsedSec, 42);
    assert.equal(stats.history[dateKey].hintsUsed, 1);
    assert.equal(stats.history[dateKey].score, 45);
    assert.equal(stats.history[dateKey].bolts, 1);

    assert.equal(community.userResult.nodesUsed, 5);
    assert.equal(community.userResult.parNodes, 4);
    assert.equal(community.userResult.bonusComplete, false);
    assert.equal(community.userResult.elapsedSec, 42);
    assert.equal(community.userResult.score, 45);
    assert.equal(community.userResult.bolts, 1);
  });

  it('produces identical Daily boards and sequential puzzle numbers across distinct client timezones and DST shifts', () => {
    const coreUrl = pathToFileURL(path.resolve(process.cwd(), 'src/game/dailyCore.ts')).href;
    const probeScript = `
      import {
        getCanonicalDateKey,
        getDailyPuzzle,
        getPuzzleNumber,
      } from ${JSON.stringify(coreUrl)};

      const instant = new Date('2026-03-08T07:30:00Z');
      const puzzle = getDailyPuzzle(instant);
      const dstChecks = [
        '2026-03-07',
        '2026-03-08',
        '2026-03-09',
        '2026-10-31',
        '2026-11-01',
        '2026-11-02',
      ].map((k) => [k, getPuzzleNumber(k)]);

      console.log(JSON.stringify({
        dateKey: getCanonicalDateKey(instant),
        puzzleId: puzzle.id,
        puzzleNumber: puzzle.puzzleNumber,
        label: puzzle.label,
        parNodes: puzzle.parNodes,
        grid: puzzle.grid,
        dstChecks,
      }));
    `;

    const zones = [
      'UTC',
      'America/Los_Angeles',
      'America/New_York',
      'Europe/London',
      'Asia/Tokyo',
      'Pacific/Auckland',
    ];

    const outputs = zones.map((tz) => {
      const stdout = execFileSync(
        process.execPath,
        ['--no-warnings', '--input-type=module', '-e', probeScript],
        {
          env: { ...process.env, TZ: tz },
          encoding: 'utf8',
        }
      );
      return JSON.parse(stdout);
    });

    const baseline = outputs[0];
    assert.equal(baseline.dateKey, '2026-03-08');
    assert.deepEqual(baseline.dstChecks, [
      ['2026-03-07', 66],
      ['2026-03-08', 67],
      ['2026-03-09', 68],
      ['2026-10-31', 304],
      ['2026-11-01', 305],
      ['2026-11-02', 306],
    ]);

    for (let i = 1; i < outputs.length; i++) {
      assert.deepEqual(outputs[i], baseline, `Timezone ${zones[i]} diverged from UTC`);
    }
  });

  it('stores, validates, and tracks solves for custom levels with short share IDs', async () => {
    const { call } = await setupApp();

    const badRes = await call('POST', '/api/levels', {
      body: { label: 'Broken', size: 99, grid: [], targets: [{ r: 0, c: 0 }] },
    });
    assert.equal(badRes.status, 400);

    const grid = Array.from({ length: 5 }, () =>
      Array.from({ length: 5 }, () => ({ type: 'empty' }))
    );
    grid[0][1] = { type: 'emitter', dir: 'S' };
    grid[4][3] = { type: 'target' };

    const createRes = await call('POST', '/api/levels', {
      body: {
        label: 'Short Link Maze',
        size: 5,
        emitter: { r: 0, c: 1, dir: 'S' },
        grid,
        targets: [{ r: 4, c: 3 }],
        bonuses: [],
        parNodes: 3,
        maxNodes: 4,
        maxSplitters: 1,
        solutionNodes: {},
      },
    });
    assert.equal(createRes.status, 201);
    assert.match(createRes.json.shortId, /^[A-Za-z0-9_-]{6}$/);

    const solveRes = await call('POST', `/api/levels/${createRes.json.shortId}/solve`);
    assert.equal(solveRes.status, 200);

    const getRes = await call('GET', `/api/levels/${createRes.json.shortId}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.label, 'Short Link Maze');
    assert.equal(getRes.json.plays, 1);
    assert.equal(getRes.json.solves, 1);
    assert.equal(getRes.json.isCustom, true);
  });

  it('expires currentStreak when a player missed yesterday', async () => {
    const { call, advanceMs, setNowMs } = await setupApp({
      initialNowMs: Date.parse('2026-11-28T12:00:00Z'),
    });
    const nov28Puzzle = getDailyPuzzleForDateKey('2026-11-28');

    await call('POST', '/api/daily/2026-11-28/start', {
      playerId: 'missed-player',
      body: {},
    });
    advanceMs(30_000);
    const submitRes = await call('POST', '/api/daily/2026-11-28/submit', {
      playerId: 'missed-player',
      body: {
        placed: nov28Puzzle.solutionNodes,
        elapsedSec: 30,
        hintsUsed: 0,
      },
    });
    assert.equal(submitRes.status, 200);

    // Advance UTC date past 2026-11-29/30 to 2026-12-01
    setNowMs(Date.parse('2026-12-01T12:00:00Z'));
    const res = await call('GET', '/api/daily/2026-12-01', {
      playerId: 'missed-player',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.stats.currentStreak, 0);
    assert.equal(res.json.stats.maxStreak, 1);
  });

  it('declares minimum supported Node runtime requirements reliably', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    assert.equal(pkg.engines?.node, '24.x');
    assert.ok(fs.existsSync(path.resolve(process.cwd(), '.nvmrc')));
    assert.equal(process.features?.typescript !== undefined, true);
  });

  it('supports Turso libSQL client adapter with batched baseline writes', async () => {
    const backing = new DatabaseSync(':memory:');
    let batchCount = 0;

    const fakeLibsqlClient = {
      async execute({ sql, args = [] }) {
        const trimmed = sql.trim().toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA')) {
          const rows = backing.prepare(sql).all(...args);
          return { rows, rowsAffected: 0 };
        }
        const info = backing.prepare(sql).run(...args);
        return { rows: [], rowsAffected: Number(info.changes ?? 0) };
      },
      async executeMultiple(sql) {
        backing.exec(sql);
      },
      async batch(statements) {
        batchCount += 1;
        backing.exec('BEGIN IMMEDIATE');
        try {
          for (const st of statements) {
            backing.prepare(st.sql).run(...(st.args ?? []));
          }
          backing.exec('COMMIT');
        } catch (err) {
          backing.exec('ROLLBACK');
          throw err;
        }
      },
      close() {
        backing.close();
      },
    };

    const { call, db, advanceMs } = await setupApp({
      initialNowMs: Date.parse('2026-12-01T12:00:00Z'),
      libsqlClient: fakeLibsqlClient,
    });
    assert.equal(db.kind, 'libsql');

    const dateKey = '2026-12-01';
    const puzzle = getDailyPuzzleForDateKey(dateKey);

    const startRes = await call('POST', `/api/daily/${dateKey}/start`, {
      playerId: 'turso-user',
      body: {},
    });
    assert.equal(startRes.status, 200);

    advanceMs(15_000);
    const submitRes = await call('POST', `/api/daily/${dateKey}/submit`, {
      playerId: 'turso-user',
      body: { placed: puzzle.solutionNodes },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.stats.won, 1);
    assert.equal(submitRes.json.community.userResult.score, 100);
    assert.equal(batchCount, 1);

    const customGrid = Array.from({ length: 5 }, () =>
      Array.from({ length: 5 }, () => ({ type: 'empty' }))
    );
    customGrid[0][0] = { type: 'emitter', dir: 'E' };
    customGrid[0][4] = { type: 'target' };
    const levelRes = await call('POST', '/api/levels', {
      body: {
        label: 'Turso Level',
        size: 5,
        emitter: { r: 0, c: 0, dir: 'E' },
        grid: customGrid,
        targets: [{ r: 0, c: 4 }],
        bonuses: [],
        parNodes: 1,
        maxNodes: 2,
        maxSplitters: 0,
        solutionNodes: {},
      },
    });
    assert.equal(levelRes.status, 201);
  });

  it('handles Vercel rewritten API paths and pre-parsed req.body payloads cleanly', async () => {
    let nowMs = Date.parse('2026-12-01T12:00:00Z');
    const db = await openDatabase(':memory:');
    cleanups.push(() => db.close());
    const handler = createVercelHandler({ db, now: () => nowMs });
    const puzzle = getDailyPuzzleForDateKey('2026-12-01');

    async function invokeVercel(method, urlPath, { body, playerId } = {}) {
      const req = Readable.from([]);
      req.method = method;
      req.url = urlPath;
      req.headers = {
        host: 'example.vercel.app',
        ...(playerId ? { 'x-player-id': playerId } : {}),
      };
      if (body !== undefined) {
        req.body = body;
      }

      return await new Promise((resolve) => {
        const chunks = [];
        let status = 200;
        const headers = {};
        const res = {
          writeHead(code, hdrs) {
            status = code;
            Object.assign(headers, hdrs || {});
          },
          end(chunk) {
            if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status, headers, json: text ? JSON.parse(text) : null });
          },
        };
        void handler(req, res);
      });
    }

    const health = await invokeVercel('GET', '/api/index?__path=health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.canonicalDateKey, '2026-12-01');

    const startRes = await invokeVercel('POST', '/api/index?__path=daily/2026-12-01/start', {
      playerId: 'vercel-friend',
      body: {},
    });
    assert.equal(startRes.status, 200);

    nowMs += 12_000;
    const submitRes = await invokeVercel('POST', '/api/index?__path=daily/2026-12-01/submit', {
      playerId: 'vercel-friend',
      body: { placed: puzzle.solutionNodes, hintsUsed: 0 },
    });
    assert.equal(submitRes.status, 200);
    assert.equal(submitRes.json.stats.won, 1);

    const badJson = await invokeVercel('POST', '/api/index?__path=levels', {
      body: '{invalid json',
    });
    assert.equal(badJson.status, 400);
  });

  it('tracks API requests by nation without storing raw IPs and enforces Bearer auth on /api/admin/analytics', async () => {
    const unconfigured = await setupApp();
    const unconfiguredRes = await unconfigured.call('GET', '/api/admin/analytics');
    assert.equal(unconfiguredRes.status, 503);

    const secretToken = 'super-secret-admin-token-42';
    const app = await setupApp({
      initialNowMs: Date.parse('2026-12-05T10:00:00Z'),
      adminToken: secretToken,
    });

    const missingAuth = await app.call('GET', '/api/admin/analytics');
    assert.equal(missingAuth.status, 401);

    const wrongAuth = await app.call('GET', '/api/admin/analytics', {
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(wrongAuth.status, 401);

    // Health checks and admin calls themselves must not pollute traffic analytics.
    const healthRes = await app.call('GET', '/api/health', {
      headers: { 'x-vercel-ip-country': 'FR' },
    });
    assert.equal(healthRes.status, 200);

    await app.call('GET', '/api/daily/2026-12-05?playerId=player-in-1', {
      headers: { 'x-vercel-ip-country': 'IN' },
    });
    await app.call('POST', '/api/daily/2026-12-05/start', {
      playerId: 'player-in-1',
      body: {},
      headers: { 'x-vercel-ip-country': 'in' },
    });
    await app.call('GET', '/api/daily/2026-12-05/community?playerId=player-us-1', {
      headers: { 'cf-ipcountry': 'US' },
    });
    await app.call('GET', '/api/daily/2026-12-05?playerId=player-local');

    // Move ahead 10 days so a second request lands in a newer date bucket.
    app.setNowMs(Date.parse('2026-12-15T12:00:00Z'));
    await app.call('GET', '/api/daily/2026-12-15?playerId=player-de-1', {
      headers: { 'x-vercel-ip-country': 'DE' },
    });

    const badDays = await app.call('GET', '/api/admin/analytics?days=bogus', {
      headers: { authorization: `Bearer ${secretToken}` },
    });
    assert.equal(badDays.status, 400);

    const todayOnly = await app.call('GET', '/api/admin/analytics?days=1', {
      headers: { authorization: `Bearer ${secretToken}` },
    });
    assert.equal(todayOnly.status, 200);
    assert.equal(todayOnly.json.summary.totalRequests, 1);
    assert.equal(todayOnly.json.summary.uniqueCountries, 1);
    assert.equal(todayOnly.json.countries[0].country, 'DE');

    const allRes = await app.call('GET', '/api/admin/analytics?days=all', {
      headers: { authorization: `Bearer ${secretToken}` },
    });
    assert.equal(allRes.status, 200);
    assert.equal(allRes.json.summary.totalRequests, 5);
    assert.equal(allRes.json.summary.uniqueCountries, 4);
    assert.equal(allRes.json.summary.uniquePlayers, 4);
    assert.equal(allRes.json.countries[0].country, 'IN');
    assert.equal(allRes.json.countries[0].requests, 2);
    assert.equal(allRes.json.countries[0].pct, 40);
    assert.equal(allRes.json.recentRequests.length, 5);

    // Ensure raw player IDs are hashed rather than exposed verbatim in traffic logs.
    for (const row of allRes.json.recentRequests) {
      assert.equal(row.playerHash.includes('player-in-1'), false);
      assert.equal(row.playerHash.includes('player-us-1'), false);
      assert.notEqual(row.country, 'FR');
    }
  });
});
