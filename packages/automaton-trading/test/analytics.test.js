/**
 * test/analytics.test.js — v3.6 performance analytics backend.
 *
 * Contract: docs/PERFORMANCE-ANALYTICS.md §1-§2. What is asserted here:
 *   - exports/creation: ANALYTICS_PERIODS order, stateDir requirement, derived
 *     stateDir/analytics.json path, sampleIntervalSec config + clamping, save()/getState();
 *   - trace bootstrap: streams traces.jsonl, keeps `at`/`account.equityUsd` rows from the last
 *     30d, downsamples to one row per sample bucket (latest wins), prunes older rows, tolerates
 *     corrupt/missing/empty/huge files, persists version-1 points and uses persisted points first;
 *   - record: creates a sample, updates the newest point in place inside a bucket, appends when
 *     the bucket rolls, prunes 30d+1h, persists at most once per sample interval (throttle) and
 *     honours the injected clock;
 *   - period summaries: Today = 00:00 UTC, 48H/7D/30D rolling; P&L $/% from ACCOUNT EQUITY delta
 *     (not realized fills, not ledger trading P&L, not reward capital); transaction/buy/sell/
 *     notional counts; realized-fill wins/losses/breakeven/winRate/profitFactor/avgTradePnl;
 *     max drawdown from the equity series; active agents; partial/startAtSource; boundaries
 *     inclusive/exclusive exactly at the period start;
 *   - partial/stale: empty history = all periods partial + stale; history starting mid-period =
 *     earliest point with partial:true; stale after the grace window only;
 *   - fills normalisation: ledger history shape, newest-first order, missing side/agent tolerated,
 *     ISO-string times, option notional via qty*price*multiplier, invalid rows skipped;
 *   - series: <=240 points per period, sorted, cumulative in-period transactions, terminal current
 *     point, synthetic start anchor, drawdown from the series;
 *   - metrics: cash/exposure/positions, capital utilization, current drawdown, active/idle bots,
 *     fallback specs, policy stance mix (both bot-agent status shapes), dailyPnl7d/30d,
 *     Sharpe/volatility, 30d realized stats, cohort comparison, best/worst agents;
 *   - persistence: analytics.json version/keys round-trips, reload with only persisted points,
 *     record throttled after reload;
 *   - determinism/purity: identical inputs produce identical output, inputs are not mutated, no
 *     secrets surface in the view.
 *
 * Run directly (as the other suites do; `node --test <file>` is blocked by the sandbox):
 *   cd packages/automaton-trading && node test/analytics.test.js
 *
 * Owner: analytics-core.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ANALYTICS_PERIODS, createAnalytics } from '../src/analytics.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** Sunday 2026-12-06 12:00 UTC — the reference "now" for every deterministic assertion. */
const NOW = Date.parse('2026-12-06T12:00:00Z');
/** 00:00 UTC of the reference day: the Today period start. */
const TODAY_START = Date.parse('2026-12-06T00:00:00Z');

// ---------------------------------------------------------------------------
// harness helpers
// ---------------------------------------------------------------------------

const tempDirs = [];

function makeTempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `automaton-analytics-${label}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

/** Controllable clock (domain logic must not read the wall clock while nowMs is supplied). */
function makeClock(startMs = NOW) {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    iso: () => new Date(nowMs).toISOString(),
    set: (ms) => {
      nowMs = ms;
      return nowMs;
    },
    advance: (byMs) => {
      nowMs += byMs;
      return nowMs;
    },
  };
}

/**
 * Analytics wired the same way the engine will wire it: stateDir in config.paths and
 * analytics.sampleIntervalSec (default 300). Clock is injected, never wall-clock.
 */
function makeAnalytics(dir, options = {}) {
  const config = {
    paths: { stateDir: dir },
    cycleIntervalSec: options.cycleIntervalSec ?? 300,
    analytics: { sampleIntervalSec: options.sampleIntervalSec ?? 300 },
  };
  if (options.staleAfterSec !== undefined) config.analytics.staleAfterSec = options.staleAfterSec;
  return createAnalytics({ config, paths: options.paths, clock: options.clock ?? makeClock() });
}

async function bootAnalytics(dir, options = {}, loadInput = {}) {
  const analytics = makeAnalytics(dir, options);
  await analytics.load({ nowMs: NOW, ...loadInput });
  return analytics;
}

function testTraceFile(dir) {
  return path.join(dir, 'traces.jsonl');
}

/** Write JSONL lines (objects or raw strings) to a trace file. */
function writeTrace(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n');
  fs.writeFileSync(file, `${body}\n`, 'utf8');
  return file;
}

function traceRow(atMs, equityUsd, extra = {}) {
  return {
    tickId: `tick-${atMs}`,
    at: new Date(atMs).toISOString(),
    mode: 'paper',
    durationMs: 10,
    halted: false,
    account: { equityUsd, cashUsd: equityUsd, buyingPowerUsd: equityUsd * 4, status: 'ACTIVE' },
    market: { symbols: 1, bars: 1, quotes: 1 },
    ...extra,
  };
}

/** Ledger-history fill shape (newest-first is normal for ledger.history) plus test overrides. */
function ledgerFill(overrides = {}) {
  const { atMs = NOW, ...rest } = overrides;
  return {
    agentId: 'a1',
    symbol: 'AAPL',
    assetClass: 'us_equity',
    side: 'buy',
    qty: 10,
    qtySigned: 10,
    priceUsd: 50,
    multiplier: 1,
    notionalUsd: 500,
    realizedPlUsd: 0,
    atMs,
    at: new Date(atMs).toISOString(),
    ...rest,
  };
}

const readAnalyticsFile = (analytics) => JSON.parse(fs.readFileSync(analytics.path, 'utf8'));

// ===========================================================================
// module contract / creation
// ===========================================================================

describe('analytics module contract', () => {
  it('exports the four periods in display order', () => {
    assert.deepEqual([...ANALYTICS_PERIODS], ['today', '48h', '7d', '30d']);
    assert.ok(Object.isFrozen(ANALYTICS_PERIODS));
  });

  it('requires a stateDir (paths or config) and throws a clear AutomatonError otherwise', () => {
    assert.throws(
      () => createAnalytics({}),
      (error) => error?.code === 'CONFIG_INVALID' && /stateDir/.test(error.message),
    );
  });

  it('derives stateDir/analytics.json and honours the sample interval config', async () => {
    const dir = makeTempDir('defaults');
    const analytics = createAnalytics({ paths: { stateDir: dir } });
    assert.equal(analytics.path, path.join(dir, 'analytics.json'));
    const empty = analytics.view({ nowMs: NOW });
    assert.equal(empty.sampleIntervalSec, 300, 'default analytics.sampleIntervalSec is 300');
    assert.equal(empty.historyFrom, null);
    assert.equal(empty.historyTo, null);

    const sixty = makeAnalytics(dir, { sampleIntervalSec: 60 });
    assert.equal(sixty.view({ nowMs: NOW }).sampleIntervalSec, 60);

    const clampedLow = createAnalytics({
      paths: { stateDir: dir },
      config: { paths: { stateDir: dir }, analytics: { sampleIntervalSec: 0 } },
    });
    assert.equal(clampedLow.view({ nowMs: NOW }).sampleIntervalSec, 5);
    const clampedHigh = createAnalytics({
      paths: { stateDir: dir },
      config: { paths: { stateDir: dir }, analytics: { sampleIntervalSec: 1e9 } },
    });
    assert.equal(clampedHigh.view({ nowMs: NOW }).sampleIntervalSec, 86_400);

    await analytics.flush();
  });

  it('supports a custom paths.analytics file override', async () => {
    const dir = makeTempDir('custom-path');
    const custom = path.join(dir, 'custom-analytics.json');
    const analytics = createAnalytics({
      paths: { stateDir: dir, analytics: custom },
      clock: makeClock(),
    });
    assert.equal(analytics.path, path.resolve(custom));
    await analytics.load({ nowMs: NOW });
    analytics.record({ nowMs: NOW, accountEquityUsd: 1000 });
    await analytics.flush();
    assert.ok(fs.existsSync(custom));
    assert.ok(!fs.existsSync(path.join(dir, 'analytics.json')));
  });

  it('save() returns the path and getState() returns an isolated copy', async () => {
    const dir = makeTempDir('getstate');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 1000 });
    await analytics.flush();
    const state = analytics.getState();
    assert.equal(state.version, 1);
    assert.ok(Array.isArray(state.points));
    assert.equal(state.points.length, 1);
    assert.deepEqual(Object.keys(state).sort(), [
      'createdAt', 'points', 'source', 'updatedAt', 'version',
    ]);
    assert.deepEqual(Object.keys(state.points[0]).sort(), [
      'at', 'atMs', 'capitalUsd', 'equityUsd', 'fillsCount', 'grossExposureUsd',
      'ordersCount', 'positions', 'tradingPnlUsd',
    ]);
    state.points[0].equityUsd = -999;
    assert.notEqual(analytics.getState().points[0].equityUsd, -999);

    const saved = await analytics.save();
    assert.equal(saved, analytics.path);
    assert.ok(fs.existsSync(analytics.path));
  });
});

// ===========================================================================
// load(): trace bootstrap + persisted points
// ===========================================================================

describe('analytics load(): trace bootstrap', () => {
  it('streams traces, parses account equity rows, downsamples to buckets, prunes 30d and persists', async () => {
    const dir = makeTempDir('bootstrap');
    const traceFile = testTraceFile(dir);
    const lines = [
      traceRow(NOW - 31 * DAY, 1000), // outside the 30d window -> pruned
      '{this is not json', // corrupt line -> skipped
      '', // blank line -> skipped
      JSON.stringify({ tickId: 'no-account', at: new Date(NOW - 2 * DAY).toISOString(), account: null }),
      JSON.stringify({ tickId: 'bad-equity', at: new Date(NOW - 2 * DAY).toISOString(), account: { equityUsd: 'nope' } }),
      traceRow(NOW - 3 * DAY, 8000), // kept (oldest kept row)
      traceRow(NOW - 2 * DAY, 9000), // same 300s bucket as the +60s row -> superseded
      traceRow(NOW - 2 * DAY + 60 * 1000, 9100), // latest row in that bucket wins
      traceRow(NOW - 2 * DAY + 400 * 1000, 9200),
      traceRow(NOW - DAY, 9300),
      traceRow(NOW + HOUR, 9999), // future row -> rejected
      '{truncated',
    ];
    writeTrace(traceFile, lines);

    const analytics = makeAnalytics(dir);
    const fills = [
      ledgerFill({ atMs: NOW - 3 * DAY - HOUR }), // before every kept point
      ledgerFill({ atMs: NOW - 2 * DAY - HOUR }),
    ];
    const state = await analytics.load({ traceFile, fills, nowMs: NOW });

    assert.equal(state.source, 'bootstrap');
    assert.equal(state.version, 1);
    assert.equal(state.points.length, 4);
    const equities = state.points.map((point) => point.equityUsd);
    assert.deepEqual(equities, [8000, 9100, 9200, 9300], 'latest trace row wins per sample bucket');
    const times = state.points.map((point) => point.atMs);
    assert.deepEqual(times, [...times].sort((a, b) => a - b), 'points are sorted ascending');
    for (const point of state.points) {
      assert.ok(point.atMs >= NOW - 30 * DAY, 'nothing older than 30d survives');
      assert.ok(point.atMs <= NOW, 'no future rows');
      assert.equal(typeof point.at, 'string');
      assert.equal(point.positions, null);
      assert.equal(point.ordersCount, null);
    }
    assert.equal(state.points[0].fillsCount, 1, 'cumulative fill count at the oldest point');
    assert.equal(state.points[1].fillsCount, 2);
    assert.equal(state.points[3].fillsCount, 2);

    // Persisted immediately: version-1 file with the same downsampled points.
    const raw = readAnalyticsFile(analytics);
    assert.equal(raw.version, 1);
    assert.equal(raw.source, 'bootstrap');
    assert.deepEqual(raw.points, state.points);
    assert.equal(typeof raw.createdAt, 'string');
    assert.equal(typeof raw.updatedAt, 'string');
  });

  it('tolerates a large trace file (streaming, bounded by the 30d sample buckets)', async () => {
    const dir = makeTempDir('large-trace');
    const traceFile = testTraceFile(dir);
    const rows = [];
    // 5000 cycles one minute apart (~3.5 days): 5 rows per 300s bucket -> ~1000 points.
    for (let index = 0; index < 5000; index += 1) {
      rows.push(traceRow(NOW - 5 * DAY + index * 60 * 1000, 10_000 + index));
    }
    writeTrace(traceFile, rows);

    const analytics = makeAnalytics(dir);
    const state = await analytics.load({ traceFile, nowMs: NOW });
    assert.equal(state.source, 'bootstrap');
    assert.ok(state.points.length > 500 && state.points.length < 1100, `downsampled point count ${state.points.length}`);
    assert.ok(state.points.length <= 8640);
  });

  it('uses stateDir/traces.jsonl by default when no traceFile is passed', async () => {
    const dir = makeTempDir('default-trace');
    writeTrace(path.join(dir, 'traces.jsonl'), [traceRow(NOW - HOUR, 4321)]);
    const analytics = makeAnalytics(dir);
    const state = await analytics.load({ nowMs: NOW });
    assert.equal(state.source, 'bootstrap');
    assert.equal(state.points.length, 1);
    assert.equal(state.points[0].equityUsd, 4321);
  });

  it('prefers persisted points over the trace file', async () => {
    const dir = makeTempDir('persisted-wins');
    const live = await bootAnalytics(dir);
    live.record({ nowMs: NOW - HOUR, accountEquityUsd: 10_000 });
    live.record({ nowMs: NOW, accountEquityUsd: 10_100 });
    await live.flush();
    const persisted = live.getState();

    // A trace file with different equity must be ignored while persisted points exist.
    writeTrace(path.join(dir, 'traces.jsonl'), [traceRow(NOW - DAY, 5555)]);

    const reloaded = makeAnalytics(dir);
    const state = await reloaded.load({ traceFile: testTraceFile(dir), nowMs: NOW });
    assert.deepEqual(state.points, persisted.points);
    assert.equal(state.source, persisted.source);
    assert.equal(state.updatedAt, persisted.updatedAt);
  });

  it('prunes persisted points older than 30d+1h and keeps the rest', async () => {
    const dir = makeTempDir('persisted-prune');
    const file = path.join(dir, 'analytics.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      createdAt: new Date(NOW - 40 * DAY).toISOString(),
      updatedAt: new Date(NOW - HOUR).toISOString(),
      source: 'live',
      points: [
        { atMs: NOW - 31 * DAY, at: new Date(NOW - 31 * DAY).toISOString(), equityUsd: 1 },
        { atMs: NOW - HOUR, at: new Date(NOW - HOUR).toISOString(), equityUsd: 5000 },
      ],
    }));
    writeTrace(path.join(dir, 'traces.jsonl'), [traceRow(NOW - 2 * HOUR, 7777)]);

    const analytics = makeAnalytics(dir);
    const state = await analytics.load({ traceFile: path.join(dir, 'nope.jsonl'), nowMs: NOW });
    assert.equal(state.points.length, 1);
    assert.equal(state.points[0].equityUsd, 5000);
    assert.equal(state.source, 'live');
  });

  it('falls back to the trace when the persisted file is corrupt or an unknown version', async () => {
    const dir = makeTempDir('corrupt-state');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'analytics.json'), '{ definitely not json');
    writeTrace(path.join(dir, 'traces.jsonl'), [traceRow(NOW - HOUR, 6000)]);
    const analytics = makeAnalytics(dir);
    const state = await analytics.load({ nowMs: NOW });
    assert.equal(state.source, 'bootstrap');
    assert.equal(state.points[0].equityUsd, 6000);

    const dir2 = makeTempDir('bad-version');
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, 'analytics.json'), JSON.stringify({
      version: 2,
      points: [{ atMs: NOW - HOUR, equityUsd: 1234 }],
    }));
    writeTrace(path.join(dir2, 'traces.jsonl'), [traceRow(NOW - HOUR, 7000)]);
    const second = makeAnalytics(dir2);
    const reloaded = await second.load({ nowMs: NOW });
    assert.equal(reloaded.source, 'bootstrap');
    assert.equal(reloaded.points[0].equityUsd, 7000);
  });

  it('missing/corrupt/empty trace files yield an empty history without throwing', async () => {
    for (const [label, contents] of [
      ['missing', null],
      ['corrupt', '\u0000\u0001 binary junk\n{"tickId":}\n[1,2,3]\n'],
      ['empty', ''],
    ]) {
      const dir = makeTempDir(`trace-${label}`);
      const traceFile = path.join(dir, 'traces.jsonl');
      if (contents !== null) fs.writeFileSync(traceFile, contents);
      const analytics = makeAnalytics(dir);
      const state = await analytics.load({ traceFile, nowMs: NOW });
      assert.equal(state.source, 'empty');
      assert.deepEqual(state.points, []);
      assert.ok(!fs.existsSync(analytics.path), 'empty history does not persist a state file');
      const view = analytics.view({ nowMs: NOW });
      assert.equal(view.historyFrom, null);
      assert.equal(view.stale, true);
      for (const key of ANALYTICS_PERIODS) {
        assert.equal(view.periods[key].partial, true);
        assert.equal(view.periods[key].startAtSource, 'now');
        assert.deepEqual(view.series[key], []);
      }
      await analytics.flush();
    }
  });
});

// ===========================================================================
// record(): sampling, in-place update, pruning, persistence throttle
// ===========================================================================

describe('analytics record()', () => {
  it('creates a sample, updates it in place inside a bucket, appends on the next bucket and prunes', async () => {
    const dir = makeTempDir('record');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    assert.equal(analytics.getState().points.length, 1);
    assert.equal(analytics.getState().points[0].equityUsd, 10_000);
    assert.equal(analytics.getState().points[0].at, new Date(NOW).toISOString());

    analytics.record({ nowMs: NOW + 120 * 1000, accountEquityUsd: 10_050 });
    let state = analytics.getState();
    assert.equal(state.points.length, 1, 'same 300s bucket updates the newest point in place');
    assert.equal(state.points[0].atMs, NOW + 120 * 1000);
    assert.equal(state.points[0].equityUsd, 10_050);

    analytics.record({ nowMs: NOW + 300 * 1000, accountEquityUsd: 10_100 });
    state = analytics.getState();
    assert.equal(state.points.length, 2, 'new bucket appends');
    assert.deepEqual(state.points.map((point) => point.equityUsd), [10_050, 10_100]);

    // Invalid records are ignored (nothing fair to record), not persisted.
    analytics.record({ nowMs: NOW + 600 * 1000, accountEquityUsd: Number.NaN });
    analytics.record({});
    assert.equal(analytics.getState().points.length, 2);

    // Prune: a record 31 days later drops points older than 30d+1h.
    analytics.record({ nowMs: NOW + 31 * DAY, accountEquityUsd: 20_000 });
    state = analytics.getState();
    assert.equal(state.points.length, 1);
    assert.equal(state.points[0].equityUsd, 20_000);
    await analytics.flush();
  });

  it('uses the injected clock when nowMs is omitted and persists the contract point fields', async () => {
    const dir = makeTempDir('record-clock');
    const clock = makeClock();
    const analytics = makeAnalytics(dir, { clock });
    await analytics.load({ nowMs: NOW });
    clock.set(NOW + 42 * 1000);
    analytics.record({
      accountEquityUsd: 12_345.678,
      tradingPnlUsd: 12.345,
      capitalUsd: 10_000,
      fillsCount: 7,
      ordersCount: 3,
      positions: 2,
      grossExposureUsd: 4_321.239,
    });
    const point = analytics.getState().points[0];
    assert.equal(point.atMs, NOW + 42 * 1000);
    assert.equal(point.equityUsd, 12_345.68);
    assert.equal(point.tradingPnlUsd, 12.35);
    assert.equal(point.capitalUsd, 10_000);
    assert.equal(point.fillsCount, 7);
    assert.equal(point.ordersCount, 3);
    assert.equal(point.positions, 2);
    assert.equal(point.grossExposureUsd, 4_321.24);
    await analytics.flush();
  });

  it('normalises a positions field given as an array, a map or a count', async () => {
    const dir = makeTempDir('record-positions');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 1000, positions: [{ symbol: 'AAPL' }, { symbol: 'MSFT' }] });
    assert.equal(analytics.getState().points[0].positions, 2);
    analytics.record({ nowMs: NOW + 300 * 1000, accountEquityUsd: 1000, positions: { AAPL: {}, TSLA: {}, SPY: {} } });
    assert.equal(analytics.getState().points[1].positions, 3);
    analytics.record({ nowMs: NOW + 600 * 1000, accountEquityUsd: 1000, positions: 4 });
    assert.equal(analytics.getState().points[2].positions, 4);
    await analytics.flush();
  });

  it('persists at most once per sample interval (record throttle) and save() forces a write', async () => {
    const dir = makeTempDir('throttle');
    const analytics = await bootAnalytics(dir);
    assert.equal(analytics.stats().savesStarted, 0, 'empty bootstrap does not write');

    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    assert.equal(analytics.stats().savesStarted, 1, 'first record persists immediately');
    analytics.record({ nowMs: NOW + 120 * 1000, accountEquityUsd: 10_050 });
    analytics.record({ nowMs: NOW + 299 * 1000, accountEquityUsd: 10_075 });
    assert.equal(analytics.stats().savesStarted, 1, 'records inside the sample interval are not persisted');
    analytics.record({ nowMs: NOW + 300 * 1000, accountEquityUsd: 10_100 });
    assert.equal(analytics.stats().savesStarted, 2, 'the next sample bucket persists again');

    await analytics.flush();
    assert.equal(analytics.stats().savesCompleted, 2);
    let raw = readAnalyticsFile(analytics);
    assert.equal(raw.points.length, 2);
    assert.equal(raw.points[1].equityUsd, 10_100);
    assert.equal(raw.updatedAt, new Date(NOW + 300 * 1000).toISOString());

    const savedPath = await analytics.save();
    assert.equal(savedPath, analytics.path);
    assert.equal(analytics.stats().savesStarted, 3, 'manual save always writes');
    raw = readAnalyticsFile(analytics);
    assert.deepEqual(raw.points, analytics.getState().points);

    // A manual save resets the throttle window.
    analytics.record({ nowMs: NOW + 400 * 1000, accountEquityUsd: 10_150 });
    assert.equal(analytics.stats().savesStarted, 3, 'inside the interval after save');
    analytics.record({ nowMs: NOW + 700 * 1000, accountEquityUsd: 10_200 });
    assert.equal(analytics.stats().savesStarted, 4, 'after the interval following save');
    await analytics.flush();
  });
});

// ===========================================================================
// view(): period boundaries, P&L, transactions, realized stats
// ===========================================================================

/**
 * Shared fixture for period tests (see analysis in the suite header):
 *   points: -3d 9000, -2d 9500 (exactly the 48h start), yesterday 23:00 10000,
 *           today 00:30 9950; current account equity 10250.
 *   fills:  -3d buy -5, -2d (exactly 48h start) sell +10, 23:59:59.999 buy 0,
 *           today 00:00:00 sell -20, now-1h buy +50.
 */
function seedPeriodFixture(analytics) {
  analytics.record({ nowMs: NOW - 3 * DAY, accountEquityUsd: 9000 });
  analytics.record({ nowMs: NOW - 2 * DAY, accountEquityUsd: 9500 });
  analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
  analytics.record({ nowMs: TODAY_START + 30 * 60 * 1000, accountEquityUsd: 9950 });
  return [
    ledgerFill({ atMs: NOW - 3 * DAY, side: 'buy', notionalUsd: 100, realizedPlUsd: -5, agentId: 'a1' }),
    ledgerFill({ atMs: NOW - 2 * DAY, side: 'sell', notionalUsd: 100, realizedPlUsd: 10, agentId: 'a1' }),
    ledgerFill({ atMs: TODAY_START - 1, side: 'buy', notionalUsd: 100, realizedPlUsd: 0, agentId: 'a2' }),
    ledgerFill({ atMs: TODAY_START, side: 'sell', notionalUsd: 100, realizedPlUsd: -20, agentId: 'a1' }),
    ledgerFill({ atMs: NOW - HOUR, side: 'buy', notionalUsd: 100, realizedPlUsd: 50, agentId: 'a2' }),
  ];
}

describe('analytics view(): periods', () => {
  it('reports Today (00:00 UTC) and rolling 48H/7D/30D with fair account-equity P&L', async () => {
    const dir = makeTempDir('periods');
    const analytics = await bootAnalytics(dir);
    const fills = seedPeriodFixture(analytics);
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 10_250 }, fills });

    assert.deepEqual(Object.keys(view.periods), [...ANALYTICS_PERIODS]);
    assert.deepEqual(Object.keys(view.series), [...ANALYTICS_PERIODS]);

    const today = view.periods.today;
    assert.equal(today.key, 'today');
    assert.equal(today.label, 'Today');
    assert.equal(today.startAt, new Date(TODAY_START).toISOString());
    assert.equal(today.endAt, new Date(NOW).toISOString());
    assert.equal(today.startAtSource, 'point');
    assert.equal(today.partial, false);
    assert.equal(today.startEquityUsd, 10_000, 'last point at/before Today 00:00 UTC');
    assert.equal(today.endEquityUsd, 10_250);
    assert.equal(today.pnlUsd, 250);
    assert.equal(today.pnlPct, 0.025);
    assert.equal(today.transactions, 2);
    assert.equal(today.buyTransactions, 1);
    assert.equal(today.sellTransactions, 1);
    assert.equal(today.notionalUsd, 200);
    assert.equal(today.wins, 1);
    assert.equal(today.losses, 1);
    assert.equal(today.breakeven, 0);
    assert.equal(today.winRate, 0.5);
    assert.equal(today.profitFactor, 2.5);
    assert.equal(today.avgTradePnlUsd, 15);
    assert.equal(today.maxDrawdownPct, 0.005);
    assert.equal(today.activeAgents, 2);

    const fortyEight = view.periods['48h'];
    assert.equal(fortyEight.startAt, new Date(NOW - 48 * HOUR).toISOString());
    assert.equal(fortyEight.startAtSource, 'point');
    assert.equal(fortyEight.partial, false);
    assert.equal(fortyEight.startEquityUsd, 9500, 'point at the 48h boundary is the start');
    assert.equal(fortyEight.pnlUsd, 750);
    assert.equal(fortyEight.pnlPct, 0.0789);
    assert.equal(fortyEight.transactions, 4);
    assert.equal(fortyEight.buyTransactions, 2);
    assert.equal(fortyEight.sellTransactions, 2);
    assert.equal(fortyEight.notionalUsd, 400);
    assert.equal(fortyEight.wins, 2);
    assert.equal(fortyEight.losses, 1);
    assert.equal(fortyEight.breakeven, 1);
    assert.equal(fortyEight.winRate, 0.6667);
    assert.equal(fortyEight.profitFactor, 3);
    assert.equal(fortyEight.avgTradePnlUsd, 13.33);
    assert.equal(fortyEight.maxDrawdownPct, 0.005);

    for (const key of ['7d', '30d']) {
      const period = view.periods[key];
      assert.equal(period.startAt, new Date(NOW - (key === '7d' ? 7 : 30) * DAY).toISOString());
      assert.equal(period.startAtSource, 'earliest');
      assert.equal(period.partial, true, `${key} history starts inside the period`);
      assert.equal(period.startEquityUsd, 9000);
      assert.equal(period.pnlUsd, 1250);
      assert.equal(period.pnlPct, 0.1389);
      assert.equal(period.transactions, 5);
      assert.equal(period.buyTransactions, 3);
      assert.equal(period.sellTransactions, 2);
      assert.equal(period.notionalUsd, 500);
      assert.equal(period.wins, 2);
      assert.equal(period.losses, 2);
      assert.equal(period.winRate, 0.5);
      assert.equal(period.profitFactor, 2.4);
      assert.equal(period.avgTradePnlUsd, 8.75);
      assert.equal(period.maxDrawdownPct, 0.005);
    }
    await analytics.flush();
  });

  it('uses period boundaries inclusively at the start and excludes fills one millisecond earlier', async () => {
    const dir = makeTempDir('boundaries');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW - 3 * DAY, accountEquityUsd: 1000 });
    const fills = [
      ledgerFill({ atMs: TODAY_START - 1, realizedPlUsd: 5 }), // previous UTC day
      ledgerFill({ atMs: TODAY_START, realizedPlUsd: 1 }), // exactly the boundary -> counted
      ledgerFill({ atMs: NOW, realizedPlUsd: 1 }), // exactly now -> counted
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 1000 }, fills });
    assert.equal(view.periods.today.transactions, 2);
    assert.equal(view.periods.today.wins, 2);
    assert.equal(view.periods['48h'].transactions, 3);
    await analytics.flush();
  });

  it('derives period P&L from the account equity delta, never from fills or ledger trading P&L', async () => {
    const dir = makeTempDir('fair-pnl');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
    const fills = [
      ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: 1000, notionalUsd: 100 }),
    ];
    const view = analytics.view({
      nowMs: NOW,
      current: {
        equityUsd: 10_250,
        tradingPnlUsd: 99_999, // ledger trading P&L is NOT the period P&L
        capitalUsd: 5000,
      },
      fills,
    });
    assert.equal(view.periods.today.pnlUsd, 250, 'account equity delta wins');
    assert.equal(view.periods.today.pnlPct, 0.025);
    assert.equal(view.periods.today.wins, 1, 'realized fills still feed wins/losses');
    await analytics.flush();
  });

  it('falls back to the latest stored point when the broker current view is missing', async () => {
    const dir = makeTempDir('no-current');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
    analytics.record({ nowMs: TODAY_START + HOUR, accountEquityUsd: 10_100 });
    const view = analytics.view({ nowMs: NOW });
    assert.equal(view.periods.today.endEquityUsd, 10_100);
    assert.equal(view.periods.today.pnlUsd, 100);
    assert.equal(view.current.equityUsd, 10_100);
    await analytics.flush();
  });

  it('returns null ratio metrics when there are no decided trades', async () => {
    const dir = makeTempDir('ratio-edges');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 1000 });
    const summary = (fills) => analytics.view({ nowMs: NOW, current: { equityUsd: 1000 }, fills }).periods.today;

    const none = summary([]);
    assert.equal(none.transactions, 0);
    assert.equal(none.winRate, null);
    assert.equal(none.profitFactor, null);
    assert.equal(none.avgTradePnlUsd, null);

    const breakevenOnly = summary([
      ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: 0 }),
      ledgerFill({ atMs: NOW - 2 * HOUR, realizedPlUsd: 0 }),
    ]);
    assert.equal(breakevenOnly.breakeven, 2);
    assert.equal(breakevenOnly.winRate, null);
    assert.equal(breakevenOnly.profitFactor, null);
    assert.equal(breakevenOnly.avgTradePnlUsd, null);

    const noLosses = summary([ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: 10 })]);
    assert.equal(noLosses.winRate, 1);
    assert.equal(noLosses.profitFactor, null, 'infinite profit factor is represented as null');
    assert.equal(noLosses.avgTradePnlUsd, 10);

    const noWins = summary([ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: -10 })]);
    assert.equal(noWins.winRate, 0);
    assert.equal(noWins.profitFactor, 0);
    assert.equal(noWins.avgTradePnlUsd, -10);
    await analytics.flush();
  });
});

// ===========================================================================
// partial / stale
// ===========================================================================

describe('analytics view(): partial and stale flags', () => {
  it('marks every period partial with startAtSource "now" on an empty history', async () => {
    const dir = makeTempDir('empty-partial');
    const analytics = await bootAnalytics(dir);
    const view = analytics.view({ nowMs: NOW });
    assert.equal(view.historyFrom, null);
    assert.equal(view.historyTo, null);
    assert.equal(view.stale, true, 'no data at all is stale');
    assert.equal(view.staleSeconds, null);
    for (const key of ANALYTICS_PERIODS) {
      assert.equal(view.periods[key].partial, true);
      assert.equal(view.periods[key].startAtSource, 'now');
      assert.equal(view.periods[key].startEquityUsd, null);
      assert.equal(view.periods[key].endEquityUsd, null);
      assert.equal(view.periods[key].pnlUsd, 0);
      assert.equal(view.periods[key].pnlPct, null);
      assert.equal(view.periods[key].maxDrawdownPct, 0);
    }
    assert.equal(view.metrics.sharpe30d, null);
    assert.equal(view.metrics.volatilityPct30d, null);
  });

  it('marks a period partial with startAtSource "earliest" when history starts inside it', async () => {
    const dir = makeTempDir('earliest');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START + HOUR, accountEquityUsd: 5000 });
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 5200 } });
    for (const key of ANALYTICS_PERIODS) {
      const period = view.periods[key];
      assert.equal(period.partial, true);
      assert.equal(period.startAtSource, 'earliest');
      assert.equal(period.startEquityUsd, 5000, 'earliest available point is used');
    }
    assert.equal(view.periods.today.pnlUsd, 200);
    assert.equal(view.historyFrom, new Date(TODAY_START + HOUR).toISOString());
    assert.equal(view.historyTo, new Date(TODAY_START + HOUR).toISOString());
    await analytics.flush();
  });

  it('is fresh right after a record and stale only after the grace window', async () => {
    const dir = makeTempDir('stale');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    const fresh = analytics.view({ nowMs: NOW });
    assert.equal(fresh.stale, false);
    assert.equal(fresh.staleSeconds, 0);

    // default grace = max(2 * sample interval, 2 * cycle interval) = 600s
    const justInside = analytics.view({ nowMs: NOW + 600 * 1000 });
    assert.equal(justInside.stale, false, 'exactly at the grace window is not stale');
    assert.equal(justInside.staleSeconds, 600);
    const stale = analytics.view({ nowMs: NOW + 601 * 1000 });
    assert.equal(stale.stale, true);
    assert.equal(stale.staleSeconds, 601);
    await analytics.flush();
  });

  it('honours analytics.staleAfterSec when configured', async () => {
    const dir = makeTempDir('stale-config');
    const analytics = await bootAnalytics(dir, { staleAfterSec: 60 });
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    assert.equal(analytics.view({ nowMs: NOW + 59 * 1000 }).stale, false);
    assert.equal(analytics.view({ nowMs: NOW + 61 * 1000 }).stale, true);
    await analytics.flush();
  });
});

// ===========================================================================
// fills normalisation
// ===========================================================================

describe('analytics view(): fill normalisation', () => {
  it('accepts ledger history fills (newest-first), missing side/agent, ISO times and option notionals', async () => {
    const dir = makeTempDir('fills');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
    // Deliberately newest-first, mixed shapes, one invalid row without a time.
    const fills = [
      ledgerFill({ atMs: NOW - 1000, side: 'sell', qty: 10, priceUsd: 5, multiplier: 1, notionalUsd: undefined, realizedPlUsd: 5 }),
      ledgerFill({ atMs: NOW - 2000, side: 'BUY', qty: 2, priceUsd: 1.5, multiplier: 100, notionalUsd: undefined, symbol: 'AAPL260116C00150000', assetClass: 'us_option' }),
      { qty: 1, priceUsd: 10, notionalUsd: 10, atMs: NOW - 3000 }, // no side, no agentId -> transaction only
      { side: 'buy', qty: 1, priceUsd: 10, notionalUsd: 10 }, // no time -> ignored
      { side: 'sell', qty: 1, priceUsd: 10, atMs: new Date(NOW - 4000).toISOString(), realizedPlUsd: 1 }, // ISO string time
      null,
      'garbage',
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 10_000 }, fills });
    const today = view.periods.today;
    assert.equal(today.transactions, 4, 'four attributable fill events');
    assert.equal(today.buyTransactions, 1, 'uppercase BUY normalises');
    assert.equal(today.sellTransactions, 2);
    assert.equal(today.notionalUsd, 50 + 300 + 10 + 10);
    assert.equal(today.activeAgents, 1, 'only a1 has an agentId');
    assert.equal(today.wins, 2);
    assert.equal(view.metrics.transactions30d, 4);
    await analytics.flush();
  });
});

// ===========================================================================
// series
// ===========================================================================

describe('analytics view(): series', () => {
  it('caps every period series at 240 points and keeps it sorted with cumulative transactions', async () => {
    const dir = makeTempDir('series-cap');
    const analytics = await bootAnalytics(dir, { sampleIntervalSec: 60 });
    const points = 250; // > 240 so the cap must kick in
    let prevEquity = 10_000;
    for (let index = points - 1; index >= 0; index -= 1) {
      const atMs = NOW - index * 60 * 1000;
      prevEquity += 1;
      analytics.record({ nowMs: atMs, accountEquityUsd: prevEquity });
    }
    const fills = [
      ledgerFill({ atMs: NOW - 3 * HOUR, realizedPlUsd: 1 }),
      ledgerFill({ atMs: NOW - 2 * HOUR, realizedPlUsd: 1 }),
      ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: 1 }),
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: prevEquity }, fills });
    for (const key of ANALYTICS_PERIODS) {
      const series = view.series[key];
      assert.ok(series.length <= 240, `${key} series capped (${series.length})`);
      const times = series.map((point) => point.atMs);
      assert.deepEqual(times, [...times].sort((a, b) => a - b), `${key} series sorted`);
      const transactions = series.map((point) => point.transactions);
      assert.deepEqual(transactions, [...transactions].sort((a, b) => a - b), 'transactions are cumulative');
    }
    assert.equal(view.series.today.length, 240);
    assert.equal(view.series.today[view.series.today.length - 1].equityUsd, prevEquity);
    const first = view.series.today[0];
    assert.equal(first.atMs, NOW - (points - 1) * 60 * 1000);
    for (const point of view.series.today) {
      assert.equal(typeof point.at, 'string');
      assert.equal(typeof point.pnlUsd, 'number');
      assert.equal(typeof point.pnlPct, 'number');
      assert.equal(typeof point.transactions, 'number');
    }
    await analytics.flush();
  });

  it('anchors the series at the period start and appends the current equity as the last point', async () => {
    const dir = makeTempDir('series-anchor');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
    analytics.record({ nowMs: TODAY_START + 30 * 60 * 1000, accountEquityUsd: 9950 });
    const fills = [
      ledgerFill({ atMs: TODAY_START, realizedPlUsd: -20 }),
      ledgerFill({ atMs: NOW - HOUR, realizedPlUsd: 50 }),
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 10_250 }, fills });
    const series = view.series.today;
    assert.equal(series.length, 3);
    assert.equal(series[0].atMs, TODAY_START, 'synthetic anchor at the period start');
    assert.equal(series[0].equityUsd, 10_000);
    assert.equal(series[0].pnlUsd, 0);
    assert.equal(series[0].pnlPct, 0);
    assert.equal(series[0].transactions, 1, 'the fill exactly at the start belongs to the period');
    assert.equal(series[1].pnlUsd, -50);
    assert.equal(series[1].pnlPct, -0.005);
    assert.equal(series[2].atMs, NOW, 'terminal point carries the current equity');
    assert.equal(series[2].equityUsd, 10_250);
    assert.equal(series[2].pnlUsd, 250);
    assert.equal(series[2].pnlPct, 0.025);
    assert.equal(series[2].transactions, 2);
    await analytics.flush();
  });

  it('computes max drawdown from the period equity series', async () => {
    const dir = makeTempDir('drawdown');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START + HOUR, accountEquityUsd: 10_000 });
    analytics.record({ nowMs: TODAY_START + 2 * HOUR, accountEquityUsd: 12_000 });
    analytics.record({ nowMs: TODAY_START + 3 * HOUR, accountEquityUsd: 9000 });
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 9500 } });
    assert.equal(view.periods.today.maxDrawdownPct, 0.25, '12000 -> 9000 = 25%');
    assert.equal(view.metrics.maxDrawdown30dPct, 0.25);
    // Current drawdown vs the 30d peak is exposed as the optional metrics.drawdownPct.
    assert.equal(view.metrics.drawdownPct, 0.2083, '(12000 - 9500) / 12000');
    await analytics.flush();
  });
});

// ===========================================================================
// global metrics
// ===========================================================================

describe('analytics view(): metrics', () => {
  it('exposes cash/exposure/positions, capital utilization and the bot/fallback/stance diagnostics', async () => {
    const dir = makeTempDir('metrics');
    const analytics = await bootAnalytics(dir);
    const fills = seedPeriodFixture(analytics);
    const agents = [
      {
        id: 'a1', name: 'Alpha', status: 'alive', aggression: 'aggressive',
        tradingPnlUsd: 100, tradesCount: 3, capital: { contributedUsd: 6000 },
        positions: [{ marketValueUsd: 3000 }], spec: { fallback: false },
        policy: { stance: 'trade' },
      },
      {
        id: 'a2', name: 'Beta', status: 'alive', aggression: 'balanced',
        tradingPnlUsd: -20, tradesCount: 2, capital: { contributedUsd: 4000 },
        positions: [{ marketValueUsd: -1000 }], spec: { fallback: true },
        policy: { policy: { stance: 'cautious' } }, // alternate bot-agent status shape
      },
      {
        id: 'a3', name: 'Gamma', status: 'alive', aggression: 'conservative',
        tradingPnlUsd: 0, tradesCount: 0, capital: { contributedUsd: 0 },
        positions: [], policy: null,
      },
      {
        id: 'a4', name: 'Dead', status: 'dead', aggression: 'aggressive',
        tradingPnlUsd: 999, tradesCount: 5, capital: { contributedUsd: 1000 },
      },
    ];
    const view = analytics.view({
      nowMs: NOW,
      current: {
        equityUsd: 10_250,
        cashUsd: 4000,
        grossExposureUsd: 6000,
        positions: 4,
        tradingPnlUsd: 250,
        capitalUsd: 10_000,
      },
      fills,
      agents,
    });

    const metrics = view.metrics;
    assert.equal(metrics.cashUsd, 4000);
    assert.equal(metrics.grossExposureUsd, 6000);
    assert.equal(metrics.netExposureUsd, 2000, 'fallback net exposure from alive agents positions');
    assert.equal(metrics.positionCount, 4);
    assert.equal(metrics.capitalUtilizationPct, 0.6, '6000 gross / 10000 capital');
    assert.equal(metrics.drawdownPct, 0);
    assert.equal(metrics.activeBots7d, 2, 'a1 and a2 traded in the last 7d');
    assert.equal(metrics.idleBots, 1, 'a3 is alive but did not trade');
    assert.equal(metrics.fallbackSpecs, 1, 'a2 runs a fallback spec');
    assert.deepEqual(metrics.policyStances, { trade: 1, cautious: 1, stand_down: 0, missing: 1 });
    assert.equal(metrics.transactions30d, 5);
    assert.equal(metrics.wins, 2);
    assert.equal(metrics.losses, 2);
    assert.equal(metrics.winRate30d, 0.5);
    assert.equal(metrics.profitFactor30d, 2.4);
    assert.equal(metrics.avgTradePnl30d, 8.75);
    assert.equal(metrics.maxDrawdown30dPct, 0.005);

    // Best/worst: dead bots are not ranked; worst first in worstAgents.
    assert.deepEqual(view.bestAgents.map((row) => row.agentId), ['a1', 'a3', 'a2']);
    assert.deepEqual(view.worstAgents.map((row) => row.agentId), ['a2', 'a3', 'a1']);
    assert.equal(view.bestAgents[0].name, 'Alpha');
    assert.equal(view.bestAgents[0].pnlUsd, 100);
    assert.equal(view.bestAgents[0].transactions, 3);
    assert.ok(!view.bestAgents.some((row) => row.agentId === 'a4'));
    await analytics.flush();
  });

  it('builds dailyPnl7d/dailyPnl30d with UTC dates, equity delta and per-day transactions', async () => {
    const dir = makeTempDir('daily');
    const analytics = await bootAnalytics(dir);
    const day1 = TODAY_START - 2 * DAY; // 2026-12-04
    const day2 = TODAY_START - DAY; // 2026-12-05
    analytics.record({ nowMs: day1 + 10 * HOUR, accountEquityUsd: 10_000 });
    analytics.record({ nowMs: day2 + 10 * HOUR, accountEquityUsd: 10_100 });
    analytics.record({ nowMs: TODAY_START + 10 * HOUR, accountEquityUsd: 10_200 });
    const fills = [
      ledgerFill({ atMs: day1 + 11 * HOUR }),
      ledgerFill({ atMs: day2 + 11 * HOUR }),
      ledgerFill({ atMs: day2 + 12 * HOUR }),
      ledgerFill({ atMs: TODAY_START + 11 * HOUR }),
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 10_250 }, fills });
    const daily7 = view.metrics.dailyPnl7d;
    const daily30 = view.metrics.dailyPnl30d;
    assert.equal(daily7.length, 7);
    assert.equal(daily30.length, 30);
    assert.deepEqual(daily7, daily30.slice(-7));
    assert.equal(daily7[daily7.length - 1].date, '2026-12-06');
    assert.equal(daily7[daily7.length - 1].pnlUsd, 150, '10100 -> current 10250');
    assert.equal(daily7[daily7.length - 1].transactions, 1);
    assert.equal(daily7[daily7.length - 2].date, '2026-12-05');
    assert.equal(daily7[daily7.length - 2].pnlUsd, 100, '10000 -> 10100');
    assert.equal(daily7[daily7.length - 2].transactions, 2);
    assert.equal(daily7[daily7.length - 3].date, '2026-12-04');
    assert.equal(daily7[daily7.length - 3].pnlUsd, 0, 'first day of history has no measured start');
    assert.equal(daily7[daily7.length - 3].transactions, 1);
    for (const row of daily30) {
      assert.match(row.date, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(typeof row.pnlUsd, 'number');
      assert.equal(typeof row.transactions, 'number');
    }
    // Sharpe/volatility are annualized fractions and must be finite for a multi-day series.
    assert.equal(typeof view.metrics.sharpe30d, 'number');
    assert.equal(typeof view.metrics.volatilityPct30d, 'number');
    assert.ok(Number.isFinite(view.metrics.sharpe30d));
    assert.ok(view.metrics.volatilityPct30d >= 0);
    await analytics.flush();
  });

  it('computes cohort comparison (aggressive/balanced/conservative) from the alive roster', async () => {
    const dir = makeTempDir('cohort');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 10_000 });
    const fills = [
      ledgerFill({ agentId: 'a1', atMs: NOW - 3 * HOUR, realizedPlUsd: 30 }),
      ledgerFill({ agentId: 'a1', atMs: NOW - 2 * HOUR, realizedPlUsd: -10 }),
      ledgerFill({ agentId: 'a2', atMs: NOW - HOUR, realizedPlUsd: 5 }),
    ];
    const agents = [
      { id: 'a1', name: 'A', status: 'alive', aggression: 'aggressive', tradingPnlUsd: 60, tradesCount: 2, capital: { contributedUsd: 3000 } },
      { id: 'a2', name: 'B', status: 'alive', aggression: 'balanced', tradingPnlUsd: 10, tradesCount: 1, capital: { contributedUsd: 1000 } },
      { id: 'a3', name: 'C', status: 'alive', aggression: 'conservative', tradingPnlUsd: -5, tradesCount: 0, capital: { contributedUsd: 500 } },
    ];
    const view = analytics.view({ nowMs: NOW, current: { equityUsd: 10_000 }, fills, agents });
    assert.deepEqual(view.metrics.cohort, {
      aggressive: { bots: 1, tradingPnlUsd: 60, returnPct: 0.02, transactions: 2, winRate: 0.5, avgReturnPct: 0.02 },
      balanced: { bots: 1, tradingPnlUsd: 10, returnPct: 0.01, transactions: 1, winRate: 1, avgReturnPct: 0.01 },
      conservative: { bots: 1, tradingPnlUsd: -5, returnPct: -0.01, transactions: 0, winRate: null, avgReturnPct: -0.01 },
    });
    await analytics.flush();
  });

  it('falls back to agent exposure/position data when the current view lacks it', async () => {
    const dir = makeTempDir('exposure-fallback');
    const analytics = await bootAnalytics(dir);
    const agents = [
      { id: 'a1', name: 'A', status: 'alive', aggression: 'balanced', positions: [{ marketValueUsd: 1500 }, { marketValueUsd: -500 }], capital: { contributedUsd: 1000 } },
      { id: 'a2', name: 'B', status: 'alive', aggression: 'conservative', positions: [{ marketValueUsd: 200 }], capital: { contributedUsd: 500 } },
    ];
    const view = analytics.view({ nowMs: NOW, agents });
    assert.equal(view.metrics.grossExposureUsd, 2200);
    assert.equal(view.metrics.netExposureUsd, 1200);
    assert.equal(view.metrics.positionCount, 3);
    assert.equal(view.metrics.capitalUtilizationPct, 1.4667, '2200 / 1500 agent capital');
    assert.equal(view.metrics.cashUsd, null, 'account cash is not fabricated from agent cash');
    await analytics.flush();
  });

  it('accepts a current account nested under `account` and derives a null-ratio-free view', async () => {
    const dir = makeTempDir('nested-current');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: TODAY_START - HOUR, accountEquityUsd: 2000 });
    const view = analytics.view({
      nowMs: NOW,
      current: { account: { equityUsd: 2100, cashUsd: 800, buyingPowerUsd: 3200 }, tradingPnlUsd: 100 },
    });
    assert.equal(view.current.equityUsd, 2100);
    assert.equal(view.current.cashUsd, 800);
    assert.equal(view.current.tradingPnlUsd, 100);
    assert.equal(view.periods.today.pnlUsd, 100);
    await analytics.flush();
  });
});

// ===========================================================================
// persistence round-trip
// ===========================================================================

describe('analytics persistence', () => {
  it('round-trips the version-1 state file and keeps recording samples after reload', async () => {
    const dir = makeTempDir('roundtrip');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000, tradingPnlUsd: 12, capitalUsd: 9000, fillsCount: 1, ordersCount: 1, positions: 2, grossExposureUsd: 3000 });
    analytics.record({ nowMs: NOW + 300 * 1000, accountEquityUsd: 10_050 });
    analytics.record({ nowMs: NOW + 600 * 1000, accountEquityUsd: 10_100 });
    await analytics.flush();
    const before = analytics.getState();

    const raw = readAnalyticsFile(analytics);
    assert.equal(raw.version, 1);
    assert.equal(raw.source, 'live');
    assert.equal(raw.points.length, 3);
    assert.equal(raw.points[0].tradingPnlUsd, 12);
    assert.equal(raw.points[0].capitalUsd, 9000);
    assert.equal(raw.points[0].fillsCount, 1);
    assert.equal(raw.points[0].ordersCount, 1);
    assert.equal(raw.points[0].positions, 2);
    assert.equal(raw.points[0].grossExposureUsd, 3000);

    const reloaded = makeAnalytics(dir);
    const state = await reloaded.load({
      traceFile: path.join(dir, 'does-not-exist.jsonl'),
      nowMs: NOW + 600 * 1000,
    });
    assert.deepEqual(state, before);
    assert.deepEqual(reloaded.getState(), before);
    assert.equal(reloaded.path, analytics.path);
    assert.equal(state.updatedAt, new Date(NOW + 600 * 1000).toISOString());
    assert.equal(reloaded.stats().savesStarted, 0, 'loading persisted points does not rewrite the file');

    // Recording after reload appends and persists again (throttle measured from the file time).
    reloaded.record({ nowMs: NOW + 900 * 1000, accountEquityUsd: 10_150 });
    assert.equal(reloaded.stats().savesStarted, 1);
    reloaded.record({ nowMs: NOW + 1_000 * 1000, accountEquityUsd: 10_175 });
    assert.equal(reloaded.stats().savesStarted, 1, 'inside the interval after reload');
    await reloaded.flush();
    const after = readAnalyticsFile(reloaded);
    assert.equal(after.points.length, 4);
    assert.equal(after.points[3].equityUsd, 10_150);
  });

  it('a corrupted state file degrades to the trace/empty bootstrap instead of throwing', async () => {
    const dir = makeTempDir('corrupt-reload');
    const first = await bootAnalytics(dir);
    first.record({ nowMs: NOW, accountEquityUsd: 1000 });
    await first.flush();
    fs.writeFileSync(path.join(dir, 'analytics.json'), '{broken');
    const reloaded = makeAnalytics(dir);
    const state = await reloaded.load({ traceFile: path.join(dir, 'none.jsonl'), nowMs: NOW });
    assert.equal(state.source, 'empty');
    assert.deepEqual(state.points, []);
    assert.doesNotThrow(() => reloaded.view({ nowMs: NOW }));
    await reloaded.flush();
  });
});

// ===========================================================================
// determinism / purity / no secrets
// ===========================================================================

describe('analytics purity', () => {
  it('is deterministic for the same inputs and does not mutate its arguments', async () => {
    const dir = makeTempDir('deterministic');
    const analytics = await bootAnalytics(dir);
    const fills = seedPeriodFixture(analytics);
    const agents = [
      { id: 'a1', name: 'Alpha', status: 'alive', aggression: 'aggressive', tradingPnlUsd: 10, tradesCount: 1, capital: { contributedUsd: 500 }, positions: [], policy: { stance: 'trade' } },
    ];
    const current = { equityUsd: 10_250, cashUsd: 1, grossExposureUsd: 2, positions: 1, tradingPnlUsd: 250, capitalUsd: 10_000 };
    const fillsBefore = JSON.parse(JSON.stringify(fills));
    const agentsBefore = JSON.parse(JSON.stringify(agents));
    const currentBefore = JSON.parse(JSON.stringify(current));
    const first = JSON.stringify(analytics.view({ nowMs: NOW, current, fills, agents }));
    const second = JSON.stringify(analytics.view({ nowMs: NOW, current, fills, agents }));
    assert.equal(first, second, 'view() is a pure function of its inputs + history');
    assert.deepEqual(fills, fillsBefore);
    assert.deepEqual(agents, agentsBefore);
    assert.deepEqual(current, currentBefore);
    await analytics.flush();
  });

  it('exposes no secrets or credential-looking fields in the view', async () => {
    const dir = makeTempDir('secrets');
    const analytics = await bootAnalytics(dir);
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    const serialized = JSON.stringify(analytics.view({ nowMs: NOW, current: { equityUsd: 10_000 } }));
    assert.ok(!/(api[_-]?key|apiKey|secret|password|passphrase|credential|authorization)/i.test(serialized));
    await analytics.flush();
  });

  it('view() uses the injected clock when nowMs is omitted', async () => {
    const dir = makeTempDir('clock-view');
    const clock = makeClock();
    const analytics = makeAnalytics(dir, { clock });
    await analytics.load({ nowMs: NOW });
    analytics.record({ nowMs: NOW, accountEquityUsd: 10_000 });
    clock.set(NOW + 5 * 60 * 1000);
    const view = analytics.view();
    assert.equal(view.generatedAt, new Date(NOW + 5 * 60 * 1000).toISOString());
    assert.equal(view.staleSeconds, 300);
    await analytics.flush();
  });
});
