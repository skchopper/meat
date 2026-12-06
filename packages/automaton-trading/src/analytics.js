/**
 * analytics.js — MEAT v3.6 performance analytics backend.
 *
 * Contract: docs/PERFORMANCE-ANALYTICS.md §1-§2 (owned by the Lead; this module is owned by
 * analytics-core). Dependency-free, deterministic, no network and no secrets: every time value
 * comes from the injected clock / an explicit `nowMs`, and every number is derived from the
 * arguments or from the persisted analytics state.
 *
 * FAIR DEFINITIONS (docs/PERFORMANCE-ANALYTICS.md §1)
 *   - Period P&L = broker ACCOUNT EQUITY at period end − account equity at period start.
 *     The broker account is unaffected by virtual reward/aggressive capital transfers, so this is
 *     the fair account-level trading P&L (realized + unrealized − costs). Ledger `tradingPnlUsd`
 *     and reward capital are never used for the period number.
 *   - P&L % = pnlUsd / startEquityUsd as a FRACTION (0.0157 = +1.57%). `null` when the start
 *     equity is not a positive number (division would not be meaningful).
 *   - Transactions = ledger fill events (buys + sells, option legs included) whose `atMs` falls in
 *     [periodStart, now]. Missing `side`/`agentId` are tolerated: they still count as transactions,
 *     they just cannot be attributed to a buy/sell split or to an agent.
 *   - Today starts at 00:00 UTC of the current UTC date; 48H/7D/30D are rolling last N×24h.
 *   - Partial: when the history has no stored point at/before the period start, the earliest
 *     available point is used and `partial:true` (`startAtSource:'earliest'`). With no history at
 *     all the start equity is the current equity (`startAtSource:'now'`) and P&L is 0.
 *   - Stale: when the newest stored point is older than the configured grace window
 *     (default max(2x sample interval, 2x engine cycle)) expose `staleSeconds`/`stale:true`.
 *   - Win/loss classification uses the ledger fill `realizedPlUsd`: > 0 win, < 0 loss, === 0
 *     breakeven (entries and flat closes). winRate = wins / (wins + losses) — null when there are
 *     no decided trades. profitFactor = grossProfit / |grossLoss| over decided trades; null when
 *     there are no losses (0 or infinite: not representable) or no decided trades.
 *     avgTradePnlUsd = net realized / decided trades; null when there are no decided trades.
 *
 * STATE FILE (stateDir/analytics.json, version 1)
 *   { version:1, createdAt, updatedAt, source,
 *     points:[{atMs, at, equityUsd, tradingPnlUsd, capitalUsd,
 *              fillsCount, ordersCount, positions, grossExposureUsd}] }
 *   Points are sorted, deduped, pruned to 30d + 1h and sampled at `analytics.sampleIntervalSec`
 *   (default 300s). The newest point may be updated in place between samples; the file is written
 *   at most once per sample interval (first record persists immediately).
 *
 * BOOTSTRAP
 *   `load()` prefers persisted points. Otherwise it streams `<stateDir>/traces.jsonl`, parses each
 *   line, keeps rows with `at`/`account.equityUsd` from the last 30 days, downsamples each trace row
 *   to the last row per sample bucket, and persists. A missing/corrupt/empty trace yields an empty
 *   history (the view then marks every period partial) — it never throws for bad input.
 *
 * Determinism/purity: the module never reads process.env, credentials, or the wall clock when
 * `nowMs` is provided; `view()` is a pure function of its arguments plus the in-memory history.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { AutomatonError } from './contracts.js';import {
  DAY_MS,
  HOUR_MS,
  SYSTEM_CLOCK,
  fileExists,
  readJson,
  round2,
  round4,
  writeJsonAtomic,
} from './util.js';

// ---------------------------------------------------------------------------
// public constants / internal limits
// ---------------------------------------------------------------------------

/** The four operator-facing periods, in display order. */
export const ANALYTICS_PERIODS = Object.freeze(['today', '48h', '7d', '30d']);

const ANALYTICS_VERSION = 1;
const DEFAULT_SAMPLE_INTERVAL_SEC = 300;
const MIN_SAMPLE_INTERVAL_SEC = 5;
const MAX_SAMPLE_INTERVAL_SEC = 86_400;
const HISTORY_WINDOW_MS = 30 * DAY_MS;
const HISTORY_PRUNE_MS = HISTORY_WINDOW_MS + HOUR_MS;
const SERIES_MAX_POINTS = 240;
/** Hard memory guard for pathological sample intervals while streaming a huge trace file. */
const MAX_TRACE_BUCKETS = 250_000;
const DEFAULT_CYCLE_INTERVAL_SEC = 300;
const STALE_CYCLE_MULTIPLIER = 2;
const STALE_SAMPLE_MULTIPLIER = 2;

const PERIOD_LABELS = Object.freeze({
  today: 'Today',
  '48h': '48H',
  '7d': '7D',
  '30d': '30D',
});

/** Rolling period length in ms (`today` is not rolling: it starts at 00:00 UTC). */
const PERIOD_LENGTH_MS = Object.freeze({
  '48h': 48 * HOUR_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
});

const AGGRESSION_NAMES = Object.freeze(['aggressive', 'balanced', 'conservative']);
const STANCE_NAMES = Object.freeze(['trade', 'cautious', 'stand_down']);

// ---------------------------------------------------------------------------
// tiny deterministic helpers (no wall clock, no randomness)
// ---------------------------------------------------------------------------

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Finite number or null (tolerates numeric strings; "" / null / NaN are null). */
function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

const round2OrNull = (value) => {
  const numeric = num(value);
  return numeric === null ? null : round2(numeric);
};

const round4OrNull = (value) => {
  const numeric = num(value);
  return numeric === null ? null : round4(numeric);
};

/** Accept an ISO string, epoch-ms number, or Date and return epoch ms (or null). */
function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? ms : null;
}

const iso = (ms) => new Date(ms).toISOString();

function utcDayStartMs(ms) {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** UTC calendar day key "YYYY-MM-DD". */
const utcDayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Fraction (not percent) of numerator / denominator when the denominator is positive. */
function fraction(numerator, denominator) {
  const top = num(numerator);
  const bottom = num(denominator);
  if (top === null || bottom === null || !(bottom > 0)) return null;
  return round4(top / bottom);
}

/** Normalise a positions field (array | object map | count) to a count, or null. */
function countPositions(positions) {
  if (positions === null || positions === undefined) return null;
  if (Array.isArray(positions)) return positions.length;
  if (isPlainObject(positions)) return Object.keys(positions).length;
  const numeric = num(positions);
  return numeric === null ? null : Math.max(0, Math.trunc(numeric));
}

// ---------------------------------------------------------------------------
// binary-search helpers over ascending arrays / point lists
// ---------------------------------------------------------------------------

/** Index of the last item with atMs <= atMs (points sorted ascending); -1 if none. */
function lastIndexAtOrBefore(items, atMs) {
  let low = 0;
  let high = items.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (items[mid].atMs <= atMs) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

/** First item with atMs >= atMs (points sorted ascending), or null. */
function firstItemAtOrAfter(items, atMs) {
  let low = 0;
  let high = items.length - 1;
  let answer = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (items[mid].atMs >= atMs) {
      answer = items[mid];
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return answer;
}

/** Number of ascending numeric times <= atMs. */
function countTimesAtOrBefore(times, atMs) {
  let low = 0;
  let high = times.length - 1;
  let answer = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (times[mid] <= atMs) {
      answer = mid + 1;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

/** Number of ascending numeric times < atMs. */
function countTimesBefore(times, atMs) {
  let low = 0;
  let high = times.length - 1;
  let answer = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (times[mid] < atMs) {
      answer = mid + 1;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

// ---------------------------------------------------------------------------
// normalisation: points, fills, agents, current
// ---------------------------------------------------------------------------

/** Normalise one persisted/bootstrap point; null when it cannot carry an equity value. */
function normalisePoint(raw) {
  if (!isPlainObject(raw)) return null;
  const atMs = num(raw.atMs) ?? toMs(raw.at);
  if (atMs === null) return null;
  const equityUsd = num(raw.equityUsd);
  if (equityUsd === null) return null;
  return {
    atMs,
    at: iso(atMs),
    equityUsd: round2(equityUsd),
    tradingPnlUsd: round2OrNull(raw.tradingPnlUsd),
    capitalUsd: round2OrNull(raw.capitalUsd),
    fillsCount: num(raw.fillsCount) === null ? null : Math.max(0, Math.trunc(num(raw.fillsCount))),
    ordersCount: num(raw.ordersCount) === null ? null : Math.max(0, Math.trunc(num(raw.ordersCount))),
    positions: countPositions(raw.positions),
    grossExposureUsd: round2OrNull(raw.grossExposureUsd),
  };
}

/** Sort ascending by atMs and dedupe exact duplicate instants (last one wins). */
function sortedDedupedPoints(points) {
  const sorted = [...points].sort((left, right) => left.atMs - right.atMs);
  const out = [];
  for (const point of sorted) {
    if (out.length > 0 && point.atMs === out[out.length - 1].atMs) out[out.length - 1] = point;
    else out.push(point);
  }
  return out;
}

function normalisePoints(rawPoints) {
  const points = [];
  for (const raw of Array.isArray(rawPoints) ? rawPoints : []) {
    const point = normalisePoint(raw);
    if (point !== null) points.push(point);
  }
  return sortedDedupedPoints(points);
}

function prunePointsTo(points, nowMs) {
  const cutoff = nowMs - HISTORY_PRUNE_MS;
  return points.filter((point) => point.atMs >= cutoff);
}

/** Accept an array (or `{fills:[...]}`) and normalise each ledger-history fill. */
function normaliseFills(fills) {
  const source = Array.isArray(fills)
    ? fills
    : isPlainObject(fills) && Array.isArray(fills.fills)
      ? fills.fills
      : [];
  const out = [];
  for (const raw of source) {
    if (!isPlainObject(raw)) continue;
    const atMs = num(raw.atMs)
      ?? toMs(raw.atMs)
      ?? toMs(raw.at)
      ?? toMs(raw.filledAt)
      ?? toMs(raw.time);
    if (atMs === null) continue; // a fill without a time cannot be attributed to a period
    const sideRaw = String(raw.side ?? raw.direction ?? '').trim().toLowerCase();
    const side = sideRaw === 'buy' || sideRaw === 'sell' ? sideRaw : null;
    const agentId = typeof raw.agentId === 'string' && raw.agentId !== ''
      ? raw.agentId
      : typeof raw.agent_id === 'string' && raw.agent_id !== ''
        ? raw.agent_id
        : isPlainObject(raw.agent) && typeof raw.agent.id === 'string'
          ? raw.agent.id
          : null;
    const qty = num(raw.qty) ?? num(raw.qtySigned);
    const priceUsd = num(raw.priceUsd ?? raw.price);
    const multiplier = num(raw.multiplier ?? raw.option?.multiplier);
    const explicitNotional = num(raw.notionalUsd ?? raw.notional);
    let notionalUsd = explicitNotional === null ? null : Math.abs(explicitNotional);
    if (notionalUsd === null && qty !== null && priceUsd !== null) {
      notionalUsd = Math.abs(qty * priceUsd * (multiplier ?? 1));
    }
    const realizedPlUsd = num(raw.realizedPlUsd ?? raw.realizedPnlUsd ?? raw.realizedUsd ?? 0) ?? 0;
    out.push({
      atMs,
      agentId,
      symbol: typeof raw.symbol === 'string' ? raw.symbol : null,
      side,
      qty,
      priceUsd,
      notionalUsd,
      realizedPlUsd,
    });
  }
  return out;
}

/** Normalise the `agents` input used for names, cohort, stances and best/worst. */
function normaliseAgents(agents) {
  const source = Array.isArray(agents)
    ? agents
    : isPlainObject(agents) && Array.isArray(agents.agents)
      ? agents.agents
      : [];
  return source.filter((agent) => isPlainObject(agent));
}

const agentIdOf = (agent) => (
  typeof agent?.id === 'string' && agent.id !== ''
    ? agent.id
    : typeof agent?.agentId === 'string' && agent.agentId !== ''
      ? agent.agentId
      : null
);

const agentNameOf = (agent) => (
  typeof agent?.name === 'string' && agent.name !== ''
    ? agent.name
    : agentIdOf(agent) ?? 'unknown'
);

/** 'dead' only when explicitly dead; everything else counts as alive-ish for the roster. */
function agentStatusOf(agent) {
  const status = String(agent?.status ?? agent?.state ?? '').trim().toLowerCase();
  if (status === 'dead') return 'dead';
  if (status === 'condemned') return 'condemned';
  if (status === 'alive') return 'alive';
  return agent?.alive === false ? 'dead' : 'alive';
}

const isAliveAgent = (agent) => agentStatusOf(agent) !== 'dead';

function agentTradingPnlOf(agent) {
  return num(agent?.tradingPnlUsd ?? agent?.tradingPlUsd ?? agent?.pnl?.tradingUsd);
}

function agentCapitalOf(agent) {
  return num(
    agent?.capital?.contributedUsd
    ?? agent?.capitalContributionsUsd
    ?? agent?.capitalUsd
    ?? agent?.capital?.baseUsd,
  ) ?? 0;
}

function agentTradesOf(agent) {
  return num(agent?.tradesCount ?? agent?.trades ?? agent?.activity?.trades) ?? 0;
}

function agentAggressionOf(agent) {
  const raw = String(
    agent?.aggression
    ?? agent?.aggressionProfile?.name
    ?? agent?.genome?.aggression
    ?? '',
  ).trim().toLowerCase();
  return AGGRESSION_NAMES.includes(raw) ? raw : 'balanced';
}

/** Policy stance of a bot: bot-agent.status() flattens when a policy exists, so accept both. */
function agentStanceOf(agent) {
  const policy = agent?.policy;
  const raw = policy && typeof policy === 'object'
    ? policy.stance ?? (policy.policy && typeof policy.policy === 'object' ? policy.policy.stance : null)
    : agent?.stance;
  const stance = String(raw ?? '').trim().toLowerCase();
  return STANCE_NAMES.includes(stance) ? stance : 'missing';
}

/** True when the bot is currently running any fallback spec (v3.5 opportunistic fallback). */
function agentUsesFallbackSpec(agent) {
  if (agent?.fallbackSpec === true) return true;
  if (isPlainObject(agent?.spec) && agent.spec.fallback === true) return true;
  if (Array.isArray(agent?.specs) && agent.specs.some((spec) => isPlainObject(spec) && spec.fallback === true)) return true;
  return false;
}

/** Position rows of an agent (array or symbol map), or null when unknown. */
function agentPositionViews(agent) {
  if (Array.isArray(agent?.positions)) return agent.positions;
  if (isPlainObject(agent?.positions)) return Object.values(agent.positions);
  return null;
}

function agentGrossExposureOf(agent) {
  const direct = num(agent?.grossExposureUsd);
  if (direct !== null) return Math.abs(direct);
  const positions = agentPositionViews(agent);
  if (positions === null) return null;
  let total = 0;
  for (const position of positions) {
    const marketValue = num(position?.marketValueUsd);
    if (marketValue !== null) total += Math.abs(marketValue);
  }
  return total;
}

function agentNetExposureOf(agent) {
  const direct = num(agent?.netExposureUsd);
  if (direct !== null) return direct;
  const positions = agentPositionViews(agent);
  if (positions === null) return null;
  let total = 0;
  for (const position of positions) {
    const marketValue = num(position?.marketValueUsd);
    if (marketValue !== null) total += marketValue;
  }
  return total;
}

/** Decode the `current` account view (flat, or nested under `account`). */
function decodeCurrent(raw) {
  const source = isPlainObject(raw)
    ? isPlainObject(raw.account)
      ? { ...raw.account, ...raw }
      : raw
    : {};
  const gross = num(source.grossExposureUsd ?? source.grossExposure);
  return {
    equityUsd: num(source.equityUsd ?? source.accountEquityUsd ?? source.portfolioValueUsd),
    cashUsd: num(source.cashUsd ?? source.cash),
    grossExposureUsd: gross === null ? null : Math.abs(gross),
    netExposureUsd: num(source.netExposureUsd ?? source.netExposure),
    positionCount: countPositions(source.positions ?? source.positionCount),
    tradingPnlUsd: num(source.tradingPnlUsd ?? source.tradingPlUsd),
    capitalUsd: num(source.capitalUsd ?? source.capitalContributionsUsd),
  };
}

// ---------------------------------------------------------------------------
// aggregation helpers
// ---------------------------------------------------------------------------

/**
 * Realized-fill statistics for one slice of fills.
 * @param {Array<{realizedPlUsd:number}>} fills
 */
function realizedStats(fills) {
  let wins = 0;
  let losses = 0;
  let breakeven = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  for (const fill of fills) {
    const pnl = num(fill.realizedPlUsd) ?? 0;
    if (pnl > 0) {
      wins += 1;
      grossProfit += pnl;
    } else if (pnl < 0) {
      losses += 1;
      grossLoss += -pnl;
    } else {
      breakeven += 1;
    }
  }
  const decided = wins + losses;
  return {
    wins,
    losses,
    breakeven,
    winRate: decided > 0 ? round4(wins / decided) : null,
    profitFactor: grossLoss > 0 ? round4(grossProfit / grossLoss) : null,
    profitFactorInfinite: grossLoss === 0 && grossProfit > 0,
    avgTradePnlUsd: decided > 0 ? round2((grossProfit - grossLoss) / decided) : null,
  };
}

/** Downsample a series to at most `cap` points (first and last preserved, uniform stride). */
function capSeries(points, cap = SERIES_MAX_POINTS) {
  if (points.length <= cap) return points;
  const out = [points[0]];
  const step = (points.length - 1) / (cap - 1);
  let lastIndex = 0;
  for (let index = 1; index < cap - 1; index += 1) {
    const candidate = Math.round(index * step);
    if (candidate <= lastIndex || candidate >= points.length - 1) continue;
    out.push(points[candidate]);
    lastIndex = candidate;
  }
  out.push(points[points.length - 1]);
  return out.slice(0, cap);
}

/** Maximum peak-to-trough drawdown of an equity series as a fraction (0.25 = 25%). */
function maxDrawdownOfSeries(points) {
  let peak = -Infinity;
  let worst = 0;
  for (const point of points) {
    const equity = num(point.equityUsd);
    if (equity === null) continue;
    if (equity > peak) peak = equity;
    if (peak > 0 && Number.isFinite(peak)) {
      const drawdown = (peak - equity) / peak;
      if (drawdown > worst) worst = drawdown;
    }
  }
  return round4(Math.max(0, worst));
}

/**
 * Daily UTC P&L rows derived from the stored equity series (carry-forward between days) plus
 * per-day transaction counts from fills.
 * @param {Array<object>} history points with atMs <= now
 * @param {Array<object>} fills normalised fills
 * @param {number} nowMs
 * @param {number|null} currentEquityUsd end equity for today (broker account current)
 * @param {number} days number of UTC days ending today (inclusive)
 * @returns {{ rows: Array<{date:string,pnlUsd:number,transactions:number}>, returns: number[] }}
 */
function dailyPnl(history, fills, nowMs, currentEquityUsd, days) {
  const todayStartMs = utcDayStartMs(nowMs);
  const dayStarts = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) dayStarts.push(todayStartMs - offset * DAY_MS);

  const transactionsByDay = new Map();
  for (const fill of fills) {
    const key = utcDayKey(fill.atMs);
    transactionsByDay.set(key, (transactionsByDay.get(key) ?? 0) + 1);
  }

  const rows = [];
  const returns = [];
  let previousEnd = null;
  const firstIndex = lastIndexAtOrBefore(history, dayStarts[0]);
  if (firstIndex >= 0) previousEnd = history[firstIndex].equityUsd;

  for (let index = 0; index < dayStarts.length; index += 1) {
    const dayStartMs = dayStarts[index];
    const isToday = index === dayStarts.length - 1;
    const dayEndMs = isToday ? nowMs : dayStartMs + DAY_MS - 1;
    let endEquity = null;
    const endIndex = lastIndexAtOrBefore(history, dayEndMs);
    if (endIndex >= 0) endEquity = history[endIndex].equityUsd;
    if (isToday && currentEquityUsd !== null) endEquity = currentEquityUsd;
    let startEquity = previousEnd;
    if (startEquity === null && endEquity !== null) {
      // History begins inside this UTC day: measure from the first available point of the day.
      const firstOfDay = firstItemAtOrAfter(history, dayStartMs);
      startEquity = firstOfDay ? firstOfDay.equityUsd : endEquity;
    }
    if (endEquity === null) endEquity = previousEnd;
    let pnlUsd = 0;
    if (startEquity !== null && endEquity !== null) {
      pnlUsd = round2(endEquity - startEquity);
      if (startEquity > 0) returns.push((endEquity - startEquity) / startEquity);
    }
    const date = utcDayKey(dayStartMs);
    rows.push({
      date,
      pnlUsd,
      transactions: transactionsByDay.get(date) ?? 0,
    });
    previousEnd = endEquity ?? previousEnd;
  }
  return { rows, returns };
}

/** Annualized Sharpe / volatility (fraction) from a list of daily return fractions. */
function sharpeVolatility(returns) {
  if (returns.length < 2) return { sharpe30d: null, volatilityPct30d: null };
  const mean = returns.reduce((total, value) => total + value, 0) / returns.length;
  let variance = 0;
  for (const value of returns) variance += (value - mean) ** 2;
  variance /= returns.length - 1;
  const deviation = Math.sqrt(variance);
  const annualizedVolatility = deviation * Math.sqrt(365);
  const sharpe = deviation > 0 ? (mean / deviation) * Math.sqrt(365) : null;
  return {
    sharpe30d: sharpe === null ? null : round4(sharpe),
    volatilityPct30d: round4(annualizedVolatility),
  };
}

/** Best/worst leaderboard rows from the agent roster (alive bots only). */
function rankAgents(agents) {
  const rows = [];
  for (const agent of agents) {
    if (!isAliveAgent(agent)) continue;
    const agentId = agentIdOf(agent);
    if (!agentId) continue;
    rows.push({
      agentId,
      name: agentNameOf(agent),
      pnlUsd: round2(agentTradingPnlOf(agent) ?? 0),
      transactions: Math.max(0, Math.trunc(agentTradesOf(agent))),
    });
  }
  rows.sort((left, right) => (
    right.pnlUsd - left.pnlUsd
    || left.name.localeCompare(right.name)
    || left.agentId.localeCompare(right.agentId)
  ));
  return {
    bestAgents: rows.slice(0, 3),
    worstAgents: rows.slice(-3).reverse(),
  };
}

/** Cohorts (aggressive/balanced/conservative) from the alive roster + 30d realized fills. */
function cohortMetrics(agents, fills30) {
  const cohorts = {
    aggressive: { bots: 0, tradingPnlUsd: 0, capitalUsd: 0, transactions: 0, wins: 0, losses: 0, returns: [] },
    balanced: { bots: 0, tradingPnlUsd: 0, capitalUsd: 0, transactions: 0, wins: 0, losses: 0, returns: [] },
    conservative: { bots: 0, tradingPnlUsd: 0, capitalUsd: 0, transactions: 0, wins: 0, losses: 0, returns: [] },
  };
  const cohortByAgent = new Map();
  for (const agent of agents) {
    if (!isAliveAgent(agent)) continue;
    const name = agentAggressionOf(agent);
    const cohort = cohorts[name];
    cohort.bots += 1;
    const pnl = agentTradingPnlOf(agent);
    const capital = agentCapitalOf(agent);
    cohort.tradingPnlUsd += pnl ?? 0;
    cohort.capitalUsd += capital;
    cohort.transactions += Math.max(0, Math.trunc(agentTradesOf(agent)));
    if (pnl !== null && capital > 0) cohort.returns.push(pnl / capital);
    const agentId = agentIdOf(agent);
    if (agentId) cohortByAgent.set(agentId, name);
  }
  for (const fill of fills30) {
    const name = fill.agentId ? cohortByAgent.get(fill.agentId) : null;
    if (!name) continue;
    if (fill.realizedPlUsd > 0) cohorts[name].wins += 1;
    else if (fill.realizedPlUsd < 0) cohorts[name].losses += 1;
  }
  const out = {};
  for (const name of AGGRESSION_NAMES) {
    const cohort = cohorts[name];
    out[name] = {
      bots: cohort.bots,
      tradingPnlUsd: round2(cohort.tradingPnlUsd),
      returnPct: cohort.capitalUsd > 0 ? round4(cohort.tradingPnlUsd / cohort.capitalUsd) : null,
      transactions: cohort.transactions,
      winRate: cohort.wins + cohort.losses > 0
        ? round4(cohort.wins / (cohort.wins + cohort.losses))
        : null,
      avgReturnPct: cohort.returns.length > 0
        ? round4(cohort.returns.reduce((total, value) => total + value, 0) / cohort.returns.length)
        : null,
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// serialisation helpers for the persisted state
// ---------------------------------------------------------------------------

function emptyState(nowMs) {
  const at = iso(nowMs);
  return { version: ANALYTICS_VERSION, createdAt: at, updatedAt: at, source: 'init', points: [] };
}

function stateForDisk(state) {
  return {
    version: ANALYTICS_VERSION,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    source: state.source,
    // Snapshot the point list now: later in-place record() updates replace point objects and must
    // not mutate a payload that is already queued for an async write.
    points: state.points.slice(),
  };
}

function cloneState(state) {
  return {
    version: state.version,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    source: state.source,
    points: state.points.map((point) => ({ ...point })),
  };
}

// ---------------------------------------------------------------------------
// createAnalytics
// ---------------------------------------------------------------------------

/**
 * @param {{ paths?: object, config?: object, clock?: { now: () => number } }} [options]
 *   `paths.stateDir` is required (or `config` providing `paths.stateDir`). `paths.analytics`
 *   and `paths.traces` override the derived file paths. `config.analytics.sampleIntervalSec`
 *   defaults to 300; `config.analytics.staleAfterSec` overrides the staleness grace window.
 */
export function createAnalytics({ paths, config, clock } = {}) {
  const explicitPaths = isPlainObject(paths) ? paths : {};
  const configStateDir = typeof config?.paths?.stateDir === 'string' && config.paths.stateDir !== ''
    ? config.paths.stateDir
    : null;
  const stateDir = typeof explicitPaths.stateDir === 'string' && explicitPaths.stateDir !== ''
    ? explicitPaths.stateDir
    : configStateDir;
  if (!stateDir) {
    throw new AutomatonError(
      'CONFIG_INVALID',
      'createAnalytics requires { paths: { stateDir } } or { config }',
      {},
    );
  }
  const analyticsFile = path.resolve(
    explicitPaths.analytics ?? path.join(stateDir, 'analytics.json'),
  );
  const defaultTraceFile = path.resolve(
    explicitPaths.traces ?? path.join(stateDir, 'traces.jsonl'),
  );
  const currentClock = clock ?? SYSTEM_CLOCK;

  const sampleIntervalSec = (() => {
    const raw = num(config?.analytics?.sampleIntervalSec);
    if (raw === null) return DEFAULT_SAMPLE_INTERVAL_SEC;
    return Math.min(
      MAX_SAMPLE_INTERVAL_SEC,
      Math.max(MIN_SAMPLE_INTERVAL_SEC, Math.round(raw)),
    );
  })();
  const sampleIntervalMs = sampleIntervalSec * 1000;
  const staleAfterMs = (() => {
    const raw = num(config?.analytics?.staleAfterSec);
    if (raw !== null) return Math.max(1, Math.round(raw * 1000));
    const cycleIntervalSec = num(config?.cycleIntervalSec) ?? DEFAULT_CYCLE_INTERVAL_SEC;
    return Math.max(
      STALE_SAMPLE_MULTIPLIER * sampleIntervalMs,
      STALE_CYCLE_MULTIPLIER * cycleIntervalSec * 1000,
    );
  })();

  // ---- in-memory state + save bookkeeping ---------------------------------
  let state = emptyState(currentClock.now());
  /** Epoch of the last scheduled/manual persist (drives the sample-interval throttle). */
  let lastPersistMs = null;
  let recordCount = 0;
  let savesStarted = 0;
  let savesCompleted = 0;
  let lastSaveAtMs = null;
  let lastSaveError = null;
  /** Serialised write queue so two record() calls cannot interleave file writes. */
  let saveChain = Promise.resolve();

  const resolveNow = (nowMs) => num(nowMs) ?? currentClock.now();

  async function writeNow() {
    savesStarted += 1;
    const payload = stateForDisk(state);
    const run = saveChain
      .then(async () => {
        await writeJsonAtomic(analyticsFile, payload);
        savesCompleted += 1;
        lastSaveAtMs = currentClock.now();
        lastSaveError = null;
        return analyticsFile;
      })
      .catch((error) => {
        lastSaveError = {
          code: error?.code ?? 'ERROR',
          message: String(error?.message ?? error).slice(0, 200),
        };
        throw error;
      });
    // Keep the queue alive after a failed write; flush()/record() must not chain a rejection.
    saveChain = run.catch(() => {});
    return run;
  }

  /** Persist immediately and reset the throttle window (contract `save()`). */
  function save() {
    // Never move the throttle window backwards when record() supplied a future nowMs and the
    // injected clock is behind it.
    lastPersistMs = Math.max(lastPersistMs ?? Number.NEGATIVE_INFINITY, resolveNow());
    return writeNow();
  }

  /** Wait for every queued write (additive convenience for tests/engine shutdown). */
  async function flush() {
    await saveChain;
  }

  /**
   * Additive diagnostics (not part of the UI contract): deterministic counters so the throttle
   * and persistence can be asserted without filesystem timing.
   */
  function stats() {
    return {
      records: recordCount,
      savesStarted,
      savesCompleted,
      lastPersistMs,
      lastSaveAtMs,
      lastSaveError,
      sampleIntervalSec,
    };
  }

  function getState() {
    return cloneState(state);
  }

  // ---- load ---------------------------------------------------------------
  /**
   * Bootstrap the history. Persisted points win; otherwise stream the trace file and persist the
   * downsampled points. Missing/corrupt/empty input yields an empty history (never throws).
   *
   * @param {{ traceFile?: string, fills?: object[], nowMs?: number }} [input]
   * @returns {Promise<{version:number, createdAt:string, updatedAt:string, source:string,
   *   points: object[]}>}
   */
  async function load({ traceFile, fills = [], nowMs } = {}) {
    const now = resolveNow(nowMs);

    let persisted = null;
    try {
      persisted = await readJson(analyticsFile, null);
    } catch {
      persisted = null; // unreadable state file = no persisted history
    }
    if (
      isPlainObject(persisted)
      && Number(persisted.version) === ANALYTICS_VERSION
      && Array.isArray(persisted.points)
    ) {
      const points = prunePointsTo(normalisePoints(persisted.points), now);
      if (points.length > 0) {
        state = {
          version: ANALYTICS_VERSION,
          createdAt: typeof persisted.createdAt === 'string' ? persisted.createdAt : iso(now),
          updatedAt: typeof persisted.updatedAt === 'string' ? persisted.updatedAt : iso(now),
          source: typeof persisted.source === 'string' ? persisted.source : 'persisted',
          points,
        };
        const savedAt = toMs(persisted.updatedAt);
        lastPersistMs = savedAt ?? now;
        return getState();
      }
    }

    const file = traceFile ? path.resolve(traceFile) : defaultTraceFile;
    const points = await bootstrapPointsFromTrace(file, now, fills);
    state = {
      version: ANALYTICS_VERSION,
      createdAt: iso(now),
      updatedAt: iso(now),
      source: points.length > 0 ? 'bootstrap' : 'empty',
      points,
    };
    lastPersistMs = null;
    if (points.length > 0) {
      lastPersistMs = now;
      try {
        await writeNow(); // bootstrap must survive a restart even if record() is never called
      } catch {
        lastPersistMs = null; // in-memory bootstrap still works; the next record retries the save
      }
    }
    return getState();
  }

  /**
   * Stream `traces.jsonl` and keep the last account-equity row per sample bucket in the last 30d.
   * Tolerates a huge file (streamed, never loaded whole), malformed lines, missing files and
   * read errors (all treated as "no rows"; the view then marks history partial).
   */
  async function bootstrapPointsFromTrace(file, nowMs, fills) {
    if (typeof file !== 'string' || file === '' || !fileExists(file)) return [];
    const cutoff = nowMs - HISTORY_WINDOW_MS;
    const bucketMap = new Map();
    let stream = null;
    try {
      stream = fs.createReadStream(file, { encoding: 'utf8' });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const rawLine of lines) {
        let line = rawLine;
        if (line.length > 0 && line.charCodeAt(0) === 0xfeff) line = line.slice(1); // BOM
        if (line.length === 0 || line[0] !== '{') continue; // cheap skip for blank/garbage lines
        let row;
        try {
          row = JSON.parse(line);
        } catch {
          continue; // truncated/corrupt line (e.g. crash mid-append)
        }
        if (!isPlainObject(row)) continue;
        const atMs = toMs(row.at) ?? toMs(row.atMs) ?? toMs(row.account?.at);
        if (atMs === null || atMs < cutoff || atMs > nowMs) continue; // last 30d, no future rows
        const account = isPlainObject(row.account)
          ? row.account
          : isPlainObject(row.brokerAccount)
            ? row.brokerAccount
            : null;
        const equityUsd = num(
          account?.equityUsd ?? row.equityUsd ?? row.accountEquityUsd,
        );
        if (equityUsd === null) continue;
        const bucket = Math.floor(atMs / sampleIntervalMs);
        const existing = bucketMap.get(bucket);
        if (existing && existing.atMs > atMs) continue;
        if (!existing && bucketMap.size >= MAX_TRACE_BUCKETS) continue; // hard memory guard
        bucketMap.set(bucket, { atMs, equityUsd: round2(equityUsd) });
      }
    } catch {
      // Read error after some rows: keep what was parsed (tolerant bootstrap).
    } finally {
      try {
        stream?.destroy();
      } catch {
        /* best effort */
      }
    }

    if (bucketMap.size === 0) return [];
    const fillTimes = normaliseFills(fills)
      .map((fill) => fill.atMs)
      .sort((left, right) => left - right);
    const points = [];
    for (const { atMs, equityUsd } of [...bucketMap.values()].sort((left, right) => left.atMs - right.atMs)) {
      points.push({
        atMs,
        at: iso(atMs),
        equityUsd,
        tradingPnlUsd: null,
        capitalUsd: null,
        fillsCount: fillTimes.length > 0 ? countTimesAtOrBefore(fillTimes, atMs) : 0,
        ordersCount: null,
        positions: null,
        grossExposureUsd: null,
      });
    }
    return points;
  }

  // ---- record -------------------------------------------------------------
  /**
   * Record one account-equity snapshot. Updates the newest point in place while it is still in the
   * same sample bucket, otherwise appends a new one; prunes to 30d + 1h; persists at most once per
   * sample interval. Invalid/missing equity is ignored (nothing fair to record).
   *
   * @param {{ nowMs?: number, accountEquityUsd?: number, tradingPnlUsd?: number, capitalUsd?: number,
   *   fillsCount?: number, ordersCount?: number, positions?: number|object|object[],
   *   grossExposureUsd?: number }} [input]
   * @returns {void}
   */
  function record(input = {}) {
    const now = resolveNow(input?.nowMs);
    const equityUsd = num(input?.accountEquityUsd);
    if (equityUsd === null) return;
    const point = {
      atMs: now,
      at: iso(now),
      equityUsd: round2(equityUsd),
      tradingPnlUsd: round2OrNull(input?.tradingPnlUsd),
      capitalUsd: round2OrNull(input?.capitalUsd),
      fillsCount: num(input?.fillsCount) === null ? null : Math.max(0, Math.trunc(num(input.fillsCount))),
      ordersCount: num(input?.ordersCount) === null ? null : Math.max(0, Math.trunc(num(input.ordersCount))),
      positions: countPositions(input?.positions),
      grossExposureUsd: round2OrNull(input?.grossExposureUsd),
    };

    upsertPoint(point);
    const cutoff = now - HISTORY_PRUNE_MS;
    state.points = state.points.filter((item) => item.atMs >= cutoff);
    state.updatedAt = point.at;
    if (state.source === 'init' || state.source === 'empty') state.source = 'live';
    recordCount += 1;

    if (lastPersistMs === null || now - lastPersistMs >= sampleIntervalMs) {
      lastPersistMs = now;
      // Fire-and-forget: record() stays synchronous (contract `-> void`). A failed write resets the
      // throttle so the next record retries; stats().lastSaveError carries the reason.
      void writeNow().catch(() => {
        lastPersistMs = null;
      });
    }
  }

  /** Insert/replace a point honouring sample buckets and ascending order. */
  function upsertPoint(point) {
    const points = state.points;
    const bucket = Math.floor(point.atMs / sampleIntervalMs);
    const latest = points.length > 0 ? points[points.length - 1] : null;
    if (latest && latest.atMs <= point.atMs && Math.floor(latest.atMs / sampleIntervalMs) === bucket) {
      points[points.length - 1] = point; // update the newest sample in place
      return;
    }
    if (!latest || point.atMs > latest.atMs) {
      points.push(point);
      return;
    }
    // Out-of-order snapshot (clock regression): insert at its sorted position.
    let index = points.length;
    while (index > 0 && points[index - 1].atMs > point.atMs) index -= 1;
    if (index > 0 && Math.floor(points[index - 1].atMs / sampleIntervalMs) === bucket) {
      points[index - 1] = point;
    } else {
      points.splice(index, 0, point);
    }
  }

  // ---- view ---------------------------------------------------------------
  /**
   * Pure read model for the status endpoint / UI.
   *
   * @param {{ nowMs?: number, current?: object, fills?: object[], agents?: object[] }} [input]
   * @returns {object} analyticsView (docs/PERFORMANCE-ANALYTICS.md §2)
   */
  function view(input = {}) {
    const now = resolveNow(input?.nowMs);
    const visible = state.points.filter((point) => point.atMs <= now);
    const fills = normaliseFills(input?.fills);
    const fillTimes = fills.map((fill) => fill.atMs).sort((left, right) => left - right);
    const agents = normaliseAgents(input?.agents);
    const decodedCurrent = decodeCurrent(input?.current);
    const currentEquityUsd = decodedCurrent.equityUsd
      ?? (visible.length > 0 ? visible[visible.length - 1].equityUsd : null);

    const periods = {};
    const series = {};
    for (const key of ANALYTICS_PERIODS) {
      const startMs = key === 'today' ? utcDayStartMs(now) : now - PERIOD_LENGTH_MS[key];
      const built = buildPeriod(key, startMs, now, {
        visible,
        fills,
        fillTimes,
        currentEquityUsd,
      });
      periods[key] = built.summary;
      series[key] = built.series;
    }

    const lastPoint = visible.length > 0 ? visible[visible.length - 1] : null;
    const staleSeconds = lastPoint ? Math.max(0, Math.round((now - lastPoint.atMs) / 1000)) : null;
    const stale = lastPoint ? (now - lastPoint.atMs) > staleAfterMs : true;

    const metrics = buildMetrics({
      now,
      visible,
      fills,
      fillTimes,
      agents,
      decodedCurrent,
      currentEquityUsd,
      periods,
    });
    const ranked = rankAgents(agents);

    return {
      generatedAt: iso(now),
      historyFrom: visible.length > 0 ? iso(visible[0].atMs) : null,
      historyFromMs: visible.length > 0 ? visible[0].atMs : null,
      historyTo: lastPoint ? iso(lastPoint.atMs) : null,
      historyToMs: lastPoint ? lastPoint.atMs : null,
      staleSeconds,
      stale,
      sampleIntervalSec,
      current: {
        equityUsd: currentEquityUsd === null ? null : round2(currentEquityUsd),
        cashUsd: decodedCurrent.cashUsd,
        // Prefer the account view; the metrics carry the same numbers with the
        // agents-derived fallbacks so the two sections never disagree.
        grossExposureUsd: metrics.grossExposureUsd,
        netExposureUsd: metrics.netExposureUsd,
        positions: metrics.positionCount,
        positionCount: metrics.positionCount,
        tradingPnlUsd: decodedCurrent.tradingPnlUsd,
        capitalUsd: decodedCurrent.capitalUsd,
      },
      periods,
      series,
      metrics,
      bestAgents: ranked.bestAgents,
      worstAgents: ranked.worstAgents,
    };
  }

  /** Resolve the equity the period starts from (point at/before start, else earliest, else now). */
  function resolvePeriodStart(historyPoints, startMs, fallbackEquityUsd) {
    const index = lastIndexAtOrBefore(historyPoints, startMs);
    if (index >= 0) {
      return {
        startEquityUsd: historyPoints[index].equityUsd,
        startAtSource: 'point',
        partial: false,
      };
    }
    if (historyPoints.length > 0) {
      return {
        startEquityUsd: historyPoints[0].equityUsd,
        startAtSource: 'earliest',
        partial: true,
      };
    }
    return {
      startEquityUsd: fallbackEquityUsd ?? null,
      startAtSource: 'now',
      partial: true,
    };
  }

  function buildPeriod(key, startMs, nowMs, context) {
    const start = resolvePeriodStart(context.visible, startMs, context.currentEquityUsd);
    const endEquityUsd = context.currentEquityUsd ?? start.startEquityUsd;
    const periodFills = context.fills.filter(
      (fill) => fill.atMs >= startMs && fill.atMs <= nowMs,
    );
    const stats = realizedStats(periodFills);
    let buyTransactions = 0;
    let sellTransactions = 0;
    let notionalUsd = 0;
    let activeAgents = 0;
    const activeIds = new Set();
    for (const fill of periodFills) {
      if (fill.side === 'buy') buyTransactions += 1;
      else if (fill.side === 'sell') sellTransactions += 1;
      if (fill.notionalUsd !== null) notionalUsd += fill.notionalUsd;
      if (fill.agentId) activeIds.add(fill.agentId);
    }
    activeAgents = activeIds.size;

    const builtSeries = buildSeries({
      startMs,
      nowMs,
      startEquityUsd: start.startEquityUsd,
      startAtSource: start.startAtSource,
      endEquityUsd,
      fillTimes: context.fillTimes,
    });

    const pnlUsd = start.startEquityUsd !== null && endEquityUsd !== null
      ? round2(endEquityUsd - start.startEquityUsd)
      : 0;

    return {
      summary: {
        key,
        label: PERIOD_LABELS[key],
        startAt: iso(startMs),
        startAtMs: startMs,
        endAt: iso(nowMs),
        endAtMs: nowMs,
        startEquityUsd: start.startEquityUsd === null ? null : round2(start.startEquityUsd),
        endEquityUsd: endEquityUsd === null ? null : round2(endEquityUsd),
        pnlUsd,
        pnlPct: fraction(pnlUsd, start.startEquityUsd),
        transactions: periodFills.length,
        buyTransactions,
        sellTransactions,
        notionalUsd: round2(notionalUsd),
        wins: stats.wins,
        losses: stats.losses,
        breakeven: stats.breakeven,
        winRate: stats.winRate,
        profitFactor: stats.profitFactor,
        avgTradePnlUsd: stats.avgTradePnlUsd,
        maxDrawdownPct: builtSeries.maxDrawdownPct,
        activeAgents,
        partial: start.partial,
        startAtSource: start.startAtSource,
      },
      series: builtSeries.points,
    };
  }

  /**
   * Cumulative-in-period series. Includes a synthetic start anchor when a stored point at/before
   * the period start exists, every stored point inside the period, and a terminal point at `nowMs`
   * carrying the current account equity so the chart ends at the displayed period P&L. Capped at
   * 240 points.
   */
  function buildSeries({ startMs, nowMs, startEquityUsd, startAtSource, endEquityUsd, fillTimes }) {
    const points = [];
    if (startEquityUsd === null || !Number.isFinite(startEquityUsd)) {
      return { points: [], maxDrawdownPct: 0 };
    }
    const cumulativeTransactions = (atMs) => (
      countTimesAtOrBefore(fillTimes, atMs) - countTimesBefore(fillTimes, startMs)
    );
    const pushPoint = (atMs, equityUsd) => {
      if (!Number.isFinite(atMs) || !Number.isFinite(equityUsd)) return;
      const previous = points.length > 0 ? points[points.length - 1] : null;
      if (previous && atMs <= previous.atMs) return; // keep the first sample at one instant
      points.push({
        atMs,
        at: iso(atMs),
        equityUsd: round2(equityUsd),
        pnlUsd: round2(equityUsd - startEquityUsd),
        pnlPct: fraction(equityUsd - startEquityUsd, startEquityUsd),
        transactions: cumulativeTransactions(atMs),
      });
    };
    if (startAtSource === 'point') pushPoint(startMs, startEquityUsd);
    for (const point of state.points) {
      if (point.atMs >= startMs && point.atMs <= nowMs) pushPoint(point.atMs, point.equityUsd);
    }
    if (endEquityUsd !== null && points.length > 0) pushPoint(nowMs, endEquityUsd);
    const capped = capSeries(points);
    return { points: capped, maxDrawdownPct: maxDrawdownOfSeries(capped) };
  }

  /** Global metrics (docs/PERFORMANCE-ANALYTICS.md §2 GlobalMetrics). */
  function buildMetrics({
    now,
    visible,
    fills,
    fillTimes,
    agents,
    decodedCurrent,
    currentEquityUsd,
    periods,
  }) {
    const sevenDayStart = now - 7 * DAY_MS;
    const thirtyDayStart = now - 30 * DAY_MS;
    const fills7 = fills.filter((fill) => fill.atMs >= sevenDayStart && fill.atMs <= now);
    const fills30 = fills.filter((fill) => fill.atMs >= thirtyDayStart && fill.atMs <= now);
    const stats30 = realizedStats(fills30);

    const aliveAgents = agents.filter(isAliveAgent);
    const active7Ids = new Set(fills7.map((fill) => fill.agentId).filter(Boolean));
    const aliveActive7 = aliveAgents.filter((agent) => {
      const agentId = agentIdOf(agent);
      return agentId !== null && active7Ids.has(agentId);
    }).length;
    const activeBots7d = agents.length > 0 ? aliveActive7 : active7Ids.size;
    const idleBots = agents.length > 0 ? Math.max(0, aliveAgents.length - aliveActive7) : null;

    let grossExposureUsd = decodedCurrent.grossExposureUsd;
    let netExposureUsd = decodedCurrent.netExposureUsd;
    let positionCount = decodedCurrent.positionCount;
    if (grossExposureUsd === null && agents.length > 0) {
      let total = 0;
      let any = false;
      for (const agent of agents) {
        const gross = agentGrossExposureOf(agent);
        if (gross !== null) {
          any = true;
          total += gross;
        }
      }
      grossExposureUsd = any ? round2(total) : null;
    }
    if (netExposureUsd === null && agents.length > 0) {
      let total = 0;
      let any = false;
      for (const agent of agents) {
        const net = agentNetExposureOf(agent);
        if (net !== null) {
          any = true;
          total += net;
        }
      }
      netExposureUsd = any ? round2(total) : null;
    }
    if (positionCount === null && agents.length > 0) {
      let total = 0;
      let any = false;
      for (const agent of agents) {
        const count = countPositions(agent?.positions);
        if (count !== null) {
          any = true;
          total += count;
        }
      }
      positionCount = any ? total : null;
    }

    let capitalUsd = decodedCurrent.capitalUsd;
    if (capitalUsd === null && agents.length > 0) {
      capitalUsd = round2(agents.reduce((total, agent) => total + agentCapitalOf(agent), 0));
    }
    const capitalUtilizationPct = grossExposureUsd !== null && capitalUsd !== null && capitalUsd > 0
      ? round4(grossExposureUsd / capitalUsd)
      : null;

    const daily = dailyPnl(visible, fills, now, currentEquityUsd, 30);
    const { sharpe30d, volatilityPct30d } = sharpeVolatility(daily.returns);

    // Current drawdown against the 30d equity peak (optional contract field `drawdownPct?`).
    let drawdownPct = null;
    const peakStart = lastIndexAtOrBefore(visible, thirtyDayStart);
    let peak = null;
    for (let index = Math.max(0, peakStart); index < visible.length; index += 1) {
      const equity = visible[index].equityUsd;
      if (peak === null || equity > peak) peak = equity;
    }
    if (peak !== null && peak > 0 && currentEquityUsd !== null) {
      drawdownPct = round4(Math.max(0, Math.min(1, (peak - currentEquityUsd) / peak)));
    }

    const fallbackSpecs = aliveAgents.filter(agentUsesFallbackSpec).length;
    const policyStances = { trade: 0, cautious: 0, stand_down: 0, missing: 0 };
    for (const agent of aliveAgents) policyStances[agentStanceOf(agent)] += 1;

    return {
      cashUsd: decodedCurrent.cashUsd,
      grossExposureUsd,
      netExposureUsd,
      positionCount,
      capitalUtilizationPct,
      drawdownPct,
      activeBots7d,
      idleBots,
      fallbackSpecs,
      policyStances,
      dailyPnl7d: daily.rows.slice(-7),
      dailyPnl30d: daily.rows,
      sharpe30d,
      volatilityPct30d,
      maxDrawdown30dPct: periods['30d'].maxDrawdownPct,
      wins: stats30.wins,
      losses: stats30.losses,
      winRate30d: stats30.winRate,
      profitFactor30d: stats30.profitFactor,
      avgTradePnl30d: stats30.avgTradePnlUsd,
      transactions30d: fills30.length,
      cohort: cohortMetrics(agents, fills30),
    };
  }

  return {
    load,
    record,
    view,
    save,
    getState,
    // additive, non-contract convenience/observability (documented deviations)
    flush,
    stats,
    path: analyticsFile,
  };
}
