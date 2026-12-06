/**
 * Orchestrator: composes the six roles into one cycle loop.
 * Owned by the Lead.
 *
 * The loop is deliberately boring: read the market once, let the Treasurer price the
 * population, let the Prospector/BUILDER produce executable specs, let the Executor
 * trade inside the mandate, let the Replicator breed, and record verdicts. Death
 * itself is NOT executed here — the external Reaper does that from its own process.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { statePaths, liveArmed } from './config.js';
import { HYPOTHESIS_FAMILIES } from './contracts.js';
import {
  createLogger,
  createClock,
  ensureDir,
  errorInfo,
  mulberry32,
  newId,
  readJson,
  round2,
  round4,
  safeJson,
  dayKey,
  writeJsonAtomic,
  appendJsonl,
} from './util.js';
import { createAnalytics } from './analytics.js';
import { createJournal } from './journal.js';
import { createRegistry } from './registry.js';
import { createLedger, TREASURY_ID } from './ledger.js';
import { createBrakes } from './brakes.js';
import { createTreasurer } from './treasurer.js';
import { createReplicator } from './replicator.js';
import { createProspector } from './prospector.js';
import { createBuilder } from './builder.js';
import { createExecutor } from './executor.js';
import { createBotAgents } from './bot-agent.js';
import { createRankings, periodKeyEndMs } from './rankings.js';
import { createReaper } from './reaper.js';
import { createResearcher } from './research.js';
import { createRewards } from './rewards.js';
import { explainAgentPlan } from './strategy-explain.js';
import { resolveStrategyType, strategyMix as computeStrategyMix, targetFamilyForIndex, tierForFamily } from './strategy-types.js';
import {
  agentInstrumentPermissions,
  playbookForFamily,
  playbookView,
  resolveInstrumentPermissions,
} from './instruments.js';
import { nextAgentName, usedNames } from './naming.js';

const log = createLogger('automaton');

const DEFAULT_GENOME = {
  family: 'momentum',
  lookback: 20,
  entryZ: 1.2,
  exitZ: 0.3,
  stopPct: 0.02,
  targetPct: 0.04,
  maxHoldBars: 8,
  sizePct: 0.15,
  sessionFilter: 'any',
};

const GENOME_LOOKBACKS = [10, 15, 20, 30, 40, 60];
const GENOME_HOLDS = [4, 6, 8, 12, 24];
const GENOME_SESSIONS = ['any', 'morning', 'afternoon'];
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Build a distinct, deterministic genome for each genesis agent.
 * - the (symbol, family) pair is unique for the first symbols x families agents, so with
 *   30 agents on 10 symbols every agent inherits a different strategy family/symbol;
 * - the numeric parameters are seeded-random within live-tradeable bounds, so no two
 *   agents are clones even when a later generation re-uses a pair;
 * - deterministic in (config.engine.seed, index): restarting the engine never reshuffles
 *   the population's genes.
 */
function genesisGenome(config, index) {
  const symbols = config.symbols.length > 0 ? config.symbols : ['SPY'];
  const seed = Number(config.engine?.seed ?? 7) >>> 0;
  const rng = mulberry32((seed * 2654435761 + index * 40503 + 1) >>> 0);
  // v3.2 population mix (docs/PORTFOLIO-ANALYTICS.md): configurable day share (default 50%,
  // live profile 70%); day families use the 1-minute lane, swing families the 1-hour lane.
  const dayPct = Number(config.strategyMix?.dayPct ?? 0.5);
  const family = targetFamilyForIndex(index, Math.max(1, Number(config.population?.initial) || 30), dayPct);
  const tier = tierForFamily(family);
  const symbol = symbols[index % symbols.length];
  const aggression = aggressionForGenesisIndex(config, index);
  const basket = basketForAgent(config, index, tier, symbol, aggression);
  const round = (value, digits) => {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
  };
  return {
    ...DEFAULT_GENOME,
    symbol,
    symbols: basket,
    family,
    // v3.4 aggressive growth cohort (docs/AGGRESSIVE-GROWTH.md); inherited by replication.
    aggression,
    lookback: GENOME_LOOKBACKS[Math.floor(rng() * GENOME_LOOKBACKS.length)],
    entryZ: round(0.8 + rng() * 1.4, 2),
    exitZ: round(0.1 + rng() * 0.7, 2),
    stopPct: round(0.01 + rng() * 0.03, 4),
    targetPct: round(0.02 + rng() * 0.06, 4),
    maxHoldBars: GENOME_HOLDS[Math.floor(rng() * GENOME_HOLDS.length)],
    // Never below 0.12: with a $20 endowment the mandate cap is ~$10, and a $1 minimum
    // notional means a smaller sizePct would round the order away.
    sizePct: round(0.12 + rng() * 0.23, 3),
    sessionFilter: GENOME_SESSIONS[Math.floor(rng() * GENOME_SESSIONS.length)],
  };
}

/**
 * v3.2: select a multi-symbol basket for a bot (docs/PORTFOLIO-ANALYTICS.md).
 * The primary symbol stays first; the rest rotate through the configured universe so baskets
 * overlap but every bot covers its own combination.
 */
function basketForAgent(config, index, tier, primary = null, profileName = null) {
  const symbols = (Array.isArray(config.symbols) ? config.symbols : []).map((symbol) => String(symbol).toUpperCase());
  if (symbols.length === 0) return primary ? [primary] : [];
  const profile = resolveAggressionProfile(config, profileName);
  const portfolio = config.portfolio ?? {};
  const requested = tier === 'day'
    ? (config.aggression?.enabled === true ? Number(profile.basketSizeDay) : Number(portfolio.basketSizeDay)) || 4
    : (config.aggression?.enabled === true ? Number(profile.basketSizeSwing) : Number(portfolio.basketSizeSwing)) || 3;
  const size = Math.max(1, Math.min(symbols.length, Math.trunc(requested)));
  // Co-prime stride + a per-lap offset so bots with the same primary symbol still get distinct
  // baskets (30 bots, 14 symbols -> 26 unique combinations under index*3; this yields all unique).
  const start = ((Math.max(0, Number(index) || 0) * 5
    + Math.floor(Math.max(0, Number(index) || 0) / symbols.length) * 3) % symbols.length
    + symbols.length) % symbols.length;
  const basket = [];
  if (primary && symbols.includes(primary)) basket.push(primary);
  for (let offset = 0; basket.length < size && offset < symbols.length * 2; offset += 1) {
    const symbol = symbols[(start + offset) % symbols.length];
    if (!basket.includes(symbol)) basket.push(symbol);
  }
  return basket;
}

/** v3.4: profiles are ordered most→least aggressive; unknown/missing names fall back to balanced. */
const AGGRESSION_PROFILE_NAMES = ['aggressive', 'balanced', 'conservative'];

/** Merge a named aggression profile with balanced defaults (usable even if v3.4 config is absent). */
function resolveAggressionProfile(config, name) {
  const profiles = config?.aggression?.profiles ?? {};
  const fallback = profiles.balanced ?? {
    basketSizeDay: 4,
    basketSizeSwing: 3,
    maxOpenPositionsDay: 5,
    maxOpenPositionsSwing: 3,
    maxOrdersPerCycle: 2,
    entryZMultiplier: 1,
    sizePctMultiplier: 1,
    stopPctMultiplier: 1,
    targetPctMultiplier: 1,
    maxHoldBarsMultiplier: 1,
    policySizeFloor: 0,
    respectStandDown: true,
  };
  const selected = AGGRESSION_PROFILE_NAMES.includes(name) && profiles[name] ? profiles[name] : fallback;
  return { ...fallback, ...selected, name: AGGRESSION_PROFILE_NAMES.includes(name) ? name : 'balanced' };
}

/** Deterministic profile counts: aggressive round, conservative round, balanced takes the rest. */
function aggressionCounts(config, total) {
  const count = Math.max(0, Math.trunc(Number(total) || 0));
  if (config?.aggression?.enabled !== true || count === 0) {
    return { aggressive: 0, balanced: count, conservative: 0 };
  }
  const aggressivePct = Number(config.aggression.aggressivePct ?? 0.4);
  const balancedPct = Number(config.aggression.balancedPct ?? 0.45);
  const aggressive = Math.max(0, Math.min(count, Math.round(count * aggressivePct)));
  const conservative = Math.max(0, Math.min(
    count - aggressive,
    Math.round(count * (1 - aggressivePct - balancedPct) + 1e-9),
  ));
  return { aggressive, balanced: count - aggressive - conservative, conservative };
}

/**
 * Assign profiles day-bots-first so the aggressive/turnover cohort is mostly intraday. Deterministic
 * for a given population/tier order; returns a Map(agentIdOrIndex -> profileName) for callers.
 */
function assignAggressionProfiles(config, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const counts = aggressionCounts(config, list.length);
  const order = [...list].sort((a, b) => {
    const aDay = (a.tier ?? 'swing') === 'day' ? 0 : 1;
    const bDay = (b.tier ?? 'swing') === 'day' ? 0 : 1;
    if (aDay !== bDay) return aDay - bDay;
    return String(a.id ?? a.index ?? '').localeCompare(String(b.id ?? b.index ?? ''));
  });
  const assignments = new Map();
  order.forEach((entry, index) => {
    let profile = 'conservative';
    if (index < counts.aggressive) profile = 'aggressive';
    else if (index < counts.aggressive + counts.balanced) profile = 'balanced';
    assignments.set(entry.id ?? entry.index, profile);
  });
  return assignments;
}

/** Profile for a genesis index: derive tiers from the target family mix and assign day-first. */
function aggressionForGenesisIndex(config, index) {
  const total = Math.max(1, Number(config.population?.initial) || 30);
  const dayPct = Number(config.strategyMix?.dayPct ?? 0.5);
  const entries = [];
  for (let i = 0; i < total; i += 1) {
    const family = targetFamilyForIndex(i, total, dayPct);
    entries.push({ index: i, tier: tierForFamily(family) });
  }
  const assignments = assignAggressionProfiles(config, entries);
  return assignments.get(index) ?? 'balanced';
}

/** Last close (or last/ask fallback) per symbol, used for marking positions. */
function pricesFromBars(bars) {
  const prices = {};
  for (const [symbol, series] of Object.entries(bars ?? {})) {
    const last = Array.isArray(series) && series.length > 0 ? series[series.length - 1] : null;
    if (last && Number.isFinite(Number(last.c))) prices[symbol] = Number(last.c);
  }
  return prices;
}

/**
 * Resolve the per-tier execution cadence. With `cadence: null` (the default) both tiers fall back
 * to the legacy single cadence (`cycleIntervalSec` + `data.timeframe`) so existing tests and CLI
 * runs keep evaluating every agent every cycle. A configured cadence gives 'day' bots an intraday
 * lane and 'swing' bots a slower mid/long-term lane.
 */
function resolveExecutionCadence(config) {
  const legacy = {
    intervalSec: Math.max(5, Number(config.cycleIntervalSec) || 300),
    timeframe: config.data?.timeframe ?? '1Hour',
  };
  const cadence = config.cadence && typeof config.cadence === 'object' ? config.cadence : null;
  if (!cadence) return { day: { ...legacy }, swing: { ...legacy } };
  return {
    day: {
      intervalSec: Math.max(5, Number(cadence.day?.intervalSec) || legacy.intervalSec),
      timeframe: cadence.day?.timeframe ?? legacy.timeframe,
    },
    swing: {
      intervalSec: Math.max(5, Number(cadence.swing?.intervalSec) || 3600),
      timeframe: cadence.swing?.timeframe ?? legacy.timeframe,
    },
  };
}

/** Quotes for the executor: real bid/ask when the broker has them, otherwise a tight synthetic spread. */
async function readQuotes(broker, symbols, prices, feed) {
  const quotes = {};
  await Promise.all(
    symbols.map(async (symbol) => {
      const last = prices[symbol];
      try {
        const quote = await broker.getLatestQuote(symbol, feed ? { feed } : undefined);
        if (quote && Number.isFinite(Number(quote.ask)) && Number.isFinite(Number(quote.bid)) && Number(quote.ask) > 0) {
          quotes[symbol] = {
            bid: round2(Number(quote.bid)),
            ask: round2(Number(quote.ask)),
            last: round2(Number(quote.last) || last || Number(quote.ask)),
            ts: quote.ts ?? null,
          };
          return;
        }
      } catch {
        /* fall back to bar close */
      }
      if (Number.isFinite(last) && last > 0) {
        const half = Math.max(0.005, last * 0.00005); // ~1bp synthetic spread for marking/brake context
        quotes[symbol] = {
          bid: round2(last - half),
          ask: round2(last + half),
          last: round2(last),
          ts: null,
          synthetic: true,
        };
      }
    }),
  );
  return quotes;
}

/**
 * Compose the population engine.
 * @param {{
 *   config: object,
 *   paths?: object,
 *   broker: object,
 *   clock?: { now: () => number, iso: () => string },
 *   logger?: object,
 * }} options
 */
export async function createAutomaton(options = {}) {
  const { config, broker } = options;
  if (!config) throw new Error('createAutomaton requires config');
  if (!broker) throw new Error('createAutomaton requires a broker');
  const paths = options.paths ?? statePaths(config);
  const clock = options.clock ?? createClock();

  const journal = createJournal({ paths, config });
  const registry = createRegistry({ paths, config });
  const ledger = createLedger({ paths, config, clock });
  // v3.6 performance analytics: bootstrapped from trace/equity history, sampled every few minutes.
  const analytics = createAnalytics({ paths, config, clock });
  const brakes = createBrakes({ config, paths, clock });
  const treasurer = createTreasurer({ broker, ledger, registry, journal, config, paths, clock });
  const replicator = createReplicator({ treasurer, registry, ledger, journal, config, clock });
  const prospector = createProspector({ broker, config, journal, clock, paths });
  const builder = createBuilder({ config, brakes, clock });
  const executor = createExecutor({ broker, brakes, ledger, config, clock });

  const state = {
    initialized: false,
    running: false,
    ticking: false,
    ticks: 0,
    errors: 0,
    lastTickAt: null,
    lastError: null,
    lastTrace: null,
    lastTreasury: null,
    lastQuotes: null,
    lastPrices: null,
    lastMarketOpen: null,
    lastMarketClock: null,
    specs: new Map(),
    condemned: new Set(),
    inProcessReaper: null,
    // Per-agent last FULL analysis time (ms) for the two execution tiers. In-memory only: after a
    // restart every bot is analysed once immediately, which is the safe behaviour.
    lastAnalysisAt: new Map(),
    dayStats: { dayKey: null, agents: {} },
    timer: null,
  };

  // Per-agent isolated research sidecar (docs/RESEARCH.md). `generate` is injected by the
  // Harness plugin (LLM bridge) or the CLI HTTP fallback; without it research is disabled and
  // trading behaves exactly as before.
  const researchGenerate = options.researchGenerate ?? options.generate ?? null;
  const researcher = createResearcher({
    broker,
    registry,
    ledger,
    config,
    paths,
    clock,
    generate: typeof researchGenerate === 'function' ? researchGenerate : undefined,
    specFor: (agentId) => {
      const agent = registry.get(agentId);
      return agent?.specId ? state.specs.get(agent.specId) ?? null : null;
    },
  });

  // Period leaderboards + operator-configured virtual cash rewards (docs/CONTROL-PANEL.md).
  const rankings = createRankings({ paths, config, clock });
  let operatorRewardsConfig = { ...(config.rewards ?? {}) };
  let rewards = createRewards({ paths, config: { ...config, rewards: operatorRewardsConfig }, clock });

  // Per-bot agent brain (docs/BOT-AGENTS.md): each living bot gets its own isolated LLM review on
  // its cadence and writes a policy the Executor consumes. Same LLM seam as the research sidecar.
  const agentGenerate = options.agentGenerate ?? options.researchGenerate ?? options.generate ?? null;
  const specLookup = (agentId) => {
    const agent = registry.get(agentId);
    return agent?.specId ? state.specs.get(agent.specId) ?? null : null;
  };
  const botAgents = createBotAgents({
    config,
    paths,
    clock,
    registry,
    ledger,
    broker,
    researcher,
    generate: typeof agentGenerate === 'function' ? agentGenerate : undefined,
    specFor: specLookup,
  });

  // -------------------------------------------------------------------------
  // persistence helpers
  // -------------------------------------------------------------------------

  async function loadDayStats(nowMs) {
    const saved = await readJson(paths.dayStats, null);
    const today = dayKey(nowMs, config.timeZone);
    if (saved && saved.dayKey === today && saved.agents) {
      state.dayStats = saved;
    } else {
      state.dayStats = { dayKey: today, agents: {} };
    }
    // v3.3: daily risk P&L is TRADING P&L (reward top-ups are capital, not daily profit). Legacy
    // day-stat entries have no trading baseline yet, so anchor them at the current trading P&L;
    // this intentionally never counts contributed/reward capital as a gain.
    for (const agent of registry.all?.() ?? []) {
      const entry = state.dayStats.agents[agent.id];
      if (!entry || Number.isFinite(Number(entry.startTradingPlUsd))) continue;
      let tradingPlUsd = 0;
      try {
        const book = ledger.snapshot(agent.id);
        tradingPlUsd = Number(book?.tradingPlUsd) || 0;
      } catch {
        tradingPlUsd = 0;
      }
      entry.startTradingPlUsd = round2(tradingPlUsd);
    }
    return state.dayStats;
  }

  async function saveDayStats() {
    await writeJsonAtomic(paths.dayStats, state.dayStats);
  }

  function dayStatsFor(agentId) {
    const entry = state.dayStats.agents[agentId] ?? { ordersCount: 0, startEquityUsd: null, startTradingPlUsd: null };
    const view = (state.lastTreasury?.agentViews ?? []).find((item) => item.agentId === agentId);
    let currentTradingPlUsd = null;
    try {
      const book = ledger.snapshot(agentId);
      currentTradingPlUsd = Number(book?.tradingPlUsd);
    } catch {
      currentTradingPlUsd = null;
    }
    if (!Number.isFinite(currentTradingPlUsd) && view) {
      currentTradingPlUsd = Number(view.equityUsd) - Number(view.capitalContributionsUsd ?? 0);
    }
    const startTradingPlUsd = Number.isFinite(Number(entry.startTradingPlUsd))
      ? Number(entry.startTradingPlUsd)
      : Number.isFinite(currentTradingPlUsd)
        ? currentTradingPlUsd
        : 0;
    const pnlUsd = Number.isFinite(currentTradingPlUsd) ? currentTradingPlUsd - startTradingPlUsd : 0;
    const startEquityUsd = entry.startEquityUsd ?? view?.equityUsd ?? null;
    return {
      dayKey: state.dayStats.dayKey,
      ordersCount: entry.ordersCount ?? 0,
      startEquityUsd,
      startTradingPlUsd,
      pnlUsd: round2(pnlUsd),
    };
  }

  /** v3.6: all recent fills across the population (for analytics period transactions/win rate). */
  function collectFills(limit = 200) {
    const fills = [];
    for (const agent of registry.all()) {
      try {
        const rows = typeof ledger.history === 'function' ? ledger.history(agent.id, { limit }) : [];
        for (const fill of rows) {
          const atMs = Number.isFinite(Number(fill?.atMs))
            ? Number(fill.atMs)
            : Date.parse(String(fill?.at ?? ''));
          fills.push({
            ...fill,
            agentId: fill?.agentId ?? agent.id,
            atMs: Number.isFinite(atMs) ? atMs : null,
          });
        }
      } catch {
        /* ledger history is optional for analytics */
      }
    }
    fills.sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0));
    return fills;
  }

  async function writeStateFile(snapshot) {
    await writeJsonAtomic(paths.stateFile, snapshot);
  }

  async function appendTrace(trace) {
    await appendJsonl(paths.traces, trace);
  }

  function genomeForSpec(agent) {
    return agent?.genome ?? null;
  }

  /** v3.2: sanitized multi-symbol basket for an agent (fallback to single symbol). */
  function basketSymbols(agent) {
    const genome = agent?.genome ?? {};
    const raw = Array.isArray(agent?.symbols) && agent.symbols.length > 0
      ? agent.symbols
      : Array.isArray(genome.symbols) && genome.symbols.length > 0
        ? genome.symbols
        : [genome.symbol];
    const out = [];
    for (const symbol of raw) {
      const value = String(symbol ?? '').trim().toUpperCase();
      if (value && !out.includes(value)) out.push(value);
    }
    return out;
  }

  /**
   * v3.2: compile/reuse one spec per basket symbol (docs/PORTFOLIO-ANALYTICS.md).
   * A bot only trades hypotheses in its own family whose symbol is in its basket; specs are
   * cached per symbol in `agent.specIds`, with the primary spec kept in `agent.specId`.
   * Returns { specs, primary, specIds } or { __noMatch } / { __compileError }.
   */
  async function ensureSpecs(agent, hypotheses, cycleBudgetUsd, usedPairs = new Set()) {
    const genome = genomeForSpec(agent);
    const basket = basketSymbols(agent);
    if (!genome || basket.length === 0) return { __noMatch: true };
    const profile = resolveAggressionProfile(config, genome?.aggression);
    // v3.5: aggressive bots may take the best proven setup on a basket symbol when their own
    // family/symbol has no fresh hypothesis. The spec is marked `fallback` and is still a real
    // dated-proof strategy; balanced/conservative bots never use this path.
    const allowOpportunisticFallback = config.aggression?.enabled === true
      && genome?.aggression === 'aggressive'
      && profile.allowOpportunisticFallback === true;
    const ranked = [...(hypotheses ?? [])].sort((a, b) => (b.rankScore ?? 0) - (a.rankScore ?? 0));
    if (ranked.length === 0) return { __noMatch: true };
    const existing = isPlainObject(agent.specIds) ? agent.specIds : {};
    const book = ledger.book?.(agent.id);
    const positionSymbols = new Set();
    for (const [symbol, position] of Object.entries(book?.positions ?? {})) {
      const key = String(symbol ?? '').toUpperCase();
      if (key) positionSymbols.add(key);
      const underlying = String(position?.option?.underlying ?? '').toUpperCase();
      if (underlying) positionSymbols.add(underlying);
    }
    const maxSpecAgeMs = Math.min(
      ((Number(config.data?.maxProofAgeDays) || 7) * 24 * 60 * 60 * 1000) / 2,
      12 * 60 * 60 * 1000,
    );
    const specIds = {};
    const specs = [];
    let firstError = null;
    for (const symbol of basket) {
      const cachedId = existing[symbol]
        ?? (agent.specId && state.specs.get(agent.specId)?.symbol === symbol ? agent.specId : null);
      const cached = cachedId ? state.specs.get(cachedId) : null;
      const hasPosition = positionSymbols.has(symbol);
      if (cached && cached.symbol === symbol && (cached.family === genome.family || allowOpportunisticFallback)) {
        const proofAgeMs = clock.now() - (Date.parse(cached.createdAt ?? '') || 0);
        if (hasPosition || !Number.isFinite(proofAgeMs) || proofAgeMs <= maxSpecAgeMs) {
          specIds[symbol] = cached.specId;
          specs.push(cached);
          continue;
        }
      } else if (cached && hasPosition) {
        // Never drop the spec that opened an existing position: exits need its stop/target rules.
        specIds[symbol] = cached.specId;
        specs.push(cached);
        continue;
      }
      // Exact own-family hypothesis first. Aggressive opportunistic fallback tries other proven
      // families for this exact basket symbol ONLY if the exact one is absent or fails D9; candidates
      // are attempted in rank order so a stale top candidate cannot mask a fresh lower one.
      const exactHypothesis = ranked.find((entry) => String(entry?.symbol).toUpperCase() === symbol && entry?.family === genome.family) ?? null;
      const fallbackHypotheses = allowOpportunisticFallback
        ? ranked.filter((entry) => String(entry?.symbol).toUpperCase() === symbol && entry !== exactHypothesis)
        : [];
      const candidates = exactHypothesis ? [exactHypothesis, ...fallbackHypotheses] : fallbackHypotheses;
      for (const hypothesis of candidates) {
        const familyMatches = hypothesis?.family === genome.family;
        if (!familyMatches && !allowOpportunisticFallback) continue;
        try {
          // eslint-disable-next-line no-await-in-loop
          const compiled = await builder.compile({
            hypothesis,
            agentId: agent.id,
            cycleBudgetUsd,
            // For a cross-family fallback use the proven family's default/specsHint parameters
            // (this is the measured setup); keep only the aggression profile marker from the genome.
            // Own-family specs keep the inherited genome parameters exactly as before.
            genome: familyMatches ? genome : { aggression: genome.aggression, symbol: genome.symbol },
          });
          const compiledSpec = compiled?.spec ?? compiled;
          if (!compiledSpec?.specId
            || String(compiledSpec.symbol).toUpperCase() !== symbol
            || (!familyMatches && !allowOpportunisticFallback)) continue;
          const spec = familyMatches
            ? compiledSpec
            : { ...compiledSpec, fallback: true, genomeFamily: genome.family };
          // eslint-disable-next-line no-await-in-loop
          await ensureDir(paths.specsDir);
          // eslint-disable-next-line no-await-in-loop
          await writeJsonAtomic(path.join(paths.specsDir, `${spec.specId}.json`), spec);
          state.specs.set(spec.specId, spec);
          specIds[symbol] = spec.specId;
          specs.push(spec);
          usedPairs.add(`${symbol}:${spec.family}`);
          break;
        } catch (error) {
          firstError = firstError ?? errorInfo(error);
        }
      }
    }
    if (specs.length === 0) {
      return firstError ? { __compileError: firstError } : { __noMatch: true };
    }
    const genomeSpec = specs.find((spec) => String(spec.symbol).toUpperCase() === String(genome.symbol).toUpperCase()) ?? null;
    // `specId`/status `spec` stay tied to the bot's PRIMARY genome symbol, exactly as in v3.2.
    // If only basket siblings have specs, they still trade via specIds/specs but the primary spec
    // view stays null. A cross-family aggressive spec on the primary symbol IS shown (flagged).
    const primary = genomeSpec ?? specs[0];
    await registry.update(agent.id, { specIds, specId: genomeSpec?.specId ?? null });
    return { specs, primary, specIds, genomeSpec, opportunisticFallback: allowOpportunisticFallback };
  }

  /** Charge one cycle of metabolism to one agent, attributed by role. */
  async function chargeCycleCosts(agent) {
    const cycleHours = config.cycleIntervalSec / 3600;
    const hostingUsd = (config.burn.hostingPerHourUsd + config.burn.committedMonthlyUsd / 730) * cycleHours;
    const inference = config.burn.inferencePerCycleUsd;
    const data = config.burn.dataPerCycleUsd;
    const charges = [
      { amount: hostingUsd, category: 'hosting', role: 'treasurer' },
      { amount: data, category: 'data', role: 'prospector' },
      { amount: inference * 0.4, category: 'inference', role: 'prospector' },
      { amount: inference * 0.25, category: 'inference', role: 'builder' },
      { amount: inference * 0.3, category: 'inference', role: 'executor' },
      { amount: inference * 0.05, category: 'inference', role: 'treasurer' },
    ];
    for (const charge of charges) {
      if (!(charge.amount > 0)) continue;
      try {
        await ledger.charge(agent.id, charge.amount, {
          category: charge.category,
          role: charge.role,
          ref: `cycle:${state.ticks + 1}`,
          at: clock.now(),
        });
      } catch (error) {
        if (error?.code === 'INSUFFICIENT_CASH') {
          // The metabolism cannot be paid — the Treasurer will declare death this cycle.
          return;
        }
        throw error;
      }
    }
  }

  // -------------------------------------------------------------------------
  // init / seed
  // -------------------------------------------------------------------------

  async function seedGenesis(accountEquityUsd) {
    if (registry.population() > 0) return;
    const count = Math.max(0, Number(config.population.initial) || 0);
    const required = count * config.endowmentUsd;
    const cap = accountEquityUsd * config.account.allocationCapPct;
    if (required > cap) {
      const error = new Error(
        `initial population needs ${round2(required)} USD but the allocation cap is ${round2(cap)} USD ` +
          `(account ${round2(accountEquityUsd)} x ${config.account.allocationCapPct}). ` +
          'Lower population.initial, endowmentUsd, or raise account.allocationCapPct.',
      );
      error.code = 'CONFIG_INVALID';
      throw error;
    }
    for (let i = 0; i < count; i += 1) {
      const genome = genesisGenome(config, i);
      const agent = await registry.register({
        id: registry.nextId(),
        name: nextAgentName(genome, usedNames(registry.all())),
        parentId: null,
        generation: 0,
        bornAt: clock.iso(),
        status: 'alive',
        endowmentUsd: config.endowmentUsd,
        genome,
        // v3.2: each bot manages a basket of symbols; per-symbol compiled specs live in specIds.
        symbols: Array.isArray(genome.symbols) ? genome.symbols : [genome.symbol],
        specIds: {},
        mutation: null,
        specId: null,
        // Split the genesis population across the two execution tiers (docs/CONTROL-PANEL.md):
        // 'day' bots are evaluated on the intraday cadence (default 1 min), 'swing' bots on the
        // mid/long-term cadence (default 1 h). Children inherit their parent's tier.
        // Tier is implied by the strategy family: swing families (momentum/meanrev) trade the
        // 1-hour lane, day families (breakout/gapfade) the intraday lane.
        tier: tierForFamily(genome.family),
        notes: ['genesis'],
      });
      await ledger.ensureAgent(agent.id, { endowmentUsd: config.endowmentUsd, at: clock.now() });
      await treasurer.grantInitial(agent.id, config.endowmentUsd);
      state.dayStats.agents[agent.id] = { ordersCount: 0, startEquityUsd: config.endowmentUsd, startTradingPlUsd: 0 };
    }
    await registry.save();
    await ledger.save();
    log.info('genesis population seeded', { count, endowmentUsd: config.endowmentUsd });
  }

  /**
   * Operators see strategy-derived names, not random ids. Agents created before naming
   * existed are backfilled deterministically (living agents only; dead records are immutable
   * and their name is optional).
   */
  async function backfillAgentNames() {
    const agents = registry.all().filter((agent) => agent.status === 'alive' && !agent.name);
    if (agents.length === 0) return;
    const taken = usedNames(registry.all());
    let changed = 0;
    for (const agent of agents) {
      const name = nextAgentName(agent.genome ?? {}, [...taken]);
      taken.push(name);
      try {
        await registry.update(agent.id, { name });
        changed += 1;
      } catch {
        /* a dead/immutable record keeps its id as its label */
      }
    }
    if (changed > 0) {
      await registry.save();
      log.info('agent names backfilled', { count: changed });
    }
  }

  /**
   * Backfill the execution tier for agents created before tiers existed. The tier is derived from
   * the strategy family (swing: momentum/meanrev, day: breakout/gapfade) so the population is
   * always categorised by its real strategy type.
   */
  async function backfillAgentTiers() {
    const agents = registry.alive().filter((agent) => {
      const expected = tierForFamily(agent?.genome?.family);
      return agent.tier !== expected;
    });
    if (agents.length === 0) return;
    let changed = 0;
    for (const agent of agents) {
      try {
        await registry.update(agent.id, { tier: tierForFamily(agent?.genome?.family) });
        changed += 1;
      } catch {
        /* dead/immutable records keep their default tier */
      }
    }
    if (changed > 0) {
      await registry.save();
      log.info('agent tiers aligned to strategy family', { count: changed });
    }
  }

  /**
   * One-time strategy-mix adjustment for a population seeded before the taxonomy existed: if the
   * living population is lopsided (e.g. all momentum/meanrev), deterministically reassign genomes so
   * roughly half the bots trade swing strategies and half trade day strategies. Specs are cleared
   * and strategy-derived names refreshed; ids, ledgers, positions and history are untouched.
   */
  async function rebalanceStrategyMix() {
    const alive = registry.alive();
    if (alive.length < 6) return;
    const targetDayPct = Number(config.strategyMix?.dayPct ?? 0.5);
    const counts = { swing: 0, day: 0 };
    for (const agent of alive) counts[tierForFamily(agent?.genome?.family)] += 1;
    const dayRatio = counts.day / alive.length;
    // v3.2: migrate once when the live mix is more than 5 percentage points away from target.
    if (Math.abs(dayRatio - targetDayPct) <= 0.05) return;
    let changed = 0;
    for (let index = 0; index < alive.length; index += 1) {
      const agent = alive[index];
      const target = targetFamilyForIndex(index, alive.length, targetDayPct);
      if ((agent?.genome?.family ?? null) === target) continue;
      const tier = tierForFamily(target);
      const currentPrimary = String(agent?.genome?.symbol ?? '').toUpperCase();
      const primary = config.symbols.includes(currentPrimary) ? currentPrimary : config.symbols[index % config.symbols.length];
      // Re-derive the basket size for the agent's NEW tier; otherwise a swing→day migration would
      // leave a 3-symbol basket on a day bot (and vice versa) when the baskets marker already exists.
      const symbols = basketForAgent(config, index, tier, primary, agent?.genome?.aggression);
      const genome = { ...(agent.genome ?? {}), family: target, symbol: primary, symbols };
      const patch = { genome, symbols, tier, specId: null, specIds: {} };
      try {
        if (agent.name) {
          const taken = usedNames(registry.all().filter((candidate) => candidate.id !== agent.id));
          patch.name = nextAgentName(genome, taken);
        }
        await registry.update(agent.id, patch);
        changed += 1;
      } catch {
        /* immutable/dead records are skipped */
      }
    }
    if (changed > 0) {
      await registry.save();
      log.info('strategy mix rebalanced', { changed, population: alive.length, before: counts, targetDayPct });
    }
  }

  /**
   * v3.2 one-time basket migration: give every living bot a multi-symbol basket and clear its old
   * single-symbol spec (docs/PORTFOLIO-ANALYTICS.md). Marker `portfolio-v32.json` makes it once.
   */
  async function assignBasketsV32() {
    const marker = path.join(paths.stateDir, 'portfolio-v32.json');
    const already = await readJson(marker, null);
    if (already?.version === 1) return;
    const alive = registry.alive();
    if (!alive.length) return;
    let changed = 0;
    for (let index = 0; index < alive.length; index += 1) {
      const agent = alive[index];
      const tier = agent.tier === 'day' ? 'day' : tierForFamily(agent?.genome?.family);
      const currentPrimary = String(agent?.genome?.symbol ?? '').toUpperCase();
      const primary = config.symbols.includes(currentPrimary) ? currentPrimary : config.symbols[index % config.symbols.length];
      const symbols = basketForAgent(config, index, tier, primary, agent?.genome?.aggression);
      const genome = { ...(agent.genome ?? {}), symbol: primary, symbols };
      try {
        // eslint-disable-next-line no-await-in-loop
        await registry.update(agent.id, { genome, symbols, specId: null, specIds: {} });
        changed += 1;
      } catch {
        /* immutable/dead record */
      }
    }
    if (changed > 0) {
      await registry.save();
      await writeJsonAtomic(marker, { version: 1, at: clock.iso(), changed });
      log.info('multi-symbol baskets assigned', { changed });
    }
  }

  /**
   * One-time v3.0 symbol-coverage migration: dashboards and the option/short playbooks are more
   * useful when part of the population trades affordable underlyings (whole-share shorts and
   * sub-$25 option contracts). Every third living bot (up to two per affordable symbol) is
   * re-pointed at F/SOFI/BAC/INTC; specs recompile and strategy-derived names refresh, while ids,
   * ledgers and existing positions are untouched (positions keep being managed by the exit pass).
   * A state-dir marker makes this idempotent.
   */
  async function introduceAffordableSymbols() {
    if (config.instruments?.enabled !== true) return;
    const affordable = ['F', 'SOFI', 'BAC', 'INTC'].filter((symbol) => config.symbols.includes(symbol));
    if (!affordable.length) return;
    const marker = path.join(paths.stateDir, 'instruments-v3-symbols.json');
    const already = await readJson(marker, null);
    if (already?.version === 1) return;
    const alive = registry.alive();
    if (alive.length < 6) return;
    const target = Math.min(affordable.length * 2, Math.floor(alive.length / 3));
    let assigned = 0;
    for (let index = 0; index < alive.length && assigned < target; index += 1) {
      const agent = alive[index];
      if (index % 3 !== 0) continue;
      const symbol = affordable[assigned % affordable.length];
      if ((agent?.genome?.symbol ?? null) === symbol) {
        assigned += 1;
        continue;
      }
      const genome = { ...(agent.genome ?? {}), symbol };
      try {
        const taken = usedNames(registry.all().filter((candidate) => candidate.id !== agent.id));
        await registry.update(agent.id, {
          genome,
          specId: null,
          name: nextAgentName(genome, taken),
        });
        assigned += 1;
      } catch {
        /* immutable/dead records are skipped */
      }
    }
    if (assigned > 0) {
      await registry.save();
      await writeJsonAtomic(marker, { version: 1, at: clock.iso(), assigned });
      log.info('affordable instrument symbols introduced', { assigned, symbols: affordable });
    }
  }

  /**
   * One-time capital top-up when the operator raises `endowmentUsd` (v3: bots moved from $20 to
   * $50 so short/option/margin tools are usable). The extra capital is REALLOCATED from the
   * unallocated treasury pool, never created: sum(bot equity) + pool must stay equal to broker
   * equity or the Treasurer's reconciliation halts the population. Updates the bot's endowment
   * basis too (so the top-up is not counted as trading profit). Idempotent: no deficit → no move.
   */
  async function capitalizePopulation(accountEquityUsd) {
    const target = Math.max(0, Number(config.endowmentUsd) || 0);
    const alive = registry.alive();
    if (!alive.length || !(target > 0)) return;
    const deficits = alive
      .map((agent) => ({ agent, deficit: round2(target - (Number(agent.endowmentUsd) || 0)) }))
      .filter((entry) => entry.deficit > 0.009);
    if (!deficits.length) return;
    if (typeof ledger.transfer !== 'function' || typeof ledger.anchorToBrokerEquity !== 'function') {
      log.warn('capital top-up skipped: ledger transfer/anchor API not available');
      return;
    }
    const accountEquity = Math.max(0, Number(accountEquityUsd) || 0);
    if (!(accountEquity > 0)) return;
    // The pool only exists after the broker-equity anchor; do it here so the top-up can move money
    // from the unallocated side instead of minting virtual cash.
    if (typeof ledger.isAnchored === 'function' && !ledger.isAnchored()) {
      try {
        ledger.anchorToBrokerEquity(accountEquity);
      } catch {
        /* fall through: pool() returns zero and no top-up happens */
      }
    }
    const cap = accountEquity * Number(config.account?.allocationCapPct ?? 0.8);
    const pool = typeof ledger.pool === 'function' ? ledger.pool() : { poolUsd: 0, allocatedUsd: 0 };
    const totalDeficit = deficits.reduce((sum, entry) => sum + entry.deficit, 0);
    const available = Math.max(0, Math.min(cap - Number(pool.allocatedUsd || 0), Number(pool.poolUsd || 0)));
    const budget = Math.min(totalDeficit, available);
    if (!(budget > 0)) return;
    const scale = budget / totalDeficit;
    let credited = 0;
    let changed = 0;
    for (const { agent, deficit } of deficits) {
      const amount = round2(deficit * scale);
      if (!(amount > 0)) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        ledger.transfer('__treasury__', agent.id, amount, {
          reason: 'v3.0 capital top-up',
          at: clock.now(),
        });
        // eslint-disable-next-line no-await-in-loop
        await registry.update(agent.id, { endowmentUsd: round2((Number(agent.endowmentUsd) || 0) + amount) });
        credited = round2(credited + amount);
        changed += 1;
      } catch (error) {
        log.warn('capital top-up failed', { agentId: agent.id, error: String(error?.message ?? error) });
      }
    }
    if (changed > 0) {
      await ledger.save();
      await registry.save();
      log.info('capital reallocated from treasury pool', { agents: changed, creditedUsd: credited, targetEndowmentUsd: target });
    }
  }

  /**
   * One-time v3.1 cleanup: bots whose cached spec was compiled from an unrelated family/symbol
   * (the old builder fallback could put "Momentum F" on an AMD breakout spec) get their specId
   * cleared so the next due evaluation recompiles a coherent strategy. Agents holding a position
   * keep their opening spec so the exit rules continue to match the trade.
   */
  async function alignSpecsToGenomes() {
    const alive = registry.alive();
    let changed = 0;
    for (const agent of alive) {
      if (!agent.specId) continue;
      const spec = state.specs.get(agent.specId);
      const genome = agent.genome;
      if (!spec || !genome) continue;
      if (spec.symbol === genome.symbol && spec.family === genome.family) continue;
      let hasPosition = false;
      try {
        const book = ledger.book?.(agent.id);
        hasPosition = Boolean(book && Object.keys(book.positions ?? {}).length > 0);
      } catch {
        hasPosition = false;
      }
      if (hasPosition) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        await registry.update(agent.id, { specId: null });
        changed += 1;
      } catch {
        /* immutable/dead record */
      }
    }
    if (changed > 0) {
      await registry.save();
      log.info('misaligned strategy specs cleared', { count: changed });
    }
  }

  /** v3.4 profile counts for a set of agent rows (exposed in status). */
  function aggressionCountsForAgents(agents) {
    const counts = { aggressive: 0, balanced: 0, conservative: 0 };
    for (const agent of agents ?? []) {
      const name = AGGRESSION_PROFILE_NAMES.includes(agent?.genome?.aggression) ? agent.genome.aggression : 'balanced';
      counts[name] += 1;
    }
    return counts;
  }

  /**
   * v3.4: deterministic day-first aggression profiles (docs/AGGRESSIVE-GROWTH.md §1). Flat agents
   * get the profile's basket size and lose their old cached spec so the builder recompiles with the
   * profile multipliers; agents holding a position keep their opening spec/basket for safe exits.
   */
  async function assignAggressionProfilesV34() {
    const marker = path.join(paths.stateDir, 'aggression-v34.json');
    const already = await readJson(marker, null);
    if (already?.version === 1 && already?.skipped !== true) return;
    if (config.aggression?.enabled !== true) {
      // Do NOT persist a skipped marker: the operator must be able to enable the cohort later.
      return;
    }
    const alive = registry.alive();
    if (!alive.length) return;
    const entries = alive.map((agent, index) => ({ id: agent.id, tier: agent.tier === 'swing' ? 'swing' : 'day', index }));
    const assignments = assignAggressionProfiles(config, entries);
    let changed = 0;
    let changedProfiles = 0;
    for (const agent of alive) {
      const aggression = assignments.get(agent.id) ?? 'balanced';
      const tier = agent.tier === 'swing' ? 'swing' : 'day';
      const previous = AGGRESSION_PROFILE_NAMES.includes(agent?.genome?.aggression) ? agent.genome.aggression : null;
      const held = (() => {
        try {
          return Object.keys(ledger.snapshot(agent.id)?.positions ?? {}).length > 0;
        } catch {
          return false;
        }
      })();
      const primary = String(agent?.genome?.symbol ?? '').toUpperCase();
      // Basket sizes follow the profile even for bots holding positions: exits are managed from the
      // book/spec, not restricted by the entry basket. Existing opening specs are kept separately.
      const basket = basketForAgent(config, alive.indexOf(agent), tier, primary, aggression);
      const genome = {
        ...(agent.genome ?? {}),
        aggression,
        symbol: primary && config.symbols.includes(primary) ? primary : (basket[0] ?? primary),
        symbols: basket,
      };
      const patch = { genome, symbols: basket };
      if (!held) {
        patch.specId = null;
        patch.specIds = {};
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        await registry.update(agent.id, patch);
        changed += 1;
      } catch {
        /* immutable/dead records are skipped */
      }
      if (previous !== aggression) changedProfiles += 1;
    }
    await registry.save();
    await writeJsonAtomic(marker, {
      version: 1,
      at: new Date(clock.now()).toISOString(),
      changed,
      profiles: aggressionCountsForAgents(registry.alive()),
    });
    log.info('aggression profiles assigned', { changed, profiles: aggressionCountsForAgents(registry.alive()) });
  }

  /**
   * v3.4 aggressive capital: fund each aggressive bot toward endowment * capitalMultiplier from the
   * treasury pool only, within the allocation cap; recorded as capital, never P&L/reward. One-time.
   */
  async function allocateAggressiveCapitalV34(accountEquityUsd) {
    const marker = path.join(paths.stateDir, 'aggression-capital-v34.json');
    const already = await readJson(marker, null);
    if (already?.version === 1 && already?.skipped !== true) return;
    if (config.aggression?.enabled !== true) return;
    const targetCapital = round2(Math.max(0, Number(config.endowmentUsd) || 0) * Number(config.aggression.capitalMultiplier ?? 1));
    if (!(targetCapital > 0)) return;
    if (typeof ledger.transfer !== 'function' || typeof ledger.anchorToBrokerEquity !== 'function') return;
    const accountEquity = Math.max(0, Number(accountEquityUsd) || 0);
    if (!(accountEquity > 0)) return;
    if (typeof ledger.isAnchored === 'function' && !ledger.isAnchored()) {
      try {
        ledger.anchorToBrokerEquity(accountEquity);
      } catch {
        /* no pool => no top-up */
      }
    }
    const cap = accountEquity * Number(config.account?.allocationCapPct ?? 0.8);
    const pool = typeof ledger.pool === 'function' ? ledger.pool() : { poolUsd: 0, allocatedUsd: 0 };
    const deficits = registry.alive()
      .filter((agent) => (agent?.genome?.aggression ?? 'balanced') === 'aggressive')
      .map((agent) => ({ agent, deficit: round2(targetCapital - (Number(agent.endowmentUsd) || 0)) }))
      .filter((entry) => entry.deficit > 0.009);
    if (!deficits.length) {
      await writeJsonAtomic(marker, { version: 1, at: new Date(clock.now()).toISOString(), migrated: 0, targetCapitalUsd: targetCapital });
      return;
    }
    const desired = round2(deficits.reduce((sum, entry) => sum + entry.deficit, 0));
    const available = round2(Math.max(0, Math.min(
      Number(pool.poolUsd) || 0,
      cap - (Number(pool.allocatedUsd) || 0),
    )));
    const budget = round2(Math.min(desired, available));
    if (!(budget > 0)) {
      log.warn('aggressive capital allocation skipped: no pool/allocation headroom', { desired, available });
      await writeJsonAtomic(marker, { version: 1, at: new Date(clock.now()).toISOString(), migrated: 0, targetCapitalUsd: targetCapital, skipped: true, reason: 'no_pool_or_cap' });
      return;
    }
    const scale = budget / desired;
    let credited = 0;
    let changed = 0;
    const allocations = {};
    for (const { agent, deficit } of deficits) {
      const amount = round2(deficit * scale);
      if (!(amount > 0)) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        ledger.transfer(TREASURY_ID, agent.id, amount, {
          reason: 'v3.4 aggressive capital allocation',
          at: clock.now(),
        });
        // v3.4: expose the top-up explicitly on the agent status (contributed capital only).
        const aggressionCapitalUsd = round2((Number(agent.genome?.aggressionCapitalUsd) || 0) + amount);
        // eslint-disable-next-line no-await-in-loop
        await registry.update(agent.id, {
          endowmentUsd: round2((Number(agent.endowmentUsd) || 0) + amount),
          genome: { ...(agent.genome ?? {}), aggressionCapitalUsd },
        });
        credited = round2(credited + amount);
        changed += 1;
        allocations[agent.id] = aggressionCapitalUsd;
      } catch (error) {
        log.warn('aggressive capital top-up failed', { agentId: agent.id, error: String(error?.message ?? error) });
      }
    }
    if (changed > 0) await ledger.save();
    await registry.save();
    await writeJsonAtomic(marker, {
      version: 1,
      at: new Date(clock.now()).toISOString(),
      migrated: changed,
      targetCapitalUsd: targetCapital,
      creditedUsd: credited,
      allocations,
    });
    log.info('aggressive capital allocated from pool', { agents: changed, creditedUsd: credited, targetCapitalUsd: targetCapital });
  }

  /** v3.4 one-time performance baseline for the annual-return target (informational only). */
  async function ensurePerformanceBaselineV34(accountEquityUsd) {
    const marker = path.join(paths.stateDir, 'growth-v34.json');
    const already = await readJson(marker, null);
    if (already?.version === 1) return;
    let tradingPnlUsd = 0;
    let accountCapitalBase = 0;
    for (const agent of registry.all()) {
      try {
        const book = ledger.snapshot(agent.id);
        tradingPnlUsd += Number(book?.tradingPnlUsd) || 0;
        accountCapitalBase += Number(book?.capitalContributionsUsd) || 0;
      } catch {
        /* ignore */
      }
    }
    const pool = typeof ledger.pool === 'function' ? ledger.pool() : { poolUsd: 0 };
    await writeJsonAtomic(marker, {
      version: 1,
      at: new Date(clock.now()).toISOString(),
      baselineAccountEquityUsd: round2(Number(accountEquityUsd) || 0),
      baselineTradingPnlUsd: round2(tradingPnlUsd),
      accountCapitalBase: round2(accountCapitalBase + (Number(pool.poolUsd) || 0)),
      targetAnnualReturnPct: Number(config.targets?.annualReturnPct ?? 0.5),
    });
    log.info('growth performance baseline recorded', {
      baselineAccountEquityUsd: round2(Number(accountEquityUsd) || 0),
      baselineTradingPnlUsd: round2(tradingPnlUsd),
    });
  }

  async function init() {
    if (state.initialized) return;
    await ensureDir(paths.stateDir);
    await ensureDir(paths.specsDir);
    await registry.load();
    await ledger.load();
    // v3.3: rewards history must be loaded before the fair-capital migration, and the migration must
    // run before day-stats are anchored so daily-loss baselines use trading P&L (not the legacy
    // endowment-based fallback). New genesis records are created with capitalVersion=2 later.
    await rewards.load();
    await migrateCapitalBasisV33();
    await loadDayStats(clock.now());
    if (config.analytics?.enabled !== false) {
      try {
        await analytics.load({ traceFile: paths.traces, fills: collectFills(), nowMs: clock.now() });
      } catch (error) {
        log.warn('analytics history load failed', { error: String(error?.message ?? error) });
      }
    }
    await researcher.init();
    await botAgents.init();
    await rankings.load();
    // Reload compiled specs from disk so a restart does not silently drop strategies.
    try {
      const specFiles = (await fsp.readdir(paths.specsDir)).filter((file) => file.endsWith('.json'));
      for (const file of specFiles) {
        const spec = await readJson(path.join(paths.specsDir, file), null);
        if (spec && spec.specId) state.specs.set(spec.specId, spec);
      }
    } catch {
      /* specs dir may be missing on a first run */
    }
    const account = await broker.getAccount();
    await seedGenesis(Number(account?.equityUsd) || 0);
    await backfillAgentNames();
    await backfillAgentTiers();
    await rebalanceStrategyMix();
    await introduceAffordableSymbols();
    await assignBasketsV32();
    await assignAggressionProfilesV34();
    await capitalizePopulation(Number(account?.equityUsd) || 0);
    await allocateAggressiveCapitalV34(Number(account?.equityUsd) || 0);
    await ensurePerformanceBaselineV34(Number(account?.equityUsd) || 0);
    await alignSpecsToGenomes();
    state.initialized = true;
    const snapshot = await buildSnapshot({ account, treasury: null, halted: false, haltReasons: [] });
    await writeStateFile(snapshot);
    log.info('automaton ready', {
      mode: config.mode,
      population: registry.population(),
      accountEquityUsd: round2(Number(account?.equityUsd) || 0),
    });
  }

  // -------------------------------------------------------------------------
  // the cycle
  // -------------------------------------------------------------------------

  /**
   * Run the isolated research sidecar for one cycle (cheap; also used by the off-hours
   * maintenance pass so pre-open/post-close briefings still fire when trading is paused).
   */
  async function runResearchPhase(trace, marketClock, halted = false) {
    if (halted) return;
    try {
      const researchRun = await researcher.tick({ marketClock });
      trace.research = {
        enabled: researchRun.enabled,
        configured: researchRun.configured,
        due: researchRun.due,
        ran: researchRun.ran.length,
        deferred: researchRun.deferred ?? 0,
        skipped: researchRun.skipped,
        errors: researchRun.ran.filter((entry) => entry.error).length,
        budgetUsd: round4(researchRun.ran.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0)),
      };
      if (!researchRun.enabled || !researchRun.configured) {
        trace.research.note = !researchRun.enabled ? 'disabled by config' : 'no LLM generator configured';
      }
      if (researchRun.paused) {
        trace.research.paused = true;
        trace.research.pausedUntil = researchRun.pausedUntil ?? null;
        trace.research.note = researchRun.note ?? 'paused after provider error';
      }
      if ((researchRun.ran ?? []).some((entry) => entry.costUsd > 0)) await ledger.save();
    } catch (error) {
      trace.errors.push({ role: 'research', ...errorInfo(error) });
    }
  }

  async function tick() {
    if (state.ticking) return state.lastTrace ?? { skipped: 'tick_in_progress' };
    state.ticking = true;
    const startedAt = clock.now();
    const tickId = newId('tick');
    const trace = {
      tickId,
      at: new Date(startedAt).toISOString(),
      mode: config.mode,
      durationMs: 0,
      halted: false,
      haltReasons: [],
      account: null,
      treasury: null,
      market: { symbols: 0, bars: 0, quotes: 0 },
      prospector: null,
      research: null,
      builds: [],
      executions: [],
      replication: null,
      rewards: null,
      deaths: [],
      errors: [],
    };
    try {
      if (!state.initialized) await init();

      // D11 kill switch: checked before anything can spend or trade.
      try {
        brakes.assertKillSwitchClear();
      } catch (error) {
        trace.halted = true;
        trace.haltReasons.push(errorInfo(error).code ?? 'KILL_SWITCH');
        state.lastTrace = trace;
        return trace;
      }

      // Re-sync with disk before spending or trading: the external Reaper may have killed
      // agents and swept their residual cash since the last cycle. Disk is the truth; this
      // in-memory population must never keep trading an agent the Reaper has executed.
      try {
        await registry.load();
        await ledger.load();
      } catch (error) {
        trace.errors.push({ role: 'store', ...errorInfo(error) });
      }
      for (const agentId of [...state.condemned]) {
        if (registry.get(agentId)?.status === 'dead') state.condemned.delete(agentId);
      }
      state.ticks += 1;

      // 1. market snapshot (one data read for the whole population).
      // The broker clock is authoritative for D3: a weekday time-window check alone would
      // happily trade on a Saturday. A clock failure is not fatal (sim has none) but it
      // leaves marketOpen unknown, and the brakes then fall back to the window check.
      let marketClock = null;
      try {
        marketClock = await broker.getClock?.();
      } catch (error) {
        trace.errors.push({ role: 'clock', ...errorInfo(error) });
      }
      const marketOpen = marketClock && typeof marketClock.isOpen === 'boolean' ? marketClock.isOpen : null;
      state.lastMarketClock = marketClock;
      state.lastMarketOpen = marketOpen;
      trace.marketOpen = marketOpen;
      if (marketOpen === false) {
        // Still price the population and record exits, but no new entries: the brakes get
        // marketOpen=false and deny every order with D3.
        trace.marketClosed = true;
      }
      const tradingHoursOnly = config.engine?.tradingHoursOnly === true;
      if (tradingHoursOnly && marketOpen === false) {
        // Off-hours maintenance pass (docs/RUNBOOK §8b): no market-data fetch, no per-cycle
        // charges, no prospector/builder/executor/replication — only the research sidecar
        // (so pre-open/post-close briefings still fire) and a status snapshot. This keeps the
        // price-monitoring loop inside trading hours while the engine stays warm.
        trace.tradingSkipped = true;
        trace.market = { symbols: 0, bars: 0, quotes: 0, skipped: true };
        await runResearchPhase(trace, marketClock, false);
        state.lastTickAt = new Date(clock.now()).toISOString();
        state.lastTrace = trace;
        state.lastError = null;
        let account = null;
        try {
          account = await broker.getAccount?.();
        } catch {
          account = null;
        }
        const snapshot = await buildSnapshot({
          account,
          treasury: state.lastTreasury,
          halted: false,
          haltReasons: [],
        });
        await writeStateFile(snapshot);
        trace.durationMs = clock.now() - startedAt;
        await appendTrace(trace);
        return trace;
      }
      // In sim mode the synthetic market only moves when advanced, so each cycle is a
      // new bar — otherwise every cycle would see identical signals and never trade.
      if (config.mode === 'sim' && typeof broker.advanceBar === 'function') {
        broker.advanceBar(1);
      }
      // One bars fetch per timeframe lane (day/swing); identical timeframes share one fetch.
      const cadence = resolveExecutionCadence(config);
      const laneTimeframes = [...new Set([cadence.day.timeframe, cadence.swing.timeframe, config.data.timeframe])];
      const barsByTimeframe = new Map();
      for (const laneTimeframe of laneTimeframes) {
        // eslint-disable-next-line no-await-in-loop
        const laneBars = await broker.getBars({
          symbols: config.symbols,
          timeframe: laneTimeframe,
          feed: config.data.feed ?? 'iex',
          limit: Math.min(Number(config.data.lookbackBars) || 60, 500),
        });
        barsByTimeframe.set(laneTimeframe, laneBars ?? {});
      }
      const bars = barsByTimeframe.get(config.data.timeframe) ?? barsByTimeframe.get(cadence.day.timeframe) ?? {};
      const prices = pricesFromBars(bars);
      const quotes = await readQuotes(broker, config.symbols, prices, config.data.feed ?? 'iex');
      trace.market = {
        symbols: Object.keys(prices).length,
        bars: Object.values(bars ?? {}).reduce((n, series) => n + (Array.isArray(series) ? series.length : 0), 0),
        quotes: Object.keys(quotes).length,
        cadence: { day: cadence.day, swing: cadence.swing },
      };
      state.lastPrices = prices;
      state.lastQuotes = quotes;

      // 2. metabolism: charge every living, non-condemned agent for this cycle
      const aliveAgents = registry.alive().filter((agent) => !state.condemned.has(agent.id));
      for (const agent of aliveAgents) await chargeCycleCosts(agent);
      await ledger.save();

      // 3. TREASURER prices the population, issues mandates and verdicts
      const dayStats = {};
      for (const agent of aliveAgents) {
        const eq = ledger.equity(agent.id, prices);
        const stored = state.dayStats.agents[agent.id] ?? { ordersCount: 0, startEquityUsd: null };
        if (stored.startEquityUsd == null) stored.startEquityUsd = round2(eq.equityUsd);
        const tradingPlUsd = Number.isFinite(Number(eq.tradingPnlUsd))
          ? round2(eq.tradingPnlUsd)
          : round2(eq.equityUsd - Number(eq.capitalContributionsUsd ?? 0));
        if (!Number.isFinite(Number(stored.startTradingPlUsd))) stored.startTradingPlUsd = tradingPlUsd;
        state.dayStats.agents[agent.id] = stored;
        dayStats[agent.id] = {
          dayKey: state.dayStats.dayKey,
          ordersCount: stored.ordersCount ?? 0,
          startEquityUsd: round2(stored.startEquityUsd),
          startTradingPlUsd: round2(stored.startTradingPlUsd),
          // v3.3: daily-loss is measured on TRADING P&L only. Reward capital/top-ups raise equity and
          // contributed capital equally and must never look like a daily gain or a daily loss.
          pnlUsd: round2(tradingPlUsd - round2(stored.startTradingPlUsd)),
        };
        // Persist the P&L too: the external Reaper re-derives daily_loss_limit from this
        // file, so a fatal verdict must be executable outside the engine.
        stored.pnlUsd = dayStats[agent.id].pnlUsd;
        stored.startTradingPlUsd = dayStats[agent.id].startTradingPlUsd;
        stored.dayKey = state.dayStats.dayKey;
      }
      const treasuryView = await treasurer.tick({ prices, dayStats });
      state.lastTreasury = treasuryView;
      trace.account = treasuryView.account;
      trace.treasury = {
        state: treasuryView.state,
        runwayHours: treasuryView.runwayHours,
        burnPerHourUsd: treasuryView.burnPerHourUsd,
        cycleBudgetUsd: treasuryView.cycleBudgetUsd,
        surplus7dUsd: treasuryView.surplus7dUsd,
        mayReplicate: treasuryView.mayReplicate,
        allocatedUsd: treasuryView.allocatedUsd,
        reconciliation: treasuryView.reconciliation,
        halted: treasuryView.halted,
      };
      trace.halted = Boolean(treasuryView.halted);
      trace.haltReasons = treasuryView.haltReasons ?? [];

      for (const verdict of treasuryView.verdicts ?? []) {
        state.condemned.add(verdict.agentId);
        trace.deaths.push({ agentId: verdict.agentId, cause: verdict.cause, finalEquityUsd: verdict.finalEquityUsd });
      }
      if ((treasuryView.verdicts ?? []).length > 0) {
        await writeJsonAtomic(paths.deaths, { at: clock.iso(), verdicts: treasuryView.verdicts });
      }

      // In sim mode there is no separate broker process to share: the engine executes its
      // own verdicts in-process (DEMO MODE ONLY). Paper/live never take this path — their
      // deaths are executed by the external Reaper process from persisted state.
      if (config.mode === 'sim') {
        try {
          state.inProcessReaper = state.inProcessReaper
            ?? createReaper({ broker, registry, ledger, journal, config, paths, clock });
          const swept = await state.inProcessReaper.sweep({ prices });
          trace.deathsExecuted = (swept.killed ?? []).map((entry) => ({
            agentId: entry.agentId,
            cause: entry.cause,
            liquidated: (entry.liquidated ?? []).length,
            sweptUsd: entry.sweptUsd ?? 0,
          }));
          for (const killedAgent of swept.killed ?? []) state.condemned.delete(killedAgent.agentId);
          if ((swept.skipped ?? []).some((entry) => String(entry.reason ?? '').startsWith('kill_failed'))) {
            trace.errors.push({ role: 'reaper', code: 'KILL_SETTLE', message: 'one or more sim kills failed to settle' });
          }
        } catch (error) {
          trace.errors.push({ role: 'reaper', ...errorInfo(error) });
        }
      }

      // 4. PROSPECTOR: dated-proof hypotheses (skipped entirely while halted)
      let hypotheses = [];
      if (!treasuryView.halted) {
        try {
          const prospected = await prospector.run({ budgetUsd: treasuryView.cycleBudgetUsd });
          hypotheses = prospected?.hypotheses ?? [];
          trace.prospector = {
            hypotheses: hypotheses.length,
            spentUsd: prospected?.spentUsd ?? 0,
            dataCalls: prospected?.dataCalls ?? 0,
            rejected: (prospected?.rejected ?? []).length,
          };
        } catch (error) {
          trace.errors.push({ role: 'prospector', ...errorInfo(error) });
        }
      }

      // 5. BUILDER + EXECUTOR per living agent, inside the Treasurer mandate.
      //    Each bot belongs to an execution tier (docs/RUNBOOK §8b):
      //      day   — full analysis on the intraday cadence (default every 60 s)
      //      swing — full analysis on the mid/long-term cadence (default every hour)
      //    Non-due swing bots with an open position still get an exit-only risk pass every cycle,
      //    so stops/targets/research ALERT are honoured even between their hourly decisions.
      const agentViews = new Map((treasuryView.agentViews ?? []).map((view) => [view.agentId, view]));
      const usedPairs = new Set();
      const cadenceNowMs = clock.now();
      for (const agent of registry.alive()) {
        if (state.condemned.has(agent.id)) continue;
        const mandate = treasuryView.mandates?.[agent.id];
        const view = agentViews.get(agent.id);
        if (!mandate || !view) continue;
        if (treasuryView.halted && !mandate.allowExitOnly) continue;

        const tier = agent.tier === 'swing' ? 'swing' : 'day';
        const tierCadence = cadence[tier];
        // When no cadence block is configured the legacy behaviour is preserved: every agent is
        // analysed every cycle (tests/CLI/sim compatibility). Tier scheduling activates only with
        // an explicit `cadence` config (the running paper profile sets one).
        const cadenceConfigured = Boolean(config.cadence);
        const lastAnalysisMs = state.lastAnalysisAt.get(agent.id) ?? 0;
        const due = !cadenceConfigured
          || lastAnalysisMs === 0
          || cadenceNowMs - lastAnalysisMs >= tierCadence.intervalSec * 1000;
        const agentBook = ledger.snapshot(agent.id);
        const hasPosition = Object.keys(agentBook?.positions ?? {}).length > 0;
        if (!due && !hasPosition) {
          trace.executions.push({
            agentId: agent.id,
            tier,
            skipped: 'cadence_wait',
            nextInSec: Math.max(1, Math.ceil((tierCadence.intervalSec * 1000 - (cadenceNowMs - lastAnalysisMs)) / 1000)),
            detail: [{ type: 'cadence_wait' }],
          });
          continue;
        }
        const riskOnly = !due && hasPosition;

        let specs = [];
        let primary = null;
        let built = null;
        if (due) {
          built = await ensureSpecs(agent, hypotheses, treasuryView.cycleBudgetUsd, usedPairs);
          if (!built) {
            trace.builds.push({ agentId: agent.id, specId: null, skipped: 'no_hypothesis' });
            continue;
          }
          if (built.__noMatch) {
            // No hypothesis for this bot's basket family/symbols this cycle. Wait for a coherent
            // setup instead of trading a different bot's strategy.
            trace.builds.push({ agentId: agent.id, specId: null, skipped: 'no_matching_hypothesis' });
            continue;
          }
          if (built.__compileError) {
            trace.builds.push({ agentId: agent.id, specId: null, error: built.__compileError.code });
            continue;
          }
          specs = built.specs;
          primary = built.primary;
        } else {
          // Risk-only pass: reuse every spec that may have opened a position (never rebuild
          // mid-position). The executor still manages ALL held positions.
          const ids = new Set(
            [agent.specId, ...Object.values(isPlainObject(agent.specIds) ? agent.specIds : {})].filter(Boolean),
          );
          specs = [...ids].map((id) => state.specs.get(id)).filter(Boolean);
          primary = specs.find((spec) => spec.specId === agent.specId) ?? specs[0] ?? null;
          if (!specs.length) {
            trace.executions.push({ agentId: agent.id, tier, skipped: 'no_spec_risk_pass', detail: [{ type: 'cadence_wait' }] });
            continue;
          }
        }
        if (!primary || specs.length === 0) continue;

        trace.builds.push({
          agentId: agent.id,
          specId: primary.specId,
          symbol: primary.symbol,
          family: primary.family,
          specs: specs.map((spec) => `${spec.symbol}:${spec.specId}`),
          basket: basketSymbols(agent),
          compiled: built ? !built.cached : false,
          tier,
          riskOnly,
        });
        const aggressionActive = config.aggression?.enabled === true;
        const aggressionName = aggressionActive && AGGRESSION_PROFILE_NAMES.includes(agent?.genome?.aggression)
          ? agent.genome.aggression
          : 'balanced';
        const aggressionProfile = resolveAggressionProfile(config, aggressionName);
        const portfolioLimits = aggressionActive
          ? {
              maxOpenPositions: tier === 'day'
                ? Number(aggressionProfile.maxOpenPositionsDay) || Number(config.portfolio?.maxOpenPositionsDay) || 5
                : Number(aggressionProfile.maxOpenPositionsSwing) || Number(config.portfolio?.maxOpenPositionsSwing) || 3,
              maxOrdersPerCycle: Number(aggressionProfile.maxOrdersPerCycle)
                || Number(config.portfolio?.maxOrdersPerCycle)
                || 2,
            }
          : {
              // v3.3 compatibility when the v3.4 cohort is disabled: honour operator portfolio limits.
              maxOpenPositions: tier === 'day'
                ? Number(config.portfolio?.maxOpenPositionsDay) || 5
                : Number(config.portfolio?.maxOpenPositionsSwing) || 3,
              maxOrdersPerCycle: Number(config.portfolio?.maxOrdersPerCycle) || 2,
            };
        const executorProfile = aggressionActive
          ? {
              aggression: aggressionName,
              policySizeFloor: Number(aggressionProfile.policySizeFloor) || 0,
              respectStandDown: aggressionProfile.respectStandDown !== false,
            }
          : { aggression: 'balanced', policySizeFloor: 0, respectStandDown: true };
        try {
          const result = await executor.run({
            agent,
            // Legacy single-spec field retained for compatibility; the portfolio executor uses
            // `specs` when present and still supports spec-only callers/tests.
            spec: primary,
            specs,
            portfolio: portfolioLimits,
            profile: executorProfile,
            mandate,
            quotes,
            // One market read per cycle per timeframe lane: the whole population shares it.
            // Each cadence tier evaluates bar-based rules on its own timeframe lane.
            bars: barsByTimeframe.get(tierCadence.timeframe) ?? bars,
            timeframe: tierCadence.timeframe,
            riskOnly,
            dayStats: dayStats[agent.id],
            now: startedAt,
            marketOpen,
            marketClock,
            // Fresh per-agent briefing (null when missing/stale/disabled); the executor may
            // veto entries, scale size or force an exit — it can never place orders itself.
            research: researcher.latest(agent.id),
            // The bot's own agent policy (stance/size/exit pressure); null when missing/stale.
            policy: botAgents.policy(agent.id),
          });
          if (due) state.lastAnalysisAt.set(agent.id, cadenceNowMs);
          trace.executions.push({
            agentId: agent.id,
            specId: primary.specId,
            specs: specs.length,
            basket: basketSymbols(agent),
            aggression: aggressionName,
            tier,
            riskOnly,
            actions: result?.actions?.length ?? 0,
            orders: result?.orders?.length ?? 0,
            denied: result?.denied?.length ?? 0,
            spentUsd: result?.spentUsd ?? 0,
            detail: (result?.actions ?? []).slice(0, 6).map((action) => ({
              type: action.type,
              symbol: action.symbol,
              reason: action.reason,
            })),
          });
          const statsEntry = state.dayStats.agents[agent.id] ?? {
            ordersCount: 0,
            startEquityUsd: view.equityUsd,
            startTradingPlUsd: (() => {
              try {
                return round2(Number(ledger.snapshot(agent.id)?.tradingPlUsd) || 0);
              } catch {
                return 0;
              }
            })(),
          };
          statsEntry.ordersCount = (statsEntry.ordersCount ?? 0) + (result?.orders?.length ?? 0);
          statsEntry.startEquityUsd = statsEntry.startEquityUsd ?? round2(view.equityUsd);
          if (!Number.isFinite(Number(statsEntry.startTradingPlUsd))) {
            try {
              statsEntry.startTradingPlUsd = round2(Number(ledger.snapshot(agent.id)?.tradingPlUsd) || 0);
            } catch {
              statsEntry.startTradingPlUsd = 0;
            }
          }
          state.dayStats.agents[agent.id] = statsEntry;
          if (result?.denied?.length) {
            for (const denial of result.denied.slice(0, 5)) {
              trace.errors.push({
                role: 'executor',
                agentId: agent.id,
                code: denial.code,
                message: denial.reason ?? 'brake denied',
              });
            }
          }
        } catch (error) {
          trace.errors.push({ role: 'executor', agentId: agent.id, ...errorInfo(error) });
        }
      }
      await saveDayStats();
      // Persist spec assignments: ensureSpec() updated the registry in memory; without this
      // save a restart (and the next cycle's disk re-sync) would forget every agent's spec.
      await registry.save();
      await ledger.save();

      // 6. RANKINGS + REWARDS: period leaderboards and operator-configured payouts.
      // Rankings are bookkeeping snapshots (no trades). Rewards move virtual cash from the
      // treasury pool to the top-3 agents at period boundaries; no broker transfer exists.
      let rankingsView = null;
      try {
        const nowMs = clock.now();
        const equityByAgent = {};
        const riskByAgent = {};
        for (const agent of registry.all()) {
          const view = agentViews.get(agent.id);
          const snapshot = ledger.snapshot ? ledger.snapshot(agent.id) : null;
          const capitalUsd = Math.max(0, Number(snapshot?.capitalContributionsUsd) || 0);
          const equityUsd = Number(view?.equityUsd) || 0;
          equityByAgent[agent.id] = {
            name: agent.name ?? agent.id,
            equityUsd,
            trades: Number(snapshot?.trades) || 0,
            // v3.3 fair period P&L: reward capital is a contribution, not profit.
            tradingPlUsd: Number.isFinite(Number(snapshot?.tradingPlUsd))
              ? round2(snapshot.tradingPlUsd)
              : round2(equityUsd - capitalUsd),
            capitalUsd: round2(capitalUsd),
          };
          riskByAgent[agent.id] = {
            // Fair risk gate: also include the trading loss relative to CONTRIBUTED capital, so a
            // rewarded bot cannot hide a trading drawdown behind reward-inflated equity.
            drawdownPct: Math.max(
              Number.isFinite(Number(view?.drawdownPct)) ? Number(view.drawdownPct) : 0,
              capitalUsd > 0 ? Math.max(0, (capitalUsd - equityUsd) / capitalUsd) : 0,
            ),
            tradingPnlUsd: equityByAgent[agent.id].tradingPlUsd,
          };
        }
        // Payout for a completed period must be ranked BEFORE this tick records the new
        // period's baselines. Probe an instant inside the completed period so the stored
        // baselines/last observations of that period are still in scope.
        const due = operatorRewardsConfig.enabled === true ? rewards.duePeriod(nowMs) : null;
        if (due) {
          let payoutRankings = null;
          try {
            const completedEndMs = periodKeyEndMs(due.period, due.periodKey);
            payoutRankings = rankings.compute({
              atMs: Number.isFinite(completedEndMs) ? completedEndMs - 1 : nowMs - 1,
              stored: true,
            });
          } catch {
            payoutRankings = rankings.compute({ atMs: nowMs, equityByAgent });
          }
          const account = treasuryView.account ?? {};
          const pool = typeof ledger.pool === 'function' ? ledger.pool() : { poolUsd: 0, allocatedUsd: 0 };
          const allocationCapUsd = Number(account.equityUsd || 0) * Number(config.account?.allocationCapPct ?? 0.8);
          const allocationCapRemainingUsd = Math.max(0, allocationCapUsd - Number(pool.allocatedUsd || 0));
          const payout = await rewards.apply({
            due,
            rankings: payoutRankings,
            accountCashUsd: Number(account.cashUsd ?? pool.poolUsd ?? 0),
            poolUsd: Number(pool.poolUsd || 0),
            allocationCapRemainingUsd,
            // v3.3: only period TRADING performance can win; drawdown gate from the risk views.
            riskByAgent,
            ledger,
            nowMs,
          });
          await rewards.save();
          if (payout?.applied) await ledger.save();
          trace.rewards = {
            period: due.period,
            periodKey: due.periodKey,
            basis: payout?.basis ?? operatorRewardsConfig.basis ?? 'trading-performance',
            budgetUsd: payout?.budgetUsd ?? 0,
            winners: payout?.winners ?? [],
            skipped: payout?.skipped ?? false,
          };
        } else {
          trace.rewards = { period: operatorRewardsConfig.period ?? null, due: false };
        }
        await rankings.record({ atMs: nowMs, equityByAgent });
        rankingsView = rankings.compute({ atMs: nowMs, equityByAgent });
        await rankings.save();
      } catch (error) {
        trace.errors.push({ role: 'rewards', ...errorInfo(error) });
      }

      // 7. RESEARCH: per-agent isolated hourly news briefing (docs/RESEARCH.md).
      // Runs AFTER entries/exits so LLM latency (up to ~1 min for a batch) can never delay an
      // order; a due briefing becomes visible to the next cycle's executor (briefings stay
      // fresh for maxAgeSec = 2 h, so a 5-minute lag is irrelevant for hourly news).
      // It never trades, never reads another agent's book, and each briefing is paid for by
      // the agent's own ledger. Halted treasuries skip research (no spend while reconciling).
      await runResearchPhase(trace, marketClock, treasuryView.halted);

      // 7b. BOT AGENTS: each due bot reviews its own strategy in isolation and writes a policy the
      // Executor applies on the next cycle. Runs after execution (no order waits on a model turn)
      // and after research (the review sees this cycle's briefing). Cost is paid by the bot itself.
      try {
        const agentRun = await botAgents.tick({
          market: { prices: state.lastPrices ?? {}, quotes: state.lastQuotes ?? {}, marketOpen },
          // Broker capability facts: the bot agent needs to know fractional long stock is always
          // allowed and that shorts/margin may be disabled by the paper account itself.
          account: treasuryView?.account ?? null,
        });
        trace.agents = {
          enabled: agentRun.enabled,
          configured: agentRun.configured,
          due: agentRun.due,
          reviewed: agentRun.reviewed.length,
          deferred: agentRun.deferred ?? 0,
          skipped: agentRun.skipped,
          errors: agentRun.reviewed.filter((entry) => entry.error).length,
          budgetUsd: round4(agentRun.reviewed.reduce((sum, entry) => sum + (entry.costUsd ?? 0), 0)),
        };
        if (!agentRun.enabled || !agentRun.configured) {
          trace.agents.note = !agentRun.enabled ? 'disabled by config' : 'no LLM generator configured';
        }
        if (agentRun.paused) {
          trace.agents.paused = true;
          trace.agents.note = agentRun.note ?? 'paused after provider error';
        }
        if ((agentRun.reviewed ?? []).some((entry) => entry.costUsd > 0)) await ledger.save();
      } catch (error) {
        trace.errors.push({ role: 'agents', ...errorInfo(error) });
      }

      // 8. REPLICATOR: only when the Treasurer's gate says so, one mutation, cap enforced
      if (treasuryView.mayReplicate && !treasuryView.halted) {
        const candidates = registry
          .alive()
          .filter((agent) => !state.condemned.has(agent.id))
          .map((agent) => ({ agent, view: agentViews.get(agent.id) }))
          .filter((entry) => entry.view && Number(entry.view.equityUsd) > 0)
          .sort((a, b) => (b.view.net7dUsd ?? 0) - (a.view.net7dUsd ?? 0));
        for (const candidate of candidates) {
          try {
            const spawned = await replicator.spawn(candidate.agent.id, treasuryView);
            trace.replication = {
              childId: spawned?.child?.id ?? spawned?.childId ?? null,
              parentId: candidate.agent.id,
              mutation: spawned?.mutation ?? null,
              lessons: spawned?.lessonCount ?? 0,
            };
            break;
          } catch (error) {
            const info = errorInfo(error);
            if (info.code === 'POPULATION_CAP' || info.code === 'REPLICATION_DENIED') {
              trace.replication = { blocked: info.code, message: info.message };
              break;
            }
            trace.errors.push({ role: 'replicator', ...info });
          }
        }
      }

      // 7. snapshot + trace
      // Mark completion BEFORE the snapshot: the persisted state.json (what the panel and
      // `automaton_status` read) must show this tick, not the previous one. A successful
      // cycle also clears a transient lastError (e.g. a one-off Windows file-lock retry), so
      // the panel does not keep showing a stale failure forever.
      state.lastTickAt = new Date(clock.now()).toISOString();
      state.lastTrace = trace;
      state.lastError = null;
      const snapshot = await buildSnapshot({
        account: treasuryView.account,
        treasury: treasuryView,
        halted: treasuryView.halted,
        haltReasons: treasuryView.haltReasons,
      });
      await writeStateFile(snapshot);
      trace.durationMs = clock.now() - startedAt;
      await appendTrace(trace);
      return trace;
    } catch (error) {
      state.errors += 1;
      state.lastError = errorInfo(error);
      trace.errors.push({ role: 'orchestrator', ...errorInfo(error) });
      trace.durationMs = clock.now() - startedAt;
      state.lastTrace = trace;
      log.error('tick failed', state.lastError);
      throw error;
    } finally {
      state.ticking = false;
    }
  }

  // -------------------------------------------------------------------------
  // v3.3 fair capital accounting + performance rewards
  // -------------------------------------------------------------------------

  /** Lifetime reward capital by agent, from the rewards state (lifetime map, else history sum). */
  function lifetimeRewardsMap() {
    const out = {};
    try {
      const state = rewards.getState?.() ?? {};
      if (state.lifetime && typeof state.lifetime === 'object') {
        for (const [agentId, amount] of Object.entries(state.lifetime)) {
          const value = Number(amount);
          if (agentId && Number.isFinite(value) && value > 0) out[agentId] = round2(value);
        }
        if (Object.keys(out).length > 0) return out;
      }
      for (const entry of Array.isArray(state.history) ? state.history : []) {
        for (const winner of Array.isArray(entry?.winners) ? entry.winners : []) {
          const value = Number(winner?.amountUsd);
          if (!winner?.agentId || !Number.isFinite(value) || value <= 0) continue;
          out[winner.agentId] = round2((out[winner.agentId] ?? 0) + value);
        }
      }
    } catch {
      /* rewards state unavailable: no lifetime map */
    }
    return out;
  }

  /** Per-agent lifetime reward capital (ledger is authoritative after migration). */
  function lifetimeRewardsFor(agentId, book = null) {
    try {
      if (typeof rewards.lifetimeForAgent === 'function') {
        const value = Number(rewards.lifetimeForAgent(agentId));
        if (Number.isFinite(value) && value >= 0) return round2(value);
      }
    } catch {
      /* fall back to ledger/state */
    }
    const ledgerValue = Number(book?.rewardCapitalUsd);
    if (Number.isFinite(ledgerValue) && ledgerValue >= 0) return round2(ledgerValue);
    return round2(lifetimeRewardsMap()[agentId] ?? 0);
  }

  /** Reward history rows for one agent from the persisted rewards state. */
  function rewardHistoryFor(agentId) {
    try {
      if (typeof rewards.historyForAgent === 'function') {
        const rows = rewards.historyForAgent(agentId);
        if (Array.isArray(rows)) return rows;
      }
    } catch {
      /* fall back to raw state */
    }
    const rows = [];
    try {
      const state = rewards.getState?.() ?? {};
      for (const entry of Array.isArray(state.history) ? state.history : []) {
        for (const winner of Array.isArray(entry?.winners) ? entry.winners : []) {
          if (winner?.agentId !== agentId) continue;
          rows.push({
            period: entry.period ?? null,
            periodKey: entry.periodKey ?? null,
            at: entry.at ?? null,
            rank: winner.rank ?? null,
            amountUsd: round2(winner.amountUsd ?? 0),
            share: winner.share ?? winner.percent ?? null,
            periodTradingPnlUsd: winner.periodTradingPnlUsd ?? null,
            periodTradingPnlPct: winner.periodTradingPnlPct ?? null,
          });
        }
      }
    } catch {
      /* ignore */
    }
    return rows;
  }

  /**
   * One-time v3.3 migration (docs/FAIR-PNL-REWARDS.md §7): give every legacy ledger record a fair
   * capital basis = registry endowment + lifetime reward payouts. Reward capital is classified as
   * capital, never profit. Idempotent via `capitalVersion` and the capital-v33 marker.
   */
  async function migrateCapitalBasisV33() {
    const marker = path.join(paths.stateDir, 'capital-v33.json');
    const already = await readJson(marker, null);
    if (already?.version === 2) return;
    if (typeof ledger.setCapitalBasis !== 'function' || typeof ledger.hasCapitalAccounting !== 'function') {
      log.warn('capital basis migration skipped: ledger capital APIs unavailable');
      return;
    }
    const lifetime = lifetimeRewardsMap();
    let migrated = 0;
    let lifetimeTotal = 0;
    for (const agent of registry.all()) {
      if (ledger.hasCapitalAccounting(agent.id)) continue;
      let baseCapitalUsd = Math.max(0, Number(agent.endowmentUsd) || 0);
      if (!(baseCapitalUsd > 0)) {
        try {
          baseCapitalUsd = Math.max(0, Number(ledger.snapshot(agent.id)?.endowmentUsd) || 0);
        } catch {
          baseCapitalUsd = 0;
        }
      }
      const rewardCapitalUsd = Math.max(0, Number(lifetime[agent.id]) || 0);
      try {
        // eslint-disable-next-line no-await-in-loop
        await ledger.setCapitalBasis(agent.id, {
          baseCapitalUsd,
          rewardCapitalUsd,
          reason: 'v3.3 fair capital basis migration',
          at: clock.now(),
        });
        migrated += 1;
        lifetimeTotal += rewardCapitalUsd;
      } catch (error) {
        log.warn('capital basis migration failed', { agentId: agent.id, error: String(error?.message ?? error) });
      }
    }
    if (migrated > 0) await ledger.save();
    await writeJsonAtomic(marker, {
      version: 2,
      at: new Date(clock.now()).toISOString(),
      migrated,
      lifetimeRewardsUsd: round2(lifetimeTotal),
    });
    log.info('fair capital basis migrated', { agents: migrated, lifetimeRewardsUsd: round2(lifetimeTotal) });
  }

  // -------------------------------------------------------------------------
  // snapshot for UI / tools
  // -------------------------------------------------------------------------

  async function buildSnapshot({ account, treasury, halted, haltReasons }) {
    const alive = registry.alive();
    const dead = registry.dead();
    const views = new Map((treasury?.agentViews ?? []).map((view) => [view.agentId, view]));
    const marks = state.lastPrices && typeof state.lastPrices === 'object' ? state.lastPrices : {};
    // Execution cadence for the two tiers (dashboard: per-agent timeframe/cadence/next analysis).
    const cadence = resolveExecutionCadence(config);
    const snapshotNowMs = clock.now();

    // Period leaderboards + rewards view for the control panel (bookkeeping only).
    const equityByAgent = {};
    for (const agent of registry.all()) {
      const view = views.get(agent.id) ?? null;
      let bookSnapshot = null;
      try {
        bookSnapshot = ledger.snapshot(agent.id);
      } catch {
        bookSnapshot = null;
      }
      const capitalUsd = Math.max(0, Number(bookSnapshot?.capitalContributionsUsd) || 0);
      const equityUsd = Number(view?.equityUsd) || 0;
      const tradingPlUsd = Number.isFinite(Number(bookSnapshot?.tradingPlUsd))
        ? Number(bookSnapshot.tradingPlUsd)
        : round2(equityUsd - capitalUsd);
      equityByAgent[agent.id] = {
        name: agent.name ?? agent.id,
        equityUsd,
        trades: Number(bookSnapshot?.trades) || 0,
        // v3.3 fair rankings: trading P&L excludes contributed/reward capital.
        tradingPlUsd: round2(tradingPlUsd),
        capitalUsd: round2(capitalUsd),
      };
    }
    const asOfMs = clock.now();
    let rankingsView = null;
    try {
      rankingsView = await rankings.compute({ atMs: asOfMs, equityByAgent });
    } catch {
      rankingsView = null;
    }
    const rankingMaps = {};
    for (const period of ['daily', 'weekly', 'monthly']) {
      rankingMaps[period] = new Map((rankingsView?.periods?.[period] ?? []).map((row) => [row.agentId, row]));
    }
    const ledgerPool = typeof ledger.pool === 'function' ? ledger.pool() : { poolUsd: 0, allocatedUsd: 0 };
    const allocationCapUsd = Number(account?.equityUsd || 0) * Number(config.account?.allocationCapPct ?? 0.8);
    let rewardsStatus = null;
    let rewardsHistory = [];
    try {
      rewardsStatus = rewards.status();
      rewardsHistory = (rewards.getState()?.history ?? []).slice(-8);
    } catch {
      rewardsStatus = null;
    }
    const rewardsView = rewardsStatus
      ? (() => {
          const poolUsd = round2(ledgerPool.poolUsd ?? 0);
          const allocationRemainingUsd = round2(Math.max(0, allocationCapUsd - Number(ledgerPool.allocatedUsd || 0)));
          const rules = {
            ...operatorRewardsConfig,
            explain: rewardsStatus?.rules?.explain ?? [
              'Rewards are paid as TRADING CAPITAL from the treasury pool, never counted as profit.',
              'Eligible only with positive period trading P&L, at least the minimum number of trades and acceptable drawdown.',
              'Ranked by period trading return on contributed capital (not raw equity).',
              'Top 3 shares of the period reward budget: 50% / 30% / 20%.',
            ],
          };
          const uncappedBudgetUsd = round2(poolUsd * Number(rules.rewardBudgetPctOfPool ?? 0.1));
          const capByPeriod = rules.maxPerPeriodUsd === null || rules.maxPerPeriodUsd === undefined
            ? uncappedBudgetUsd
            : Math.min(uncappedBudgetUsd, Number(rules.maxPerPeriodUsd));
          return {
            ...rewardsStatus,
            rules,
            basis: rules.basis ?? 'trading-performance',
            accountCashUsd: account?.cashUsd ?? null,
            poolUsd,
            allocatedUsd: round2(ledgerPool.allocatedUsd ?? 0),
            allocationCapRemainingUsd: allocationRemainingUsd,
            budgetUsd: round2(Math.min(capByPeriod, allocationRemainingUsd, poolUsd)),
            history: rewardsHistory,
            lifetimeTotalUsd: round2(Object.values(lifetimeRewardsMap()).reduce((sum, value) => sum + value, 0)),
            tradingPnlTotalUsd: round2(
              registry.alive().reduce((sum, agent) => {
                try {
                  const book = ledger.snapshot(agent.id);
                  return sum + (Number(book?.tradingPlUsd) || 0);
                } catch {
                  return sum;
                }
              }, 0),
            ),
          };
        })()
      : null;
    const agents = registry.all().map((agent) => {
      const view = views.get(agent.id) ?? null;
      const isDead = agent.status === 'dead';
      const isCondemned = !isDead && state.condemned.has(agent.id);
      // Holdings + activity for the control panel's per-agent drill-down. Bookkeeping only:
      // no broker call, no account equity, no secrets.
      let book = null;
      try {
        book = ledger.snapshot(agent.id);
      } catch {
        book = null;
      }
      let recentTrades = [];
      try {
        recentTrades = typeof ledger.history === 'function' ? ledger.history(agent.id, { limit: 12 }) : [];
      } catch {
        recentTrades = [];
      }
      const positions = Object.entries(book?.positions ?? {}).map(([symbol, position]) => {
        const qty = Number(position?.qty) || 0;
        const avgPriceUsd = Number(position?.avgPriceUsd) || 0;
        const assetClass = position?.assetClass === 'us_option' ? 'us_option' : 'us_equity';
        const multiplier = assetClass === 'us_option' ? Number(position?.multiplier) || 100 : 1;
        const option = position?.option ?? null;
        const markCandidate = Number(position?.markPriceUsd ?? position?.lastPriceUsd);
        const lastPriceUsd = Number(marks[symbol]) > 0
          ? Number(marks[symbol])
          : Number.isFinite(markCandidate) && markCandidate > 0
            ? markCandidate
            : avgPriceUsd;
        const marketValueUsd = round2(qty * lastPriceUsd * multiplier);
        const side = assetClass === 'us_option'
          ? String(option?.type ?? 'option').toUpperCase()
          : qty < 0 ? 'SHORT' : 'LONG';
        return {
          symbol,
          assetClass,
          side,
          qty,
          qtySigned: qty,
          multiplier,
          option,
          groupId: position?.groupId ?? null,
          avgPriceUsd: round4(avgPriceUsd),
          lastPriceUsd: round4(lastPriceUsd),
          marketValueUsd,
          unrealizedPlUsd: round2((lastPriceUsd - avgPriceUsd) * qty * multiplier),
          openedAt: position?.openedAt ?? null,
        };
      });
      const spec = agent.specId ? state.specs.get(agent.specId) ?? null : null;
      // Rewards payouts happen mid-tick after the treasury views were computed, so prefer a
      // FRESH ledger mark for equity/cash here; fall back to the treasury view when unavailable.
      let freshEquity = null;
      try {
        freshEquity = typeof ledger.equity === 'function' ? ledger.equity(agent.id, marks) : null;
      } catch {
        freshEquity = null;
      }
      // v3.3 fair P&L: reward payouts are capital contributions, never trading profit.
      const capitalContributionsUsd = round2(Math.max(0,
        Number(freshEquity?.capitalContributionsUsd ?? book?.capitalContributionsUsd) || 0));
      const rewardCapitalUsd = round2(Math.max(0,
        Number(freshEquity?.rewardCapitalUsd ?? book?.rewardCapitalUsd) || 0));
      const baseCapitalUsd = round2(Math.max(0,
        Number(freshEquity?.baseCapitalUsd ?? book?.baseCapitalUsd) || (capitalContributionsUsd - rewardCapitalUsd)));
      const equityUsd = freshEquity?.equityUsd ?? view?.equityUsd ?? null;
      const tradingPnlUsd = Number.isFinite(Number(freshEquity?.tradingPnlUsd))
        ? round2(freshEquity.tradingPnlUsd)
        : Number.isFinite(Number(book?.tradingPlUsd))
          ? round2(book.tradingPlUsd)
          : equityUsd !== null && Number.isFinite(Number(equityUsd))
            ? round2(Number(equityUsd) - capitalContributionsUsd)
            : null;
      const tradingPnlPct = capitalContributionsUsd > 0 && tradingPnlUsd !== null
        // Fraction (e.g. 0.0157 = +1.57%), matching rankings/ledger and the UI contract.
        ? Math.round((tradingPnlUsd / capitalContributionsUsd) * 1000000) / 1000000
        : null;
      const rewardHistory = rewardHistoryFor(agent.id);
      const lifetimeRewardsUsd = lifetimeRewardsFor(agent.id, book ?? freshEquity);
      const lastReward = rewardHistory.length > 0 ? rewardHistory[rewardHistory.length - 1] : null;
      const capitalVersion = Number(freshEquity?.capitalVersion ?? book?.capitalVersion) || 1;
      const rankingDay = rankingMaps.daily.get(agent.id) ?? null;
      const rankingWeek = rankingMaps.weekly.get(agent.id) ?? null;
      const rankingMonth = rankingMaps.monthly.get(agent.id) ?? null;
      const aggressionName = AGGRESSION_PROFILE_NAMES.includes(agent?.genome?.aggression)
        ? agent.genome.aggression
        : 'balanced';
      const aggressionProfile = resolveAggressionProfile(config, aggressionName);
      const dayStat = state.dayStats.agents[agent.id] ?? null;
      return {
        id: agent.id,
        name: agent.name ?? agent.id,
        parentId: agent.parentId,
        generation: agent.generation,
        status: isDead ? 'dead' : isCondemned ? 'condemned' : agent.status,
        bornAt: agent.bornAt,
        diedAt: agent.diedAt,
        cause: agent.cause,
        endowmentUsd: agent.endowmentUsd,
        genome: agent.genome,
        // v3.2: multi-symbol basket + one compiled spec per basket symbol.
        symbols: basketSymbols(agent),
        specs: (() => {
          const ids = Array.isArray(agent.specIds) ? [] : Object.values(isPlainObject(agent.specIds) ? agent.specIds : {});
          const specsOut = [];
          const seen = new Set();
          for (const candidate of [agent.specId, ...ids]) {
            if (!candidate || seen.has(candidate)) continue;
            const compiledSpec = state.specs.get(candidate);
            if (!compiledSpec) continue;
            seen.add(candidate);
            specsOut.push({
              specId: compiledSpec.specId,
              symbol: compiledSpec.symbol,
              family: compiledSpec.family,
              params: compiledSpec.params ?? {},
              createdAt: compiledSpec.createdAt ?? null,
              fallback: compiledSpec.fallback === true,
              genomeFamily: compiledSpec.genomeFamily ?? null,
            });
          }
          return specsOut;
        })(),
        mutation: agent.mutation,
        specId: agent.specId,
        spec: spec
          ? {
              specId: spec.specId,
              symbol: spec.symbol,
              family: spec.family,
              params: spec.params ?? {},
              createdAt: spec.createdAt ?? null,
              fallback: spec.fallback === true,
              genomeFamily: spec.genomeFamily ?? null,
            }
          : null,
        equityUsd,
        // v3.3 fair capital decomposition + trading-only P&L (reward capital is NOT profit).
        tradingPnlUsd,
        tradingPnlPct,
        // v3.4 aggressive growth profile + activity (docs/AGGRESSIVE-GROWTH.md).
        aggression: aggressionName,
        aggressionProfile: {
          name: aggressionName,
          basketSizeDay: aggressionProfile.basketSizeDay,
          basketSizeSwing: aggressionProfile.basketSizeSwing,
          maxOpenPositionsDay: aggressionProfile.maxOpenPositionsDay,
          maxOpenPositionsSwing: aggressionProfile.maxOpenPositionsSwing,
          maxOrdersPerCycle: aggressionProfile.maxOrdersPerCycle,
          entryZMultiplier: aggressionProfile.entryZMultiplier,
          sizePctMultiplier: aggressionProfile.sizePctMultiplier,
          stopPctMultiplier: aggressionProfile.stopPctMultiplier,
          targetPctMultiplier: aggressionProfile.targetPctMultiplier,
          maxHoldBarsMultiplier: aggressionProfile.maxHoldBarsMultiplier,
          policySizeFloor: aggressionProfile.policySizeFloor,
          respectStandDown: aggressionProfile.respectStandDown,
          allowOpportunisticFallback: aggressionProfile.allowOpportunisticFallback === true,
        },
        activity: {
          ordersToday: Number(dayStat?.ordersCount) || 0,
          trades: Number(book?.trades) || 0,
          positions: positions.length,
        },
        capital: {
          contributedUsd: capitalContributionsUsd,
          baseUsd: baseCapitalUsd,
          rewardCapitalUsd,
          // v3.4: portion of contributed capital that came from the aggressive top-up (never P&L).
          aggressiveCapitalUsd: round2(Number(agent?.genome?.aggressionCapitalUsd) || 0),
          rewardSharePct: capitalContributionsUsd > 0
            ? Math.round((rewardCapitalUsd / capitalContributionsUsd) * 10000) / 100
            : 0,
          capitalVersion,
        },
        rewards: {
          lifetimeUsd: lifetimeRewardsUsd,
          count: rewardHistory.length,
          lastAt: lastReward?.at ?? null,
          history: rewardHistory,
        },
        cashUsd: freshEquity?.cashUsd ?? book?.cashUsd ?? view?.cashUsd ?? null,
        marginDebtUsd: freshEquity?.marginDebtUsd ?? view?.marginDebtUsd ?? null,
        grossExposureUsd: view?.grossExposureUsd ?? freshEquity?.grossExposureUsd ?? null,
        netExposureUsd: view?.netExposureUsd ?? freshEquity?.netExposureUsd ?? null,
        positionsValueUsd: freshEquity?.positionsValueUsd ?? view?.positionsValueUsd ?? null,
        runwayHours: view?.runwayHours ?? null,
        treasuryState: view?.state ?? null,
        drawdownPct: view?.drawdownPct ?? null,
        dayPnlPct: rankingDay?.tradingPnlPct ?? view?.dayPnlPct ?? null,
        net7dUsd: view?.net7dUsd ?? null,
        positions,
        recentTrades,
        tradesCount: Number(book?.trades) || 0,
        realizedPlUsd: book?.realizedPlUsd ?? null,
        unrealizedPlUsd: book?.unrealizedPlUsd ?? null,
        firstProfitAt: book?.firstProfitAt ?? null,
        roleCosts: view?.roleCosts ?? {},
        // Isolated per-agent research briefing (fresh or stale, for the dashboard).
        research: researcher.latestAny(agent.id),
        // Full fill history for the drill-down "Transactions" table.
        orders: (() => {
          try {
            return typeof ledger.history === 'function' ? ledger.history(agent.id, { limit: 200 }) : [];
          } catch {
            return [];
          }
        })(),
        pnl: {
          realizedUsd: book?.realizedPlUsd ?? null,
          unrealizedUsd: book?.unrealizedPlUsd ?? null,
          // Trading P&L only: equity minus ALL contributed capital (base + rewards + top-ups).
          tradingUsd: tradingPnlUsd,
          tradingPct: tradingPnlPct,
          tradingRealizedUsd: book?.realizedPlUsd ?? null,
          tradingUnrealizedUsd: book?.unrealizedPlUsd ?? null,
          rewardsUsd: lifetimeRewardsUsd,
          // Legacy alias now points at the fair trading number (never equity change).
          netUsd: tradingPnlUsd,
          equityChangeUsd: equityUsd !== null && Number.isFinite(Number(equityUsd))
            ? round2(Number(equityUsd) - Number(agent.endowmentUsd ?? 0))
            : null,
          dayPct: rankingDay?.tradingPnlPct ?? null,
          weekPct: rankingWeek?.tradingPnlPct ?? null,
          monthPct: rankingMonth?.tradingPnlPct ?? null,
        },
        rankings: {
          dayRank: rankingDay?.rank ?? null,
          weekRank: rankingWeek?.rank ?? null,
          monthRank: rankingMonth?.rank ?? null,
          dayPct: rankingDay?.tradingPnlPct ?? null,
          weekPct: rankingWeek?.tradingPnlPct ?? null,
          monthPct: rankingMonth?.tradingPnlPct ?? null,
          tradingDayPct: rankingDay?.tradingPnlPct ?? null,
          tradingWeekPct: rankingWeek?.tradingPnlPct ?? null,
          tradingMonthPct: rankingMonth?.tradingPnlPct ?? null,
          tradingDayUsd: rankingDay?.tradingPnlUsd ?? null,
          tradingWeekUsd: rankingWeek?.tradingPnlUsd ?? null,
          tradingMonthUsd: rankingMonth?.tradingPnlUsd ?? null,
        },
        // Execution tier + cadence (day = intraday lane, swing = mid/long-term lane).
        tier: (agent.tier === 'swing' ? 'swing' : 'day'),
        cadence: (() => {
          const resolvedTier = agent.tier === 'swing' ? 'swing' : 'day';
          const tierCadence = cadence[resolvedTier];
          const lastMs = state.lastAnalysisAt.get(agent.id) ?? 0;
          const nextMs = lastMs > 0 ? lastMs + tierCadence.intervalSec * 1000 : snapshotNowMs;
          return {
            intervalSec: tierCadence.intervalSec,
            timeframe: tierCadence.timeframe,
            lastAnalysisAt: lastMs > 0 ? new Date(lastMs).toISOString() : null,
            nextAnalysisAt: new Date(nextMs).toISOString(),
          };
        })(),
        // Strategy taxonomy (type + category + estimated trading interval for the panel table).
        strategy: resolveStrategyType({
          family: agent?.genome?.family,
          tier: agent.tier,
          cadence,
        }),
        // Instrument permissions + family playbook (multi-instrument paper trading, v3.0).
        instrumentPermissions: { ...agentInstrumentPermissions(config, agent), ...(view?.instruments ?? {}) },
        playbook: playbookView(
          agent?.genome?.family,
          { ...agentInstrumentPermissions(config, agent), ...(view?.instruments ?? {}) },
        ),
        // This bot's own agent brain: latest review policy, review count, next review time.
        policy: botAgents.status(agent.id),
        // Strategy explanation + current plan/next step for the detail page.
        plan: explainAgentPlan({
          agent,
          spec,
          book,
          prices: marks,
          nowMs: asOfMs,
          research: researcher.latestAny(agent.id),
          nextResearchAt: typeof researcher.nextFor === 'function' ? researcher.nextFor(agent.id) : null,
          timeframe: (agent.tier === 'swing' ? cadence.swing : cadence.day).timeframe,
        }),
        note: isCondemned ? 'death verdict written; the external Reaper executes it' : null,
      };
    });
    const strategyMixView = (() => {
      const mix = computeStrategyMix(agents.map((row) => ({ genome: row.genome, strategy: row.strategy })));
      const dayPct = Number(config.strategyMix?.dayPct ?? 0.5);
      return {
        ...mix,
        targetDayPct: dayPct,
        target: {
          dayPct,
          dayCount: Math.round(mix.total * dayPct),
          swingCount: mix.total - Math.round(mix.total * dayPct),
        },
      };
    })();
    const obituaryStats = journal.stats ? await journal.stats() : null;
    const capitalAccounting = {
      version: 2,
      migrationMarker: path.join(paths.stateDir, 'capital-v33.json'),
      rewardedAgents: agents.filter((agent) => Number(agent.capital?.rewardCapitalUsd) > 0).length,
      tradingPnlTotalUsd: round2(agents.reduce((sum, agent) => sum + (Number(agent.tradingPnlUsd) || 0), 0)),
      rewardsLifetimeTotalUsd: round2(agents.reduce((sum, agent) => sum + (Number(agent.rewards?.lifetimeUsd) || 0), 0)),
    };
    // v3.4 annual-return target progress (informational; never drives order sizing).
    const growthBaseline = await readJson(path.join(paths.stateDir, 'growth-v34.json'), null);
    const targetAnnualReturnPct = Number(config.targets?.annualReturnPct ?? 0.5);
    const requiredDailyReturnPct = Math.pow(1 + targetAnnualReturnPct, 1 / 365) - 1;
    const tradingPnlTotalUsd = capitalAccounting.tradingPnlTotalUsd;
    const accountCapitalBase = round2(
      agents.reduce((sum, agent) => sum + (Number(agent.capital?.contributedUsd) || 0), 0)
      + (Number(ledgerPool?.poolUsd) || 0),
    );
    const accountEquityUsd = Number(account?.equityUsd) || 0;
    const baselineAtMs = Date.parse(growthBaseline?.at ?? '');
    const daysElapsed = Number.isFinite(baselineAtMs)
      ? Math.max(0, (clock.now() - baselineAtMs) / 86_400_000)
      : null;
    const baselineTradingPnlUsd = Number(growthBaseline?.baselineTradingPnlUsd) || 0;
    const baselineAccountEquityUsd = Number(growthBaseline?.baselineAccountEquityUsd) || 0;
    const tradingPnlSinceBaselineUsd = round2(tradingPnlTotalUsd - baselineTradingPnlUsd);
    const annualizedReturnPct = daysElapsed !== null && daysElapsed >= 1 && baselineAccountEquityUsd > 0
      ? (tradingPnlSinceBaselineUsd / baselineAccountEquityUsd) * (365 / daysElapsed)
      : null;
    const performance = {
      enabled: config.targets?.enabled !== false,
      targetAnnualReturnPct,
      requiredDailyReturnPct,
      baselineAt: growthBaseline?.at ?? null,
      baselineAccountEquityUsd: growthBaseline?.baselineAccountEquityUsd ?? null,
      baselineTradingPnlUsd: growthBaseline?.baselineTradingPnlUsd ?? null,
      daysElapsed: daysElapsed === null ? null : Math.round(daysElapsed * 10000) / 10000,
      tradingPnlSinceBaselineUsd,
      annualizedReturnPct: annualizedReturnPct === null ? null : Math.round(annualizedReturnPct * 1000000) / 1000000,
      // Percent of the annual target achieved by the current annualized pace (100 = on target).
      targetProgressPct: annualizedReturnPct === null || !(targetAnnualReturnPct > 0)
        ? null
        : Math.round((annualizedReturnPct / targetAnnualReturnPct) * 10000) / 100,
      onTrack: annualizedReturnPct === null ? null : annualizedReturnPct >= targetAnnualReturnPct,
      accountEquityUsd: round2(accountEquityUsd),
      accountCapitalBase,
      tradingPnlTotalUsd,
    };
    const profileCounts = aggressionCountsForAgents(agents);
    const aggression = {
      enabled: config.aggression?.enabled === true,
      aggressivePct: config.aggression?.aggressivePct ?? 0,
      balancedPct: config.aggression?.balancedPct ?? 0,
      capitalMultiplier: config.aggression?.capitalMultiplier ?? 1,
      profiles: config.aggression?.profiles ?? {},
      counts: profileCounts,
    };
    const lastTrace = state.lastTrace;
    const activity = {
      ordersToday: agents.reduce((sum, agent) => sum + (Number(agent.activity?.ordersToday) || 0), 0),
      tradesTotal: agents.reduce((sum, agent) => sum + (Number(agent.activity?.trades) || 0), 0),
      positionsTotal: agents.reduce((sum, agent) => sum + (Number(agent.activity?.positions) || 0), 0),
      lastCycleExecutions: Array.isArray(lastTrace?.executions) ? lastTrace.executions.length : 0,
      lastCycleOrders: Array.isArray(lastTrace?.executions)
        ? lastTrace.executions.reduce((sum, execution) => sum + (Number(execution.orders) || 0), 0)
        : 0,
      activeProfiles: profileCounts,
      haltReasons: haltReasons ?? [],
      halted: Boolean(halted),
    };
    // v3.6 performance analytics: sample account equity, then build period summaries/series.
    // Never record a $0 equity point when the broker account is temporarily unavailable (off-hours
    // account fetch failure or a refreshSnapshot before the first tick): that would manufacture a
    // −100% period P&L. Reuse the last persisted point for the view instead; only a real broker
    // equity is sampled.
    let analyticsView = null;
    try {
      if (config.analytics?.enabled !== false) {
        let lastPoint = null;
        try {
          const analyticsState = analytics.getState?.();
          lastPoint = Array.isArray(analyticsState?.points)
            ? analyticsState.points[analyticsState.points.length - 1] ?? null
            : null;
        } catch {
          lastPoint = null;
        }
        const brokerEquityUsd = Number(account?.equityUsd);
        const hasBrokerEquity = Number.isFinite(brokerEquityUsd) && brokerEquityUsd > 0;
        const analyticsEquityUsd = hasBrokerEquity ? brokerEquityUsd : Number(lastPoint?.equityUsd);
        const hasAnalyticsEquity = Number.isFinite(analyticsEquityUsd) && analyticsEquityUsd > 0;
        if (hasAnalyticsEquity) {
          const analyticsFills = collectFills();
          const analyticsCurrent = {
            equityUsd: analyticsEquityUsd,
            cashUsd: hasBrokerEquity ? (Number(account?.cashUsd) || 0) : (Number(lastPoint?.cashUsd) || 0),
            grossExposureUsd: hasBrokerEquity
              ? (Number(treasury?.grossExposureUsd)
                || (Number(account?.longMarketValueUsd) || 0) + (Number(account?.shortMarketValueUsd) || 0))
              : (Number(lastPoint?.grossExposureUsd) || 0),
            netExposureUsd: hasBrokerEquity
              ? (Number(treasury?.netExposureUsd)
                || (Number(account?.longMarketValueUsd) || 0) - (Number(account?.shortMarketValueUsd) || 0))
              : (Number(lastPoint?.netExposureUsd) || 0),
            positions: activity.positionsTotal,
            tradingPnlUsd: tradingPnlTotalUsd,
            capitalUsd: round2(agents.reduce((sum, agent) => sum + (Number(agent.capital?.contributedUsd) || 0), 0)),
          };
          if (hasBrokerEquity) {
            analytics.record({
              nowMs: clock.now(),
              accountEquityUsd: brokerEquityUsd,
              tradingPnlUsd: analyticsCurrent.tradingPnlUsd,
              capitalUsd: analyticsCurrent.capitalUsd,
              fillsCount: analyticsFills.length,
              ordersCount: activity.lastCycleOrders,
              positions: analyticsCurrent.positions,
              grossExposureUsd: analyticsCurrent.grossExposureUsd,
            });
          }
          analyticsView = analytics.view({
            nowMs: clock.now(),
            current: analyticsCurrent,
            fills: analyticsFills,
            agents,
          });
        }
      }
    } catch (error) {
      log.warn('analytics view failed', { error: String(error?.message ?? error) });
      analyticsView = null;
    }
    const analyticsSummary = analyticsView
      ? {
          generatedAt: analyticsView.generatedAt,
          historyFrom: analyticsView.historyFrom,
          historyTo: analyticsView.historyTo,
          staleSeconds: analyticsView.staleSeconds,
          stale: analyticsView.stale,
          sampleIntervalSec: analyticsView.sampleIntervalSec,
          periods: analyticsView.periods,
          metrics: analyticsView.metrics,
          bestAgents: analyticsView.bestAgents,
          worstAgents: analyticsView.worstAgents,
        }
      : null;
    return {
      at: new Date(clock.now()).toISOString(),
      mode: config.mode,
      engine: {
        running: state.running,
        ticks: state.ticks,
        errors: state.errors,
        lastTickAt: state.lastTickAt,
        lastError: state.lastError,
        killSwitch: brakes.isKillSwitchActive?.(),
        liveArmed: liveArmed(config),
        rewards: rewardsView,
        capitalAccounting,
        performance,
        aggression,
        activity,
        analytics: analyticsSummary,
        research: {
          ...researcher.schedule(),
          configurable: {
            scheduleModes: ['interval', 'pre-open', 'post-close', 'pre-open+post-close'],
            intervalOptionsSec: [3600, 10800, 21600, 86400],
          },
        },
        agents: botAgents.schedule(),
        portfolio: {
          ...(config.portfolio ?? {}),
          strategyMix: { dayPct: config.strategyMix?.dayPct ?? 0.5 },
        },
        instruments: (() => {
          const permissions = resolveInstrumentPermissions(config);
          const acct = account ?? {};
          const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
          const t = treasury ?? {};
          return {
            ...permissions,
            enabled: config.instruments.enabled === true,
            caps: {
              maxMarginPctEquity: config.instruments.maxMarginPctEquity,
              maxShortPctEquity: config.instruments.maxShortPctEquity,
              maxShortNotionalUsd: config.instruments.maxShortNotionalUsd,
              maxOptionPremiumPctEquity: config.instruments.maxOptionPremiumPctEquity,
              maxOptionPremiumUsd: config.instruments.maxOptionPremiumUsd,
              maxContracts: config.instruments.maxContracts,
              minDTE: config.instruments.minDTE,
              maxDTE: config.instruments.maxDTE,
              autoCloseDTE: config.instruments.autoCloseDTE,
            },
            optionDataFeed: config.instruments.optionDataFeed,
            account: account || treasury
              ? {
                  buyingPowerUsd: num(acct.buyingPowerUsd ?? acct.buying_power),
                  optionsBuyingPowerUsd: num(acct.optionsBuyingPowerUsd ?? acct.options_buying_power),
                  marginMultiplier: num(acct.marginMultiplier ?? acct.margin_multiplier),
                  shortingEnabled: acct.shortingEnabled ?? acct.shorting_enabled ?? null,
                  optionsTradingLevel: num(acct.optionsTradingLevel ?? acct.options_trading_level),
                  marginDebtUsd: num(acct.marginDebtUsd) ?? num(t.marginDebtUsd),
                  grossExposureUsd: num(acct.grossExposureUsd) ?? num(t.grossExposureUsd),
                  netExposureUsd: num(acct.netExposureUsd) ?? num(t.netExposureUsd),
                }
              : null,
            treasury: t.instruments ?? null,
            // What the broker can actually do right now (the paper account can be restricted below
            // the margin minimum; mandates already intersect with these facts).
            effective: (() => {
              const shorting = acct.shortingEnabled ?? acct.shorting_enabled ?? null;
              const marginMultiplier = num(acct.marginMultiplier ?? acct.margin_multiplier);
              const marginUnavailable = marginMultiplier !== null && marginMultiplier <= 1;
              const creditStructures = ['covered_call', 'call_credit_spread', 'put_credit_spread'];
              return {
                longStock: true,
                shortStock: permissions.shortStock && shorting !== false,
                margin: permissions.margin && !marginUnavailable,
                creditOptions: permissions.shortOptions && !marginUnavailable,
                structures: permissions.allowedStructures.filter((structure) => (
                  !marginUnavailable || !creditStructures.includes(structure)
                )),
              };
            })(),
            playbooks: Object.fromEntries(
              ['momentum', 'meanrev', 'breakout', 'gapfade'].map((family) => [family, playbookView(family, permissions)]),
            ),
          };
        })(),
        lastCycle: (() => {
          const trace = state.lastTrace;
          if (!trace) return null;
          const executions = trace.executions ?? [];
          const reasons = {};
          for (const execution of executions) {
            for (const detail of execution.detail ?? []) {
              if (detail.reason) reasons[detail.reason] = (reasons[detail.reason] ?? 0) + 1;
            }
            if (execution.skipped) reasons[`skipped:${execution.skipped}`] = (reasons[`skipped:${execution.skipped}`] ?? 0) + 1;
          }
          return {
            at: trace.at ?? state.lastTickAt,
            marketOpen: trace.marketOpen ?? null,
            tradingSkipped: trace.tradingSkipped === true,
            executions: executions.length,
            orders: executions.reduce((sum, entry) => sum + (entry.orders ?? 0), 0),
            denied: executions.reduce((sum, entry) => sum + (entry.denied ?? 0), 0),
            errors: (trace.errors ?? []).length,
            topSkipReasons: Object.fromEntries(
              Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 10),
            ),
            botReviews: trace.agents ?? null,
            research: trace.research ?? null,
          };
        })(),
        rewards: rewardsView,
        cadence,
        tradingHoursOnly: config.engine?.tradingHoursOnly === true,
        offHoursIntervalSec: Number(config.engine?.offHoursIntervalSec) || 300,
      },
      account: account ?? null,
      treasury: treasury
        ? {
            state: treasury.state,
            runwayHours: treasury.runwayHours,
            burnPerHourUsd: treasury.burnPerHourUsd,
            cycleBudgetUsd: treasury.cycleBudgetUsd,
            surplus7dUsd: treasury.surplus7dUsd,
            mayReplicate: treasury.mayReplicate,
            allocatedUsd: treasury.allocatedUsd,
            poolUsd: treasury.poolUsd,
            marginDebtUsd: treasury.marginDebtUsd ?? null,
            grossExposureUsd: treasury.grossExposureUsd ?? null,
            netExposureUsd: treasury.netExposureUsd ?? null,
            instruments: treasury.instruments ?? null,
            reconciliation: treasury.reconciliation,
          }
        : null,
      population: {
        total: registry.all().length,
        alive: alive.length,
        dead: dead.length,
        condemned: state.condemned.size,
        cap: config.population.cap,
        byGeneration: registry.generationStats ? registry.generationStats() : {},
      },
      agents,
      strategyMix: strategyMixView,
      performance,
      aggression,
      activity,
      analytics: analyticsView,
      rankings: rankingsView,
      rewards: rewardsView,
      obituaries: obituaryStats,
      halted: Boolean(halted),
      haltReasons: haltReasons ?? [],
      config: {
        cycleIntervalSec: config.cycleIntervalSec,
        deathFloorUsd: Math.max(config.deathFloorUsd, config.deathFloorPct * config.endowmentUsd),
        endowmentUsd: config.endowmentUsd,
        symbols: config.symbols,
      },
    };
  }

  async function status() {
    const snapshot = await readJson(paths.stateFile, null);
    if (!snapshot) {
      return {
        at: new Date(clock.now()).toISOString(),
        mode: config.mode,
        engine: {
          running: state.running,
          ticks: state.ticks,
          errors: state.errors,
          lastTickAt: state.lastTickAt,
          lastError: state.lastError,
          killSwitch: brakes.isKillSwitchActive?.(),
          liveArmed: liveArmed(config),
          initialized: state.initialized,
        },
        account: null,
        treasury: null,
        population: { total: 0, alive: 0, dead: 0, condemned: 0, cap: config.population.cap, byGeneration: {} },
        agents: [],
        obituaries: journal.stats ? await journal.stats() : null,
        halted: false,
        haltReasons: [],
        config: {
          cycleIntervalSec: config.cycleIntervalSec,
          deathFloorUsd: Math.max(config.deathFloorUsd, config.deathFloorPct * config.endowmentUsd),
          endowmentUsd: config.endowmentUsd,
          symbols: config.symbols,
        },
      };
    }
    return {
      ...snapshot,
      engine: { ...snapshot.engine, running: state.running, initialized: state.initialized },
    };
  }

  async function start() {
    if (state.running) return status();
    await init();
    state.running = true;
    const cycleMs = Math.max(1000, Number(config.cycleIntervalSec) * 1000);
    const offHoursMs = Math.max(30, Number(config.engine?.offHoursIntervalSec) || 300) * 1000;
    const tradingHoursOnly = config.engine?.tradingHoursOnly === true;
    const loop = async () => {
      if (!state.running) return;
      let delayMs = cycleMs;
      try {
        const trace = await tick();
        // Outside trading hours the loop only runs the cheap maintenance pass, so it can
        // sleep longer; inside a tiered profile it still wakes every cycle for the day tier.
        if (tradingHoursOnly && trace && trace.marketOpen === false) delayMs = offHoursMs;
      } catch (error) {
        log.error('loop tick failed', errorInfo(error));
      }
      if (state.running) {
        state.timer = setTimeout(loop, delayMs);
        if (typeof state.timer.unref === 'function') state.timer.unref();
      }
    };
    loop();
    return status();
  }

  async function stop() {
    state.running = false;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    return status();
  }

  function isRunning() {
    return state.running;
  }

  /** Operator-only dry-run pre-trade check (used by the automaton_brakes tool). */
  async function preTradeCheck({ agentId, symbol, side = 'buy', notionalUsd, priceUsd } = {}) {
    const market = { prices: state.lastPrices, quotes: state.lastQuotes };
    const treasuryView = state.lastTreasury;
    const agentView = (treasuryView?.agentViews ?? []).find((view) => view.agentId === agentId);
    const mandate = treasuryView?.mandates?.[agentId];
    const agent = registry.get(agentId);
    const quote = market.quotes?.[symbol] ?? null;
    const price = Number(priceUsd) || Number(quote?.ask) || Number(market.prices?.[symbol]) || 0;
    const notional = Number(notionalUsd) || (price > 0 ? price : 0);
    // The dry run must traverse the SAME proof check a real order would: load the agent's
    // full compiled spec (with proofRef) instead of a stub, or D9 always denies NO_PROOF.
    const spec = agent?.specId ? state.specs.get(agent.specId) ?? null : null;
    return brakes.checkOrder({
      mode: config.mode,
      now: clock.now(),
      agentId,
      dayStats: agentView ? dayStatsFor(agentId) : undefined,
      quote,
      order: { symbol, side, qty: price > 0 ? notional / price : 0, priceUsd: price, notionalUsd: notional },
      equityUsd: agentView?.equityUsd ?? 0,
      positions: agentView?.positions ?? [],
      mandate,
      spec,
      accountEquityUsd: treasuryView?.account?.equityUsd ?? 0,
      allocatedEquityUsd: treasuryView?.allocatedUsd ?? 0,
      spreadBps: quote && quote.bid > 0 ? ((quote.ask - quote.bid) / quote.bid) * 10000 : 0,
      // D3 with the broker's authoritative session state, not just the weekday window.
      marketOpen: state.lastMarketOpen ?? null,
      marketClock: state.lastMarketClock ?? null,
    });
  }

  /** Rebuild + persist the status snapshot (used after live settings changes). */
  async function refreshSnapshot() {
    await init();
    const treasuryView = state.lastTreasury;
    const snapshot = await buildSnapshot({
      account: treasuryView?.account ?? null,
      treasury: treasuryView,
      halted: treasuryView?.halted ?? false,
      haltReasons: treasuryView?.haltReasons ?? [],
    });
    await writeStateFile(snapshot);
    return snapshot;
  }

  /** Operator control panel: live research schedule change (persisted by the engine overlay). */
  async function updateResearchSettings(settings = {}) {
    const schedule = researcher.reconfigure(settings);
    await refreshSnapshot();
    return {
      settings: {
        scheduleMode: schedule.scheduleMode,
        intervalSec: schedule.intervalSec,
        preMarketOffsetMin: schedule.preMarketOffsetMin,
        postCloseOffsetMin: schedule.postCloseOffsetMin,
      },
      schedule,
    };
  }

  /** Operator control panel: live rewards change (settings re-resolved; history preserved). */
  async function updateRewardSettings(settings = {}) {
    operatorRewardsConfig = { ...operatorRewardsConfig, ...settings };
    if (typeof rewards.reconfigure === 'function') {
      const status = rewards.reconfigure({ ...config, rewards: operatorRewardsConfig });
      await rewards.save();
      await refreshSnapshot();
      return { settings: operatorRewardsConfig, status };
    }
    const previous = (() => {
      try {
        return rewards.getState?.() ?? null;
      } catch {
        return null;
      }
    })();
    rewards = createRewards({ paths, config: { ...config, rewards: operatorRewardsConfig }, clock });
    await rewards.load();
    if (previous && typeof rewards.hydrate === 'function') rewards.hydrate(previous);
    return { settings: operatorRewardsConfig, status: rewards.status() };
  }

  return {
    // lifecycle
    init,
    tick,
    start,
    stop,
    isRunning,
    status,
    refreshSnapshot,
    updateResearchSettings,
    updateRewardSettings,
    // views
    obituaries: async ({ limit = 50, offset = 0 } = {}) => ({
      stats: journal.stats ? await journal.stats() : null,
      items: await journal.list({ limit, offset }),
    }),
    brakesView: () => ({
      rules: brakes.describe(),
      killSwitch: Boolean(brakes.isKillSwitchActive?.()),
      liveArmed: liveArmed(config),
      mode: config.mode,
    }),
    preTradeCheck,
    // internals exposed for tests/tools (documented as operator surface, not agent surface)
    _internals: { registry, ledger, journal, treasurer, replicator, prospector, builder, executor, brakes, state },
    config,
    paths,
    broker,
  };
}

export { genesisGenome, pricesFromBars, readQuotes, safeJson };
