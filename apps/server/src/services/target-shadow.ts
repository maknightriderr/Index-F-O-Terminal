// ============================================================
// TARGET SHADOW — nearer targets on recorded setups (9 Dec 2026)
// ============================================================
// Measurement only: nothing in the decision path imports this module, and it
// never calls the broker. It reads setup_events and bar_archive (migration 041).
//
// The question (owner review, 9 Dec 2026): a trigger family's T1 is a
// liquidity pool, often several ATR away, and it rarely prints inside a
// session, so most trades end at the stop or at the session's last close.
// Would a nearer target have done better on the SAME setups?
//
// How: every trigger-family CANDIDATE row (its own entry, stop, T1 and ATR) is
// graded on the archived 15-minute bars of its underlying under each rule in
// TARGET_VARIANTS. The stop, the fill and the horizon are the same for every
// rule; only the target moves. The rules are setup-events-grading.ts's: a
// limit fill at the entry on the first bar whose range holds it (else
// NO_FILL), the stop first when one bar spans both, 8 hours, and an unresolved
// trade at its last close.
//
// Bars: by default exactly the production grader's (bar_time after the row's
// time, which is the decision bar's close), so the T1 rule reproduces the
// stored result_r; `check` counts how often it does. Bars are stamped at their
// open, so that convention skips the first bar after the decision;
// `includeFirstBar` grades from that bar instead.
//
// Read it as hindsight: the rules were chosen after reading these trades, so
// only rows from TARGET_SHADOW_REGISTERED_AT on are out of sample. Underlying
// path only: option theta and IV are not modelled. Net figures use the row's
// measured cost_r; rows without one are left out of the net averages, never
// filled in. On MCX the archive holds the near-month future, so a row decided
// on the expiring contract on a roll day may be graded on the next one.
// ============================================================

import { isStrategyDisabled } from '@fno/shared';
import { sql } from '../lib/db.js';
import { gradePath, type GradeBar } from './grade-path.js';
import { firstFillIndex, SETUP_GRADING_HORIZON_MS } from './setup-events-grading.js';
import { profitFactor, segmentOf, type Segment } from './diagnostics-metrics.js';
import type { DiagnosticsQuery } from './signal-diagnostics.js';

export const TARGET_SHADOW_VERSION = 'TARGET-SHADOW-1.0';
/** Registered 10 Dec 2026 00:00 IST: rows from then on are the out-of-sample test of these rules. */
export const TARGET_SHADOW_REGISTERED_AT = Date.parse('2026-12-10T00:00:00+05:30');
/** Without a `from`, the report reads the last four weeks. */
export const TARGET_SHADOW_DEFAULT_DAYS = 28;
/** A safety bound on one report's rows (the whole record was ~4,300 candidates on 9 Dec 2026). */
export const TARGET_SHADOW_MAX_ROWS = 20_000;
/** The ATR cap of T1_MAX_2_5ATR, in ATR of the trigger's own 15-minute bars. */
export const T1_ATR_CAP = 2.5;

/** Pre-registered 9 Dec 2026. Same stop, fill and horizon for each; only the target differs. */
export const TARGET_VARIANTS = [
  { id: 'T1', rule: "The trigger's own T1 (what the legacy slot trades today)" },
  { id: 'R1', rule: 'Entry ± 1 × the stop distance' },
  { id: 'R1_5', rule: 'Entry ± 1.5 × the stop distance' },
  { id: 'R2', rule: 'Entry ± 2 × the stop distance' },
  { id: 'T1_MAX_2R', rule: 'T1, but no further than 2 × the stop distance' },
  { id: 'T1_MAX_2_5ATR', rule: 'T1, but no further than 2.5 ATR' },
] as const;
export type TargetVariantId = (typeof TARGET_VARIANTS)[number]['id'];

export interface ShadowLevels {
  direction: 1 | -1;
  entry: number;
  stop: number;
  t1: number;
  /** The trigger's ATR at the decision: stop_points ÷ stop_atr. */
  atr: number;
  /** Stop distance in price points (1R). */
  risk: number;
}

const fin = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);
const r4 = (n: number) => Math.round(n * 10000) / 10000;

/**
 * Pure: the row's levels when every rule can be graded on them, else null. A row
 * missing any rule's input (a T1 on the profit side, an ATR) is left out of every
 * rule, so all of them are compared on the same rows.
 */
export function shadowLevels(r: { direction: string; entry: number | null; stop: number | null; t1: number | null; stopPoints: number | null; stopAtr: number | null }): ShadowLevels | null {
  const direction = r.direction === 'BULLISH' ? 1 : r.direction === 'BEARISH' ? -1 : 0;
  const { entry, stop, t1, stopPoints, stopAtr } = r;
  if (direction === 0 || !fin(entry) || !fin(stop) || !fin(t1)) return null;
  const risk = direction * (entry - stop);
  const reward = direction * (t1 - entry);
  const atr = fin(stopPoints) && fin(stopAtr) && stopAtr > 0 ? stopPoints / stopAtr : null;
  if (!(risk > 0) || !(reward > 0) || atr == null || !(atr > 0)) return null;
  return { direction, entry, stop, t1, atr, risk };
}

/** Pure: one rule's target price. A cap that is further than T1 leaves T1 exactly as recorded. */
export function variantTarget(id: TargetVariantId, l: ShadowLevels): number {
  const at = (distance: number) => l.entry + l.direction * distance;
  const t1Distance = l.direction * (l.t1 - l.entry);
  const capped = (cap: number) => (t1Distance <= cap ? l.t1 : at(cap));
  switch (id) {
    case 'T1':
      return l.t1;
    case 'R1':
      return at(l.risk);
    case 'R1_5':
      return at(1.5 * l.risk);
    case 'R2':
      return at(2 * l.risk);
    case 'T1_MAX_2R':
      return capped(2 * l.risk);
    case 'T1_MAX_2_5ATR':
      return capped(T1_ATR_CAP * l.atr);
  }
}

export type TrendAlignment = 'WITH_TREND' | 'COUNTER_TREND' | 'NO_TREND' | 'UNKNOWN';

/**
 * Pure: the candidate's direction against the event engine's market state at the
 * decision bar (context.marketState). Only TRENDING_UP and TRENDING_DOWN carry a
 * direction; every other state (BALANCED, COMPRESSION, EXPANSION, EXHAUSTION,
 * REVERSAL) is NO_TREND.
 */
export function trendAlignment(direction: string, marketState: string | null | undefined): TrendAlignment {
  const dir = direction === 'BULLISH' ? 1 : direction === 'BEARISH' ? -1 : 0;
  if (!marketState || dir === 0) return 'UNKNOWN';
  if (marketState === 'TRENDING_UP') return dir > 0 ? 'WITH_TREND' : 'COUNTER_TREND';
  if (marketState === 'TRENDING_DOWN') return dir < 0 ? 'WITH_TREND' : 'COUNTER_TREND';
  return 'NO_TREND';
}

export interface ArchivedBar extends GradeBar {
  /** Bar OPEN time, epoch ms (bar_archive.bar_time). */
  time: number;
}

/**
 * Pure: the bars one row is graded on, oldest first: after the row's time (the
 * production grader's rule) or from it with `includeFirstBar`, up to the
 * grading horizon (inclusive, like the grader's broker request).
 */
export function horizonBars(bars: readonly ArchivedBar[], rowTime: number, includeFirstBar = false): ArchivedBar[] {
  const end = rowTime + SETUP_GRADING_HORIZON_MS;
  return bars.filter((b) => (includeFirstBar ? b.time >= rowTime : b.time > rowTime) && b.time <= end);
}

export type ShadowOutcome = 'TARGET' | 'STOP' | 'TIME';

export interface VariantGrade {
  /** −1 at the stop, the target's distance in R at the target, else the last close in R. */
  r: number;
  outcome: ShadowOutcome;
  /** Bars from the fill bar to the exit, both counted. */
  bars: number;
}

export interface GradedShadowRow {
  status: 'GRADED';
  variants: Record<TargetVariantId, VariantGrade>;
  /** With no target at all: the best move before the stop (or the horizon), in R. The room any target had. */
  mfeBeforeStopR: number;
  t1R: number;
  t1Atr: number;
  riskAtr: number;
}

export type ShadowRowGrade = { status: 'NO_LEVELS' | 'NO_BARS' | 'NO_FILL' } | GradedShadowRow;

/** Pure: one row graded under every rule on the same bars (the row's horizon, oldest first). */
export function gradeShadowRow(levels: ShadowLevels | null, bars: readonly GradeBar[]): ShadowRowGrade {
  if (!levels) return { status: 'NO_LEVELS' };
  if (bars.length === 0) return { status: 'NO_BARS' };
  const fill = firstFillIndex(bars, levels.entry);
  if (fill < 0) return { status: 'NO_FILL' };
  const filled = bars.slice(fill);
  const variants = {} as Record<TargetVariantId, VariantGrade>;
  for (const v of TARGET_VARIANTS) {
    const p = gradePath(filled, levels.direction, levels.entry, levels.stop, variantTarget(v.id, levels));
    variants[v.id] = { r: r4(p.settledR), outcome: p.hitStop ? 'STOP' : p.hitTarget ? 'TARGET' : 'TIME', bars: p.exitIndex != null ? p.exitIndex + 1 : filled.length };
  }
  const free = gradePath(filled, levels.direction, levels.entry, levels.stop, levels.direction > 0 ? Infinity : -Infinity);
  const t1Distance = levels.direction * (levels.t1 - levels.entry);
  return {
    status: 'GRADED',
    variants,
    mfeBeforeStopR: r4(free.mfe / levels.risk),
    t1R: r4(t1Distance / levels.risk),
    t1Atr: r4(t1Distance / levels.atr),
    riskAtr: r4(levels.risk / levels.atr),
  };
}

/**
 * Pure: setup-events-grading.ts gradeRow's T1 grade of one row on these bars,
 * for `check`. Null where that grader would mark the row ungradeable.
 */
export function productionT1Grade(r: { direction: string; entry: number | null; stop: number | null; t1: number | null }, bars: readonly GradeBar[]): { fill: 'FILLED' | 'NO_FILL'; resultR: number | null } | null {
  const direction = r.direction === 'BULLISH' ? 1 : r.direction === 'BEARISH' ? -1 : 0;
  if (direction === 0 || !fin(r.entry) || !fin(r.stop) || !fin(r.t1) || bars.length === 0) return null;
  if (!(Math.abs(r.entry - r.stop) > 0)) return null;
  const fill = firstFillIndex(bars, r.entry);
  if (fill < 0) return { fill: 'NO_FILL', resultR: null };
  return { fill: 'FILLED', resultR: r4(gradePath(bars.slice(fill), direction, r.entry, r.stop, r.t1).settledR) };
}

/** One CANDIDATE row as the report reads it. */
export interface TargetShadowRow {
  /** setup_events.time: the decision bar's close, epoch ms. */
  time: number;
  instrument: string;
  exchange: string;
  direction: string;
  triggerId: string | null;
  entry: number | null;
  stop: number | null;
  t1: number | null;
  stopPoints: number | null;
  stopAtr: number | null;
  costR: number | null;
  /** context.risk.wouldTrade: the candidate passed the router's own risk check. */
  wouldTrade: boolean;
  marketState: string | null;
  /** context.arbitration.role: SELECTED is the one setup per parent move. */
  role: string | null;
  /** What the production grader stored, for `check`. */
  storedResultR: number | null;
  storedFill: string | null;
}

export interface TargetShadowOptions {
  /** Grade from the first bar after the decision (bar_time = the row's time) instead of the production grader's next one. */
  includeFirstBar?: boolean;
}

export interface VariantStats {
  trades: number;
  totalR: number;
  avgR: number | null;
  /** Trades with a measured cost_r, and their average R after it. */
  netTrades: number;
  avgNetR: number | null;
  winRate: number | null;
  targetRate: number | null;
  stopRate: number | null;
  timeRate: number | null;
  profitFactor: number | null;
  avgBarsHeld: number | null;
}

export interface TargetShadowGroup {
  dimension: 'ALL' | 'BOOK' | 'SEGMENT' | 'TREND' | 'ENABLED_NOW_SEGMENT' | 'ENABLED_NOW_TREND' | 'TRIGGER' | 'TRIGGER_SEGMENT';
  key: string;
  /** TRIGGER rows: false when the owner has turned the trigger off (DISABLED_STRATEGIES). */
  enabledNow: boolean | null;
  candidates: number;
  noLevels: number;
  noBars: number;
  noFill: number;
  graded: number;
  medianT1R: number | null;
  medianT1Atr: number | null;
  medianRiskAtr: number | null;
  mfeBeforeStopR: { p25: number | null; p50: number | null; p75: number | null };
  variants: Record<TargetVariantId, VariantStats>;
}

const DIMENSION_ORDER: TargetShadowGroup['dimension'][] = ['ALL', 'BOOK', 'SEGMENT', 'TREND', 'ENABLED_NOW_SEGMENT', 'ENABLED_NOW_TREND', 'TRIGGER', 'TRIGGER_SEGMENT'];

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: readonly number[]) => (xs.length > 0 ? r4(sum(xs) / xs.length) : null);
const share = (n: number, d: number) => (d > 0 ? r4(n / d) : null);

/** Pure: nearest-rank quantile of an unsorted list; null when empty. */
export function quantile(xs: readonly number[], p: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
}

function variantStats(rows: ReadonlyArray<{ grade: GradedShadowRow; costR: number | null }>, id: TargetVariantId): VariantStats {
  const rs = rows.map((x) => x.grade.variants[id].r);
  const net = rows.filter((x) => x.costR != null).map((x) => x.grade.variants[id].r - (x.costR as number));
  const outcomes = (o: ShadowOutcome) => rows.filter((x) => x.grade.variants[id].outcome === o).length;
  return {
    trades: rs.length,
    totalR: r4(sum(rs)),
    avgR: mean(rs),
    netTrades: net.length,
    avgNetR: mean(net),
    winRate: share(rs.filter((r) => r > 0).length, rs.length),
    targetRate: share(outcomes('TARGET'), rs.length),
    stopRate: share(outcomes('STOP'), rs.length),
    timeRate: share(outcomes('TIME'), rs.length),
    profitFactor: profitFactor(rs),
    avgBarsHeld: mean(rows.map((x) => x.grade.variants[id].bars)),
  };
}

/**
 * Pure: the report over rows already read. Only candidates that passed the
 * router's own risk check (wouldTrade) are graded; `barsOf` returns one
 * underlying's archived 15-minute bars, oldest first.
 */
export function buildTargetShadowReport(rows: readonly TargetShadowRow[], barsOf: (exchange: string, instrument: string) => readonly ArchivedBar[], opts: TargetShadowOptions = {}) {
  const includeFirstBar = opts.includeFirstBar === true;
  const population = { candidates: rows.length, notWouldTrade: 0, graded: 0, noLevels: 0, noBars: 0, noFill: 0 };
  const check = { compared: 0, matched: 0 };
  interface Acc {
    dimension: TargetShadowGroup['dimension'];
    key: string;
    enabledNow: boolean | null;
    candidates: number;
    noLevels: number;
    noBars: number;
    noFill: number;
    rows: Array<{ grade: GradedShadowRow; costR: number | null }>;
  }
  const groups = new Map<string, Acc>();

  for (const row of rows) {
    const all = barsOf(row.exchange, row.instrument);
    // The production grader grades every CANDIDATE row, eligible or not: check them all.
    if (row.storedFill === 'FILLED' || row.storedFill === 'NO_FILL') {
      const mine = productionT1Grade(row, horizonBars(all, row.time, false));
      if (mine) {
        check.compared++;
        if (mine.fill === row.storedFill && (mine.fill === 'NO_FILL' || (row.storedResultR != null && mine.resultR != null && Math.abs(mine.resultR - row.storedResultR) < 0.00011))) check.matched++;
      }
    }
    if (!row.wouldTrade) {
      population.notWouldTrade++;
      continue;
    }
    const grade = gradeShadowRow(shadowLevels(row), horizonBars(all, row.time, includeFirstBar));
    if (grade.status === 'GRADED') population.graded++;
    else if (grade.status === 'NO_LEVELS') population.noLevels++;
    else if (grade.status === 'NO_BARS') population.noBars++;
    else population.noFill++;

    const triggerId = row.triggerId ?? '—';
    const enabledNow = row.triggerId != null && !isStrategyDisabled(row.triggerId);
    const segment: Segment = segmentOf(row.exchange, row.instrument);
    const trend = trendAlignment(row.direction, row.marketState);
    const keys: Array<[TargetShadowGroup['dimension'], string, boolean | null]> = [
      ['ALL', 'ALL', null],
      ['SEGMENT', segment, null],
      ['TREND', trend, null],
      ['TRIGGER', triggerId, enabledNow],
      ['TRIGGER_SEGMENT', `${triggerId} ${segment}`, enabledNow],
    ];
    // The arbitrated book: only each parent move's selected setup, so one move is never counted twice.
    if (row.role === 'SELECTED') keys.push(['BOOK', 'ONE_PER_PARENT', null]);
    if (enabledNow) keys.push(['BOOK', 'ENABLED_NOW', null], ['ENABLED_NOW_SEGMENT', segment, null], ['ENABLED_NOW_TREND', trend, null]);

    for (const [dimension, key, enabled] of keys) {
      const id = `${dimension}|${key}`;
      const g = groups.get(id) ?? { dimension, key, enabledNow: enabled, candidates: 0, noLevels: 0, noBars: 0, noFill: 0, rows: [] };
      g.candidates++;
      if (grade.status === 'GRADED') g.rows.push({ grade, costR: row.costR });
      else if (grade.status === 'NO_LEVELS') g.noLevels++;
      else if (grade.status === 'NO_BARS') g.noBars++;
      else g.noFill++;
      groups.set(id, g);
    }
  }

  const out: TargetShadowGroup[] = [...groups.values()]
    .sort((a, b) => DIMENSION_ORDER.indexOf(a.dimension) - DIMENSION_ORDER.indexOf(b.dimension) || a.key.localeCompare(b.key))
    .map((g) => {
      const variants = {} as Record<TargetVariantId, VariantStats>;
      for (const v of TARGET_VARIANTS) variants[v.id] = variantStats(g.rows, v.id);
      const mfe = g.rows.map((x) => x.grade.mfeBeforeStopR);
      return {
        dimension: g.dimension,
        key: g.key,
        enabledNow: g.enabledNow,
        candidates: g.candidates,
        noLevels: g.noLevels,
        noBars: g.noBars,
        noFill: g.noFill,
        graded: g.rows.length,
        medianT1R: quantile(g.rows.map((x) => x.grade.t1R), 0.5),
        medianT1Atr: quantile(g.rows.map((x) => x.grade.t1Atr), 0.5),
        medianRiskAtr: quantile(g.rows.map((x) => x.grade.riskAtr), 0.5),
        mfeBeforeStopR: { p25: quantile(mfe, 0.25), p50: quantile(mfe, 0.5), p75: quantile(mfe, 0.75) },
        variants,
      };
    });

  return {
    version: TARGET_SHADOW_VERSION,
    registeredAt: new Date(TARGET_SHADOW_REGISTERED_AT).toISOString(),
    variants: TARGET_VARIANTS,
    rules: {
      population: 'Trigger-family CANDIDATE rows that passed the router’s own risk check (context.risk.wouldTrade).',
      bars: includeFirstBar
        ? 'Archived 15-minute bars of the underlying from the first bar after the decision (one bar earlier than the production grader), 8 hours.'
        : 'Archived 15-minute bars of the underlying after the row’s time, 8 hours: the production grader’s own bars.',
      fill: 'A limit at the entry: the first bar whose range holds it; NO_FILL otherwise.',
      exit: 'Stop first when one bar spans both levels; an unresolved trade at its last close (TIME).',
      net: 'R minus the row’s measured cost_r; rows without one are not in the net averages.',
      caveat: 'Hindsight: the rules were chosen after reading these trades. Underlying path only; option theta and IV are not modelled.',
    },
    includeFirstBar,
    population,
    /** The T1 rule on the production grader's bars against the stored result_r: a test of the archived bars. */
    check,
    groups: out,
  };
}

const num = (v: string | number | null | undefined): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * The report over the database: CANDIDATE rows whose whole horizon is over,
 * from `q.since` (default: the last TARGET_SHADOW_DEFAULT_DAYS days), and the
 * archived bars of their underlyings. Read-only.
 */
export async function targetShadowReport(q: DiagnosticsQuery, opts: TargetShadowOptions = {}, now = Date.now()) {
  const since = q.since ?? new Date(now - TARGET_SHADOW_DEFAULT_DAYS * 86_400_000);
  const until = new Date(Math.min(q.until?.getTime() ?? now, now - SETUP_GRADING_HORIZON_MS));
  const raw = await sql<
    {
      time: Date;
      instrument: string;
      exchange: string;
      direction: string;
      trigger_type: string | null;
      entry: string | null;
      stop: string | null;
      t1: string | null;
      stop_points: string | null;
      stop_atr: string | null;
      cost_r: string | null;
      result_r: string | null;
      fill_status: string | null;
      would_trade: string | null;
      market_state: string | null;
      role: string | null;
    }[]
  >`
    SELECT time, instrument, exchange, direction, trigger_type, entry, stop, t1, stop_points, stop_atr, cost_r, result_r, fill_status,
      context->'risk'->>'wouldTrade' AS would_trade, context->>'marketState' AS market_state, context->'arbitration'->>'role' AS role
    FROM setup_events
    WHERE event_type = 'CANDIDATE' AND time >= ${since} AND time < ${until}
      AND (${q.instrument}::text IS NULL OR instrument = ${q.instrument})
    ORDER BY time ASC
    LIMIT ${TARGET_SHADOW_MAX_ROWS}
  `;
  const rows: TargetShadowRow[] = raw.map((r) => ({
    time: new Date(r.time).getTime(),
    instrument: r.instrument,
    exchange: r.exchange,
    direction: r.direction,
    triggerId: r.trigger_type,
    entry: num(r.entry),
    stop: num(r.stop),
    t1: num(r.t1),
    stopPoints: num(r.stop_points),
    stopAtr: num(r.stop_atr),
    costR: num(r.cost_r),
    wouldTrade: r.would_trade === 'true',
    marketState: r.market_state,
    role: r.role,
    storedResultR: num(r.result_r),
    storedFill: r.fill_status,
  }));

  const bySymbol = new Map<string, ArchivedBar[]>();
  if (rows.length > 0) {
    const symbols = [...new Set(rows.map((r) => r.instrument))];
    const first = new Date(rows[0].time);
    const last = new Date(rows[rows.length - 1].time + SETUP_GRADING_HORIZON_MS);
    const bars = await sql<{ symbol: string; exchange: string; bar_time: Date; high: string; low: string; close: string }[]>`
      SELECT symbol, exchange, bar_time, high, low, close FROM bar_archive
      WHERE interval = '15m' AND symbol = ANY(${symbols}) AND bar_time >= ${first} AND bar_time <= ${last}
      ORDER BY bar_time ASC
    `;
    for (const b of bars) {
      const key = `${b.exchange}:${b.symbol}`;
      const list = bySymbol.get(key) ?? [];
      list.push({ time: new Date(b.bar_time).getTime(), high: Number(b.high), low: Number(b.low), close: Number(b.close) });
      bySymbol.set(key, list);
    }
  }

  return {
    window: { from: since.toISOString(), to: until.toISOString(), outOfSample: since.getTime() >= TARGET_SHADOW_REGISTERED_AT, truncated: raw.length >= TARGET_SHADOW_MAX_ROWS },
    ...buildTargetShadowReport(rows, (exchange, instrument) => bySymbol.get(`${exchange}:${instrument}`) ?? [], opts),
  };
}
