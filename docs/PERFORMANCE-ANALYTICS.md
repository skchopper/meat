# MEAT v3.6 — PERFORMANCE ANALYTICS UI CONTRACT

User request (2026-12-06): enhance the main UI panel with a chart/graph section showing
**Today / 48H / 7 days / 30 days** of P&L in **$ and %**, **number of transactions**, and suggest/implement
additional metrics for easily analysing bot performance.

This document is the contract for v3.6. It is owned by the Lead; analytics module by analytics-core,
UI by plugin-packager, independent verification by verifier.

## 1. Definitions (must be fair and explicit)

- **P&L (period)** = broker **account equity at period end − account equity at period start**. The broker
  account is unaffected by virtual reward/aggressive capital transfers, so this is the fair account-level
  trading P&L; it includes realized + unrealized − costs. (Individual bot trading P&L remains the ledger's
  fair `tradingPnlUsd`; reward capital is never counted.)
- **P&L % (period)** = `pnlUsd / startEquityUsd` (fraction; UI formats %).
- **Transactions (period)** = count of ledger fill events (buys + sells, including option legs when
  present) in the period; UI labels it "transactions/fills". Buy/sell split and notional are also returned.
- **Today** = from 00:00 UTC of the current UTC date. **48H / 7D / 30D** = rolling last N×24h.
- **Data completeness**: if the history has no point at/before the period start, the earliest available
  point is used and the period is marked `partial: true` with `historyFrom`; the UI must show a
  "history starts …" / partial badge rather than pretending full coverage.
- **Stale data**: if the newest stored point is older than the current status tick by more than the
  engine's cycle (e.g. engine stopped), expose `staleSeconds`/`stale:true`; UI shows "last data …".
- The analytics history is **max 30 days** sampled every 5 minutes (configurable
  `analytics.sampleIntervalSec`, default 300) and is persisted; the first load bootstraps from
  `stateDir/traces.jsonl` account equity snapshots and ledger fills so the chart works immediately.

## 2. Backend module (`src/analytics.js`, analytics-core)

Exports:
```js
export const ANALYTICS_PERIODS = ['today', '48h', '7d', '30d'];
export function createAnalytics({ paths, config, clock } = {}) => analytics
// analytics:
//  load({ traceFile, fills = [], nowMs }) -> state
//  record({ nowMs, accountEquityUsd, tradingPnlUsd, capitalUsd,
//           fillsCount, ordersCount, positions, grossExposureUsd }) -> void
//  view({ nowMs, current, fills = [], agents = [] }) -> analyticsView
//  save() -> Promise<path>; getState(); path
```
- State file: `stateDir/analytics.json`, version 1:
  `{version:1, createdAt, updatedAt, points:[{atMs, at, equityUsd, tradingPnlUsd, capitalUsd,
  fillsCount, ordersCount, positions, grossExposureUsd}], source}`
  Points sorted by atMs, deduped, pruned to 30d+1h, sampled at `sampleIntervalSec` (latest point may be
  updated in place between samples; persist at most once per sample interval).
- `load()`: if persisted points exist use them; else if `traceFile` exists, stream `traces.jsonl`,
  parse each line, keep rows with `at`/`account.equityUsd`, filter last 30d, downsample to sample
  interval; persist. Missing/corrupt trace = empty history (view marks partial).
- `record()`: current snapshot; updates/creates latest sample and prunes.
- `view({nowMs,current,fills,agents})` returns:
```js
{
  generatedAt, historyFrom, historyTo, staleSeconds, stale, sampleIntervalSec,
  current: {equityUsd,cashUsd?,grossExposureUsd?,positions?,tradingPnlUsd,capitalUsd},
  periods: {
    today: PeriodSummary,
    '48h': PeriodSummary,
    '7d': PeriodSummary,
    '30d': PeriodSummary,
  },
  series: {
    today: [SeriesPoint], '48h': [...], '7d': [...], '30d': [...], // <=240 points each
  },
  metrics: GlobalMetrics,
  bestAgents: [{agentId,name,pnlUsd,transactions}], worstAgents: [...],
}
```
`PeriodSummary`:
```js
{
  key, label, startAt, endAt, startEquityUsd, endEquityUsd,
  pnlUsd, pnlPct, transactions, buyTransactions, sellTransactions, notionalUsd,
  winRate, wins, losses, breakeven, profitFactor, avgTradePnlUsd,
  maxDrawdownPct, activeAgents, partial, startAtSource: 'point'|'earliest'|'now'
}
```
`SeriesPoint`: `{atMs, at, equityUsd, pnlUsd, pnlPct, transactions}` (cumulative in period).
`GlobalMetrics` (suggestions implemented):
```js
{
  cashUsd, grossExposureUsd, netExposureUsd, positionCount,
  capitalUtilizationPct, drawdownPct?,
  activeBots7d, idleBots, fallbackSpecs, policyStances:{trade,cautious,stand_down,missing},
  dailyPnl7d:[{date,pnlUsd,transactions}], dailyPnl30d:[...],
  sharpe30d, volatilityPct30d, maxDrawdown30dPct,
  wins, losses, winRate30d, profitFactor30d, avgTradePnl30d, transactions30d,
  cohort: {
    aggressive:{bots, tradingPnlUsd, returnPct, transactions, winRate, avgReturnPct},
    balanced:{...}, conservative:{...}
  }
}
```
- Fills input shape accepted from ledger history:
  `{agentId,symbol,side,qty,priceUsd,notionalUsd,realizedPlUsd,at,atMs,multiplier?}`.
  Missing agentId/side tolerated; transactions still count; realized P&L wins/losses use
  `realizedPlUsd` nonzero; notional uses `notionalUsd` or |qty*price*multiplier|.
- `agents` input (for names/best/worst/cohort): `[{id,name,aggression,capital:{contributedUsd},
  tradingPnlUsd,tradesCount,positions,activity,...}]`.
- Purity: no network/wall-clock; use injected clock/nowMs; no secrets. Deterministic.
- Unit tests (`test/analytics.test.js`, new suite):
  bootstrap trace parse/downsample/prune; periods boundaries (today UTC, 48h,7d,30d) with synthetic
  points/fills; P&L $/%, transactions, wins/losses/win rate/profit factor, partial points, staleness,
  persistence round-trip/sample throttle, best/worst agents, dailyPnl, drawdown, max 240 series points,
  missing/corrupt trace, empty history fallback.

## 3. Orchestrator/status integration (Lead)

- Create analytics after ledger; `init()` loads with `{traceFile: paths.traces, fills: collectFills(), nowMs}`.
- At the end of each tick (after executions/agents, before buildSnapshot) `record` the account equity,
  fair trading P&L, contributed capital, fills count, orders count, positions, gross exposure.
- `buildSnapshot()` computes `analytics.view({nowMs, current, fills, agents})` once and exposes:
  - top-level `analytics` (full view)
  - `engine.analytics` (summary only: periods, metrics, stale/history; no full series? series can be
    included—UI state polling 5s, keep <=240×4 points);
  - per-agent `performance` optional: `{today,48h,7d,30d}` realized-fill P&L/transactions if cheap.
- `status.engine.activity` may reference the analytics metrics (no duplication required).
- `collectFills()`: for every registry agent, `ledger.history(id,{limit:200})`; normalize/sort by atMs;
  include dead agents for history. Use this for analytics and period transactions.
- Performance: parsing 11k traces lines once at init is acceptable; subsequent status only reads points.
- Keep `status` JSON bounded (~<1.5MB).

## 4. UI requirements (plugin-packager, `client.js`, tests, README)

Add a **Performance analytics** section to the main Overview (still main UI, not a new tab required):
- **Period strip**: four cards Today / 48H / 7D / 30D, each showing P&L **$**, P&L **%**, and
  **transactions**; click selects that period; show partial/stale badge where applicable.
- **Chart**: inline SVG cumulative P&L ($ line/area) for the selected period, zero line, hover tooltip
  points, x-axis time labels, y-axis $ labels; optionally overlay trade-count bars below. No external
  chart library. Show "history starts …" / "last data …" when partial/stale; empty state.
- **Additional metrics grid/cards** (use `analytics.metrics`): win rate, profit factor, avg P&L/trade,
  max drawdown (30d), active/idle bots, capital utilization/exposure, transactions, Sharpe/volatility,
  best/worst bot, fallback-spec count, policy stance mix.
- **Cohort comparison** Aggressive/Balanced/Conservative: bots, trading P&L, return/Capital, trades,
  win rate.
- **Bot performance table/leaderboard** using existing status agents + period analytics:
  name, profile, equity, trading P&L, return on capital, trades, win rate (where available), positions,
  exposure, idle marker, fallback spec marker; sortable. Reuse/keep existing agent table detail drawer.
- **Dollar and percent** format consistently; P&L is trading/account only, never rewards or aggressive
  capital. Keep v3.3 fair P&L/rewards and v3.4 target/cohort sections.
- Export pure helpers for tests: e.g. `periodCards`, `analyticsSeriesPoints`, `periodPnlText`,
  `performanceMetrics`, `cohortRows`, `botPerformanceRows`, `formatPct`.
- Tests: mappings for all periods/values, chart path/points, partial/stale/empty, best/worst, metrics,
  cohort rows, bot leaderboard sorting/idle/fallback, no secrets, old-snapshot fallbacks; keep existing
  plugin suite green. README documents the section/metrics.

## 5. Suggested metrics (document and implement where cheap)

Primary: P&L $/% per period, transactions, win rate, profit factor, avg P&L/trade, max drawdown, Sharpe
(30d), volatility, active/idle bots, capital utilization/gross exposure, cohort returns, best/worst bot,
fallback/idle diagnostics. Useful extras displayed read-only: cash/BP, positions, order count, reward
capital/rewards lifetime, treasury pool/runway, target progress, policy stance mix, no-hypothesis skips.
Definitions must be visible in tooltips/help text.

## 6. Tests/acceptance

- `test/analytics.test.js` unit suite green; all existing suites unchanged/green; new suite counted.
- Orchestrator status contains `analytics` with four periods and bounded series; real live-state copy
  bootstrap produces sensible 7d/30d P&L from traces/fills even with an old stopped engine; current tick
  appends samples.
- UI plugin tests green; rendered section has period cards, chart, metrics, cohort, leaderboard;
  partial/stale/empty handled; old snapshots degrade.
- Security: no secrets in analytics/status/marketView, no new order/broker surface.
- Docs: this contract, RUNBOOK §8j (read metrics), README/CHANGELOG v3.6, CONTROL-PANEL analytics status.
- Independent verifier final; release v3.6.0.
