// ============================================================
// OWNER-DISABLED STRATEGIES (2026-12-07)
// ============================================================
// The owner turned off every strategy whose recorded paper record was
// negative on 7 Dec 2026, to cut the work the server does and to come back
// to them later. A disabled strategy is not evaluated at all: no candidate,
// no refusal row, no paper trade. Its past trades and records are kept and
// still shown (the scorecard marks the row "Disabled").
//
// To turn one back on: delete its line here and deploy. Paper only either
// way; nothing in this terminal places a broker order.
// ============================================================

export interface DisabledStrategy {
  /** Legacy = the paper-trade family (trigger id / source); NEW = a fresh-start engine strategy id. */
  engine: 'LEGACY' | 'NEW';
  /** The paper record the decision was taken on (net R after costs, from the scorecard on that day). */
  evidence: string;
  /** The day the owner turned it off, when not STRATEGY_DISABLED_ON (the first batch). */
  disabledOn?: string;
}

export const STRATEGY_DISABLED_ON = '2026-12-07';

export const DISABLED_STRATEGIES: Readonly<Record<string, DisabledStrategy>> = Object.freeze({
  // Legacy trigger families (event-engine router).
  A3: { engine: 'LEGACY', evidence: '41 trades, 32% win, -4.25R' },
  A4: { engine: 'LEGACY', evidence: '28 trades, 14% win, -12.38R' },
  A6: { engine: 'LEGACY', evidence: '9 trades, 0% win, -6.73R' },
  B1: { engine: 'LEGACY', evidence: '2 trades, 0% win, -1.08R' },
  B3: { engine: 'LEGACY', evidence: '1 trade, 0% win, -0.15R' },
  C1: { engine: 'LEGACY', evidence: '2 trades, 50% win, -0.05R' },
  C2: { engine: 'LEGACY', evidence: '5 trades, 0% win, -4.73R' },
  E1: { engine: 'LEGACY', evidence: '10 trades, 40% win, -1.44R' },
  F1: { engine: 'LEGACY', evidence: '1 trade, 0% win, -1.14R' },
  F3: { engine: 'LEGACY', evidence: '2 trades, 0% win, -1.78R' },
  // Structure engine S1 (its lifecycle still runs: OB1 / OF1 and the trigger families build on it; it no longer trades).
  S1: { engine: 'LEGACY', evidence: '2 trades, 50% win, -0.52R' },
  // Order Flow OF1 (OF1-PAPER-1.3).
  OF1: { engine: 'LEGACY', evidence: '18 trades, 11% win, -7.24R' },
  // Fresh-start engine.
  NEW_RS_STOCK_V1: { engine: 'NEW', evidence: '1 trade, 0% win, -0.62R' },
  NEW_INDEX_BREADTH_V1: { engine: 'NEW', evidence: '1 trade, 0% win, -1.01R' },
  NEW_MOMENTUM_BREAKOUT_V1: { engine: 'NEW', evidence: '2 trades, 0% win, -1.27R' },
  DHAN_E_ORDER_FLOW_5M: { engine: 'NEW', evidence: '4 trades, 0% win, -1.78R' },
  // 9 Dec 2026 (owner): every remaining strategy that decides on Dhan order flow. The feed's buy/sell sides are
  // estimated and only ~29% of traded volume was reconciled (dhanFeedQuality, 8 Dec), so its delta is a thin sample.
  // The Dhan feed itself stays on (quotes, Greeks, candles and futures prices come from it).
  NEW_MCX_FLOW_V1: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); 0 closed trades' },
  DHAN_E_ORDER_FLOW: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); paper 1 trade +0.53R, recorded-signal validation 97 trades -0.04R net' },
  DHAN_E1_VALUE_REENTRY: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); recorded-signal validation 7 trades +0.22R net' },
  // 9 Dec 2026 (owner, after the strategy review: "jo bhi sahi karna hai karo").
  // B2: negative on paper and on its forward record in both segments (INDEX gross +0.58R/trade, but costs took it below zero).
  B2: { engine: 'LEGACY', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: paper 3 trades, 33% win, -1.2R; forward record INDEX 23 trades avg -0.13R net, MCX 24 trades avg -1.42R net' },
  // Dhan setups A-D decide on the same estimated order flow as E / E1 above, and never produced a paper trade.
  DHAN_A_SWEEP_ABSORPTION: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); 0 paper trades' },
  DHAN_B_IMBALANCE_BREAKOUT: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); 0 paper trades' },
  DHAN_C_FAILED_AUCTION_CVD: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); 0 paper trades' },
  DHAN_D_VWAP_PROFILE_REJECTION: { engine: 'NEW', disabledOn: '2026-12-09', evidence: 'Disabled 9 Dec: decides on order flow (~29% of volume reconciled); 0 paper trades' },
});

export function isStrategyDisabled(id: string | null | undefined): boolean {
  return !!id && Object.prototype.hasOwnProperty.call(DISABLED_STRATEGIES, id);
}
