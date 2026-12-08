import { describe, expect, it } from 'vitest';
import { DISABLED_STRATEGIES } from '@fno/shared';
import { FRESH_ALL_STRATEGIES, freshEvaluatedStrategies } from '../strategies.js';

describe('owner-disabled fresh strategies (7 Dec 2026)', () => {
  it('are not evaluated by default, and every other strategy still is', () => {
    const evaluated = freshEvaluatedStrategies();
    for (const id of ['NEW_RS_STOCK_V1', 'NEW_INDEX_BREADTH_V1', 'NEW_MOMENTUM_BREAKOUT_V1', 'NEW_MCX_FLOW_V1']) {
      expect(DISABLED_STRATEGIES[id]?.engine).toBe('NEW');
      expect(evaluated).not.toContain(id);
    }
    expect(evaluated).toEqual(FRESH_ALL_STRATEGIES.filter((s) => !(s in DISABLED_STRATEGIES)));
    expect(evaluated).toContain('NEW_ORB_RETEST_V1');
  });
  it('come back when the switch is off', () => {
    expect(freshEvaluatedStrategies(() => false)).toEqual([...FRESH_ALL_STRATEGIES]);
  });
});
