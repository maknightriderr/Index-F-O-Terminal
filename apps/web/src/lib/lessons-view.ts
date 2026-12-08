// ============================================================
// LESSONS VIEW (owner, 8 Dec): what each strategy has learned from its own closed paper trades, per situation.
// Pure: shapes GET /api/learning/lessons into rows. Read-only; nothing here changes a strategy.
// ============================================================

import { isStrategyDisabled } from '@fno/shared';

export const LESSON_ORDER = ['COUNTER_TREND', 'QUIET_MARKET', 'LATE_SESSION', 'EXPIRY_DAY', 'AFTER_LOSING_STREAK'] as const;
export type LessonKey = typeof LESSON_ORDER[number];

export const LESSON_LABEL: Record<LessonKey, string> = {
  COUNTER_TREND: 'Against the trend',
  QUIET_MARKET: 'Quiet market',
  LATE_SESSION: 'Late session',
  EXPIRY_DAY: 'Expiry day',
  AFTER_LOSING_STREAK: 'After a losing streak',
};

/**
 * Which lessons each engine actually acts on. The new engine refuses on all five. The legacy engine refuses on
 * late session / expiry day / losing streak through these lessons; against-the-trend and quiet-market are
 * recorded here for the stats only, because the legacy engine has its own regime rule for those two.
 */
export const APPLIED: Record<'NEW' | 'LEGACY', ReadonlySet<LessonKey>> = {
  NEW: new Set(LESSON_ORDER),
  LEGACY: new Set<LessonKey>(['LATE_SESSION', 'EXPIRY_DAY', 'AFTER_LOSING_STREAK']),
};

export interface LessonStat { trades: number; avgNetR: number | null; others: number; othersAvgNetR: number | null; block: boolean }
export interface StrategyLessons { strategy: string; trades: number; lessons: Partial<Record<LessonKey, LessonStat>> }
export interface LessonsPayload {
  version?: string;
  rules?: { minTrades: number; minOtherTrades: number; windowDays: number };
  newEngine?: { at: number; byStrategy: Record<string, StrategyLessons> } | null;
  legacyEngine?: { at: number; byStrategy: Record<string, StrategyLessons> } | null;
}

export type LessonStatus = 'BLOCKED' | 'RECORDED_ONLY' | 'WATCH' | 'OK' | 'NO_DATA';
export interface LessonCell {
  lesson: LessonKey;
  trades: number;
  avgNetR: number | null;
  others: number;
  othersAvgNetR: number | null;
  /** Trades still needed in this situation before a block is even possible (0 once the minimum is reached). */
  tradesToMin: number;
  status: LessonStatus;
  applied: boolean;
}
export interface LessonRow { engine: 'NEW' | 'LEGACY'; strategy: string; trades: number; disabled: boolean; cells: LessonCell[]; blocked: number; watching: number }

/**
 * BLOCKED: the rule is met and this engine acts on it. RECORDED_ONLY: the rule is met but this engine does not act on
 * this lesson. WATCH: losing in this situation and worse than elsewhere, but fewer than minTrades yet. OK: not losing
 * here, or not worse than elsewhere. NO_DATA: no trade was entered in this situation.
 */
export function lessonCell(lesson: LessonKey, s: LessonStat | undefined, minTrades: number, applied: boolean): LessonCell {
  const trades = s?.trades ?? 0, avg = s?.avgNetR ?? null;
  const base = { lesson, trades, avgNetR: avg, others: s?.others ?? 0, othersAvgNetR: s?.othersAvgNetR ?? null, tradesToMin: Math.max(0, minTrades - trades), applied };
  if (!s || trades === 0) return { ...base, status: 'NO_DATA' };
  if (s.block) return { ...base, status: applied ? 'BLOCKED' : 'RECORDED_ONLY' };
  const losing = avg != null && avg < 0 && (s.othersAvgNetR == null || avg < s.othersAvgNetR);
  return { ...base, status: losing && trades < minTrades ? 'WATCH' : 'OK' };
}

export function lessonRows(p: LessonsPayload | null, disabled: (id: string) => boolean = isStrategyDisabled): LessonRow[] {
  if (!p) return [];
  const min = p.rules?.minTrades ?? 10;
  const rows: LessonRow[] = [];
  for (const [engine, src] of [['NEW', p.newEngine], ['LEGACY', p.legacyEngine]] as const) {
    for (const s of Object.values(src?.byStrategy ?? {})) {
      const cells = LESSON_ORDER.map((id) => lessonCell(id, s.lessons[id], min, APPLIED[engine].has(id)));
      rows.push({ engine, strategy: s.strategy, trades: s.trades, disabled: disabled(s.strategy), cells, blocked: cells.filter((c) => c.status === 'BLOCKED').length, watching: cells.filter((c) => c.status === 'WATCH').length });
    }
  }
  // Most urgent first: blocks, then watched situations, then most trades.
  return rows.sort((a, b) => b.blocked - a.blocked || b.watching - a.watching || b.trades - a.trades || a.strategy.localeCompare(b.strategy));
}
