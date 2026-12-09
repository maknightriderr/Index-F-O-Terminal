// ============================================================
// LEGACY ENTRY FILTERS (owner, 9 Dec 2026: "jo bhi sahi karna hai karo")
// ============================================================
// Two filters in the legacy paper slot's final check, before a mint: trigger
// families, OB1, the indicator engine and the momentum break all pass through it.
// They come from the strategy validation of 9 Dec 2026 (closed legacy paper
// trades since 12 Nov):
//
//   STOCK_OPTIONS_PAUSED  a single-stock option (NSE / BSE, not an index).
//                         All strategies: 105 stock option trades, -25.9R.
//                         The still-enabled ones: stock options 40 trades -5.6R,
//                         index + MCX 42 trades +20.5R.
//   COST_R_TOO_HIGH       estimated round-trip cost >= 0.15R (the paper-trade
//                         view's own formula): 35 trades, 2 winners, -22.3R.
//
// Both were found by looking back at past trades, so they are hypotheses, not
// proof. The check runs LAST, after every other final check, so a candidate
// refused here is one that would otherwise have been minted. It is recorded
// INELIGIBLE with its code in the slot decision and graded on its own levels
// like every arbitrated candidate (forward-validation EVIDENCE_RANK), so the
// filters can be checked on the trades they skipped.
// Off without a code change: LEGACY_ENTRY_FILTERS=off. Paper only.
// ============================================================

import { ESTIMATED_ROUND_TRIP_COST_PCT, type TradeSetup } from '@fno/shared';
import { segmentOf } from './diagnostics-metrics.js';

/** A legacy entry whose estimated round-trip cost is this many R or more is skipped. */
export const LEGACY_MAX_COST_R = 0.15;

export type LegacyEntryFilterCode = 'STOCK_OPTIONS_PAUSED' | 'COST_R_TOO_HIGH';

const r4 = (x: number) => Math.round(x * 10_000) / 10_000;

/**
 * The estimated round-trip cost in R of a built naked-long setup, by the formula the paper-trade view reports
 * (buildPaperTradeView): cost % of the entry premium (the default assumption when the setup has none) times the
 * entry, over the premium risk. Null for a spread or when the levels give no positive risk.
 */
export function legacySetupCostR(setup: Pick<TradeSetup, 'entry' | 'stopLoss' | 'estimatedCostPct' | 'structureType'>): number | null {
  if (setup.structureType === 'SPREAD') return null;
  const { entry, stopLoss } = setup;
  if (entry == null || stopLoss == null || !Number.isFinite(entry) || !Number.isFinite(stopLoss) || !(entry - stopLoss > 0)) return null;
  const pct = setup.estimatedCostPct ?? ESTIMATED_ROUND_TRIP_COST_PCT;
  return Number.isFinite(pct) ? r4(((pct / 100) * entry) / (entry - stopLoss)) : null;
}

/** The filter this legacy entry fails, or null. Pure. */
export function legacyEntryFilterRefusal(
  args: { enabled: boolean; exchange: string; underlying: string; setup: Pick<TradeSetup, 'entry' | 'stopLoss' | 'estimatedCostPct' | 'structureType'> },
  maxCostR: number = LEGACY_MAX_COST_R
): { code: LegacyEntryFilterCode; reason: string } | null {
  if (!args.enabled) return null;
  if (segmentOf(args.exchange, args.underlying) === 'STOCK') {
    return {
      code: 'STOCK_OPTIONS_PAUSED',
      reason: `${args.underlying} is a single-stock option. Legacy strategies trade index and MCX options only since 9 Dec (stock options: 105 paper trades, -25.9R). Recorded and graded, not traded.`,
    };
  }
  const costR = legacySetupCostR(args.setup);
  if (costR != null && costR >= maxCostR) {
    return {
      code: 'COST_R_TOO_HIGH',
      reason: `Estimated round-trip cost ${costR}R is at or above the ${maxCostR}R limit (since 9 Dec: such trades were 35, 2 winners, -22.3R). Recorded and graded, not traded.`,
    };
  }
  return null;
}
