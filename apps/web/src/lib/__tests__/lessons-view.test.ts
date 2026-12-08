import { describe, expect, it } from 'vitest';
import { lessonCell, lessonRows, type LessonsPayload } from '../lessons-view';

const stat = (trades: number, avgNetR: number | null, others = 6, othersAvgNetR: number | null = 0.2, block = false) => ({ trades, avgNetR, others, othersAvgNetR, block });

describe('lessons view', () => {
  it('counts trades left to the minimum and marks a losing situation as WATCH until then', () => {
    expect(lessonCell('LATE_SESSION', stat(4, -0.75), 10, true)).toMatchObject({ tradesToMin: 6, status: 'WATCH' });
    expect(lessonCell('LATE_SESSION', stat(4, 0.3), 10, true)).toMatchObject({ status: 'OK' });
    expect(lessonCell('LATE_SESSION', undefined, 10, true)).toMatchObject({ tradesToMin: 10, status: 'NO_DATA' });
    expect(lessonCell('LATE_SESSION', stat(12, -0.5, 6, 0.2, true), 10, true)).toMatchObject({ tradesToMin: 0, status: 'BLOCKED' });
  });
  it('a legacy block on a lesson the legacy engine does not apply is recorded only', () => {
    const p: LessonsPayload = { rules: { minTrades: 10, minOtherTrades: 5, windowDays: 60 }, newEngine: null, legacyEngine: { at: 0, byStrategy: { A2: { strategy: 'A2', trades: 16, lessons: { COUNTER_TREND: stat(10, -0.8, 6, 0.4, true), LATE_SESSION: stat(3, -0.5) } } } } };
    const [row] = lessonRows(p, () => false);
    expect(row.cells.find((c) => c.lesson === 'COUNTER_TREND')).toMatchObject({ status: 'RECORDED_ONLY', applied: false });
    expect(row).toMatchObject({ engine: 'LEGACY', blocked: 0, watching: 1 });
  });
  it('sorts blocked strategies first and flags owner-disabled ones', () => {
    const p: LessonsPayload = {
      newEngine: { at: 0, byStrategy: { X: { strategy: 'X', trades: 30, lessons: {} }, Y: { strategy: 'Y', trades: 12, lessons: { QUIET_MARKET: stat(10, -0.4, 2, null, true) } } } },
      legacyEngine: null,
    };
    const rows = lessonRows(p, (id) => id === 'X');
    expect(rows.map((r) => r.strategy)).toEqual(['Y', 'X']);
    expect(rows[0].blocked).toBe(1);
    expect(rows[1].disabled).toBe(true);
    expect(lessonRows(null)).toEqual([]);
  });
});
