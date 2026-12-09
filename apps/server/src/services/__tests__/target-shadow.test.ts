// ============================================================
// TARGET SHADOW (9 Dec 2026): nearer targets on recorded trigger candidates.
// Measurement only — graded on archived bars, never read by a decision.
// ============================================================

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const calls: Array<{ text: string; values: unknown[] }> = [];
let replies: unknown[][] = [];
vi.mock('../../lib/db.js', () => ({
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join('?'), values });
    return Promise.resolve(replies.shift() ?? []);
  },
}));
vi.mock('../../lib/logger.js', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));

const S = await import('../target-shadow.js');
const { SETUP_GRADING_HORIZON_MS } = await import('../setup-events-grading.js');

const M15 = 15 * 60_000;
/** The decision bar's close: setup_events.time of a CANDIDATE row. */
const T0 = Date.parse('2026-12-01T10:00:00+05:30');
const bar = (i: number, low: number, high: number, close: number): import('../target-shadow.js').ArchivedBar => ({ time: T0 + i * M15, low, high, close });

const row = (over: Partial<import('../target-shadow.js').TargetShadowRow> = {}): import('../target-shadow.js').TargetShadowRow => ({
  time: T0,
  instrument: 'NIFTY',
  exchange: 'NSE',
  direction: 'BULLISH',
  triggerId: 'A5',
  entry: 100,
  stop: 98,
  t1: 110,
  stopPoints: 2,
  stopAtr: 1, // ATR 2
  costR: 0.1,
  wouldTrade: true,
  marketState: 'TRENDING_UP',
  role: 'SELECTED',
  storedResultR: null,
  storedFill: null,
  ...over,
});

// Bar 0 opens at the row's time (the first bar after the decision); the production grader starts at bar 1.
const RUN_THEN_STOP = [
  bar(0, 97.5, 101, 100.5), // would stop every rule if graded (includeFirstBar)
  bar(1, 99.5, 102.5, 102), // fill; 1R (102) prints
  bar(2, 101, 103.2, 103), // 1.5R (103)
  bar(3, 102, 104.5, 104), // 2R (104)
  bar(4, 96, 104.8, 97), // stop (98) before 2.5 ATR (105) or T1 (110)
];

const levels = (over: Partial<Parameters<typeof S.shadowLevels>[0]> = {}) => S.shadowLevels({ direction: 'BULLISH', entry: 100, stop: 98, t1: 110, stopPoints: 2, stopAtr: 1, ...over });

describe('target shadow: levels and targets', () => {
  it('derives ATR from stop_points ÷ stop_atr and places every rule on the profit side', () => {
    const l = levels()!;
    expect(l).toEqual({ direction: 1, entry: 100, stop: 98, t1: 110, atr: 2, risk: 2 });
    expect(Object.fromEntries(S.TARGET_VARIANTS.map((v) => [v.id, S.variantTarget(v.id, l)]))).toEqual({ T1: 110, R1: 102, R1_5: 103, R2: 104, T1_MAX_2R: 104, T1_MAX_2_5ATR: 105 });
    const bear = S.shadowLevels({ direction: 'BEARISH', entry: 100, stop: 102, t1: 90, stopPoints: 2, stopAtr: 0.5 })!; // ATR 4
    expect(Object.fromEntries(S.TARGET_VARIANTS.map((v) => [v.id, S.variantTarget(v.id, bear)]))).toEqual({ T1: 90, R1: 98, R1_5: 97, R2: 96, T1_MAX_2R: 96, T1_MAX_2_5ATR: 90 });
  });

  it('a cap further than T1 leaves T1 exactly as recorded', () => {
    const near = levels({ t1: 103.3 })!;
    expect(S.variantTarget('T1_MAX_2R', near)).toBe(103.3);
    expect(S.variantTarget('T1_MAX_2_5ATR', near)).toBe(103.3);
  });

  it('a row any rule cannot be graded on is left out of every rule', () => {
    expect(levels({ t1: 95 })).toBeNull(); // T1 on the loss side
    expect(levels({ t1: 100 })).toBeNull();
    expect(levels({ stop: 101 })).toBeNull(); // stop on the profit side
    expect(levels({ stopAtr: null })).toBeNull(); // no ATR
    expect(levels({ stopAtr: 0 })).toBeNull();
    expect(levels({ t1: null })).toBeNull();
    expect(levels({ direction: 'NEUTRAL' })).toBeNull();
  });

  it('trend alignment reads only the trending states as a direction', () => {
    expect(S.trendAlignment('BULLISH', 'TRENDING_UP')).toBe('WITH_TREND');
    expect(S.trendAlignment('BEARISH', 'TRENDING_DOWN')).toBe('WITH_TREND');
    expect(S.trendAlignment('BULLISH', 'TRENDING_DOWN')).toBe('COUNTER_TREND');
    expect(S.trendAlignment('BEARISH', 'TRENDING_UP')).toBe('COUNTER_TREND');
    for (const s of ['BALANCED', 'COMPRESSION', 'EXPANSION', 'EXHAUSTION', 'REVERSAL']) expect(S.trendAlignment('BULLISH', s)).toBe('NO_TREND');
    expect(S.trendAlignment('BULLISH', null)).toBe('UNKNOWN');
    expect(S.trendAlignment('NEUTRAL', 'TRENDING_UP')).toBe('UNKNOWN');
  });
});

describe('target shadow: one row under every rule', () => {
  it('uses the production grader’s bars by default (after the row’s time), up to 8 hours', () => {
    const late = { time: T0 + SETUP_GRADING_HORIZON_MS + M15, low: 1, high: 2, close: 1 };
    const atEnd = { time: T0 + SETUP_GRADING_HORIZON_MS, low: 1, high: 2, close: 1 };
    expect(S.horizonBars([...RUN_THEN_STOP, atEnd, late], T0).map((b) => b.time)).toEqual([...RUN_THEN_STOP.slice(1).map((b) => b.time), atEnd.time]);
    expect(S.horizonBars(RUN_THEN_STOP, T0, true)[0].time).toBe(T0);
  });

  it('same stop, fill and horizon; only the target moves', () => {
    const g = S.gradeShadowRow(levels(), S.horizonBars(RUN_THEN_STOP, T0));
    expect(g.status).toBe('GRADED');
    if (g.status !== 'GRADED') return;
    expect(g.variants).toEqual({
      T1: { r: -1, outcome: 'STOP', bars: 4 },
      R1: { r: 1, outcome: 'TARGET', bars: 1 },
      R1_5: { r: 1.5, outcome: 'TARGET', bars: 2 },
      R2: { r: 2, outcome: 'TARGET', bars: 3 },
      T1_MAX_2R: { r: 2, outcome: 'TARGET', bars: 3 },
      T1_MAX_2_5ATR: { r: -1, outcome: 'STOP', bars: 4 },
    });
    // With no target: the move reached 104.8 before the stop bar settled it.
    expect(g.mfeBeforeStopR).toBe(2.4);
    expect([g.t1R, g.t1Atr, g.riskAtr]).toEqual([5, 5, 1]);
  });

  it('includeFirstBar grades from the bar that opens at the decision close', () => {
    const g = S.gradeShadowRow(levels(), S.horizonBars(RUN_THEN_STOP, T0, true));
    expect(g.status).toBe('GRADED');
    if (g.status !== 'GRADED') return;
    for (const v of S.TARGET_VARIANTS) expect(g.variants[v.id]).toEqual({ r: -1, outcome: 'STOP', bars: 1 });
  });

  it('a bar spanning both levels is the stop; an unresolved trade is its last close', () => {
    const both = S.gradeShadowRow(levels(), [bar(1, 97, 103, 100)]);
    if (both.status !== 'GRADED') throw new Error('expected a grade');
    expect(both.variants.R1).toEqual({ r: -1, outcome: 'STOP', bars: 1 });
    const drift = S.gradeShadowRow(levels(), [bar(1, 99.5, 100.5, 100.2), bar(2, 100, 101.5, 101)]);
    if (drift.status !== 'GRADED') throw new Error('expected a grade');
    expect(drift.variants.R1).toEqual({ r: 0.5, outcome: 'TIME', bars: 2 });
    expect(drift.variants.T1).toEqual({ r: 0.5, outcome: 'TIME', bars: 2 });
  });

  it('bearish mirror', () => {
    const l = S.shadowLevels({ direction: 'BEARISH', entry: 100, stop: 102, t1: 90, stopPoints: 2, stopAtr: 1 })!;
    const g = S.gradeShadowRow(l, [bar(1, 99, 100.5, 99.5), bar(2, 97.9, 99, 98), bar(3, 97, 102.5, 102)]);
    if (g.status !== 'GRADED') throw new Error('expected a grade');
    expect(g.variants.R1).toEqual({ r: 1, outcome: 'TARGET', bars: 2 });
    // 97 (1.5R) printed on the same bar as the stop (102): the stop counts.
    expect(g.variants.R1_5).toEqual({ r: -1, outcome: 'STOP', bars: 3 });
  });

  it('no fill, no bars, no levels', () => {
    expect(S.gradeShadowRow(levels(), [bar(1, 100.5, 103, 102)]).status).toBe('NO_FILL');
    expect(S.gradeShadowRow(levels(), []).status).toBe('NO_BARS');
    expect(S.gradeShadowRow(null, RUN_THEN_STOP).status).toBe('NO_LEVELS');
  });
});

describe('target shadow: the report', () => {
  const barsOf = (map: Record<string, import('../target-shadow.js').ArchivedBar[]>) => (exchange: string, instrument: string) => map[`${exchange}:${instrument}`] ?? [];

  it('grades only candidates that passed the router’s risk check, and groups them without double counting', () => {
    const rows = [
      row(), // A5 INDEX, with the trend, selected
      row({ triggerId: 'A3', role: 'ALTERNATIVE', marketState: 'TRENDING_DOWN' }), // owner-disabled trigger, counter-trend
      row({ triggerId: 'D2', instrument: 'CRUDEOIL', exchange: 'MCX', marketState: 'BALANCED', costR: null }),
      row({ triggerId: 'A2', instrument: 'RELIANCE', marketState: null }), // a stock: no bars archived → NO_BARS
      row({ wouldTrade: false }), // failed the router's own risk check
      row({ triggerId: 'B4', entry: 90, stop: 88, t1: 95 }), // never trades back to 90 → NO_FILL
      row({ triggerId: 'C3', t1: 97 }), // T1 on the loss side → NO_LEVELS
    ];
    const r = S.buildTargetShadowReport(rows, barsOf({ 'NSE:NIFTY': RUN_THEN_STOP, 'MCX:CRUDEOIL': RUN_THEN_STOP }));
    expect(r.population).toEqual({ candidates: 7, notWouldTrade: 1, graded: 3, noLevels: 1, noBars: 1, noFill: 1 });
    const g = (dimension: string, key: string) => r.groups.find((x) => x.dimension === dimension && x.key === key);

    const all = g('ALL', 'ALL')!;
    expect([all.candidates, all.graded, all.noFill, all.noBars, all.noLevels]).toEqual([6, 3, 1, 1, 1]);
    expect(all.variants.T1).toMatchObject({ trades: 3, totalR: -3, avgR: -1, stopRate: 1, targetRate: 0, winRate: 0, profitFactor: 0 });
    expect(all.variants.R2).toMatchObject({ trades: 3, totalR: 6, avgR: 2, targetRate: 1, profitFactor: null, avgBarsHeld: 3 });
    // Net: only the two rows with a measured cost_r (0.1 each).
    expect(all.variants.R2).toMatchObject({ netTrades: 2, avgNetR: 1.9 });
    expect(all.mfeBeforeStopR).toEqual({ p25: 2.4, p50: 2.4, p75: 2.4 });
    expect([all.medianT1R, all.medianT1Atr, all.medianRiskAtr]).toEqual([5, 5, 1]);

    expect(g('BOOK', 'ONE_PER_PARENT')!.graded).toBe(2); // the A3 alternative is not the parent's setup
    expect(g('BOOK', 'ENABLED_NOW')!.candidates).toBe(5); // A3 is owner-disabled
    expect(g('TRIGGER', 'A3')!.enabledNow).toBe(false);
    expect(g('TRIGGER', 'A5')!.enabledNow).toBe(true);
    expect(g('SEGMENT', 'MCX')!.graded).toBe(1);
    expect(g('SEGMENT', 'STOCK')!.noBars).toBe(1);
    expect(g('TREND', 'WITH_TREND')!.candidates).toBe(3);
    expect(g('TREND', 'COUNTER_TREND')!.candidates).toBe(1);
    expect(g('TREND', 'NO_TREND')!.candidates).toBe(1);
    expect(g('TREND', 'UNKNOWN')!.candidates).toBe(1);
    expect(g('ENABLED_NOW_TREND', 'COUNTER_TREND')).toBeUndefined();
    expect(g('TRIGGER_SEGMENT', 'D2 MCX')!.graded).toBe(1);
    expect(r.groups[0].dimension).toBe('ALL');
    expect(r.includeFirstBar).toBe(false);
  });

  it('check: the T1 rule on the production grader’s bars reproduces the stored result_r', () => {
    const rows = [
      row({ storedFill: 'FILLED', storedResultR: -1 }),
      row({ storedFill: 'FILLED', storedResultR: 0.5 }), // a different stored grade: not matched
      row({ entry: 90, stop: 88, t1: 95, storedFill: 'NO_FILL' }),
      row({ wouldTrade: false, storedFill: 'FILLED', storedResultR: -1 }), // checked too: the grader grades every candidate
      row({ storedFill: null }), // never graded: not compared
    ];
    const r = S.buildTargetShadowReport(rows, barsOf({ 'NSE:NIFTY': RUN_THEN_STOP }), { includeFirstBar: true });
    expect(r.check).toEqual({ compared: 4, matched: 3 });
    expect(r.includeFirstBar).toBe(true);
  });

  it('nearest-rank quantiles', () => {
    expect(S.quantile([4, 1, 3, 2], 0.25)).toBe(1);
    expect(S.quantile([4, 1, 3, 2], 0.5)).toBe(2);
    expect(S.quantile([4, 1, 3, 2], 0.75)).toBe(3);
    expect(S.quantile([], 0.5)).toBeNull();
  });
});

describe('target shadow: the database read', () => {
  beforeEach(() => {
    calls.length = 0;
    replies = [];
  });

  it('reads candidates whose 8-hour horizon is over and the archived bars of their underlyings', async () => {
    const now = T0 + 2 * 86_400_000;
    replies = [
      [
        {
          time: new Date(T0),
          instrument: 'NIFTY',
          exchange: 'NSE',
          direction: 'BULLISH',
          trigger_type: 'A5',
          entry: '100',
          stop: '98',
          t1: '110',
          stop_points: '2',
          stop_atr: '1',
          cost_r: '0.1',
          result_r: '-1',
          fill_status: 'FILLED',
          would_trade: 'true',
          market_state: 'TRENDING_UP',
          role: 'SELECTED',
        },
      ],
      RUN_THEN_STOP.map((b) => ({ symbol: 'NIFTY', exchange: 'NSE', bar_time: new Date(b.time), high: String(b.high), low: String(b.low), close: String(b.close) })),
    ];
    const r = await S.targetShadowReport({ since: null, until: null, instrument: null, strategyVersion: null, costVersion: null }, {}, now);
    expect(calls).toHaveLength(2);
    expect(calls[0].text).toContain("event_type = 'CANDIDATE'");
    // Default window: the last 28 days, and only rows whose whole horizon is over.
    expect(calls[0].values[0]).toEqual(new Date(now - S.TARGET_SHADOW_DEFAULT_DAYS * 86_400_000));
    expect(calls[0].values[1]).toEqual(new Date(now - SETUP_GRADING_HORIZON_MS));
    expect(calls[1].text).toContain('FROM bar_archive');
    expect(calls[1].text).toContain("interval = '15m'");
    expect(calls[1].values[0]).toEqual(['NIFTY']);
    expect(r.population.graded).toBe(1);
    expect(r.check).toEqual({ compared: 1, matched: 1 });
    expect(r.window.outOfSample).toBe(false);
    expect(r.groups.find((g) => g.dimension === 'ALL')!.variants.R1.avgR).toBe(1);
  });

  it('no candidates: no bar query', async () => {
    replies = [[]];
    const r = await S.targetShadowReport({ since: new Date('2026-12-10T00:00:00+05:30'), until: null, instrument: 'NIFTY', strategyVersion: null, costVersion: null }, {}, T0 + 30 * 86_400_000);
    expect(calls).toHaveLength(1);
    expect(r.population.candidates).toBe(0);
    expect(r.window.outOfSample).toBe(true);
  });
});

describe('target shadow: measurement only', () => {
  it('only the diagnostics API imports it', () => {
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== '__tests__') walk(p);
        } else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(src);
    const importers = files.filter((f) => /from '[./]+(services\/)?target-shadow\.js'/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(src, f));
    expect(importers).toEqual([path.join('api', 'diagnostics.ts')]);
  });
});
