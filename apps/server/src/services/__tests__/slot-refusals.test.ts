import { describe, it, expect, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({ sql: {} }));
vi.mock('../../lib/logger.js', () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} } }));
const { groupSlotRefusals, slotRefusalOutcome } = await import('../signal-diagnostics.js');

const row = (lifecycleId: string, over: Record<string, unknown> = {}) => ({ lifecycleId, triggerId: 'A5', exchange: 'MCX', instrument: 'SILVER', time: 1, decision: 'INELIGIBLE', refusalCode: 'REWARD_RISK_TOO_LOW', ...over });

describe('slot refusals per trigger (measurement only)', () => {
  it('counts each candidate once: MINTED if any of its rows minted, else its latest refusal', () => {
    const rows = groupSlotRefusals([
      row('c1', { time: 1, refusalCode: 'POST_LOSS_COOLDOWN' }),
      row('c1', { time: 2, decision: 'MINTED', refusalCode: null }),
      row('c1', { time: 3, decision: 'SLOT_OCCUPIED', refusalCode: 'SLOT_OCCUPIED' }),
      row('c2', { time: 1, refusalCode: 'POST_LOSS_COOLDOWN' }),
      row('c2', { time: 5, refusalCode: 'UNREALISTIC_TARGET' }),
      row('c3'),
      row('c4', { instrument: 'NIFTY', exchange: 'NSE' }),
      row('c5', { triggerId: 'A2' }),
    ]);
    const mcx = rows.find((r) => r.triggerId === 'A5' && r.segment === 'MCX')!;
    expect(mcx).toMatchObject({ candidates: 3, minted: 1, symbols: 1 });
    expect(mcx.outcomes).toEqual([{ outcome: 'MINTED', n: 1 }, { outcome: 'REWARD_RISK_TOO_LOW', n: 1 }, { outcome: 'UNREALISTIC_TARGET', n: 1 }]);
    expect(rows.find((r) => r.triggerId === 'A5' && r.segment === 'INDEX')).toMatchObject({ candidates: 1, minted: 0 });
    expect(rows.map((r) => `${r.triggerId}:${r.segment}`)).toEqual(['A2:MCX', 'A5:INDEX', 'A5:MCX']);
  });
  it('a row without a refusal code falls back to its slot decision', () => {
    expect(slotRefusalOutcome({ decision: 'NOT_SELECTED', refusalCode: null })).toBe('NOT_SELECTED');
    expect(slotRefusalOutcome({ decision: null, refusalCode: null })).toBe('UNKNOWN');
  });
});
