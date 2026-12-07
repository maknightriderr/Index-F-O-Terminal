// ============================================================
// ORDER BLOCK (OB1) / ORDER FLOW / OF1 — switches (2026-10-09)
// ============================================================
// Kept apart from trading-flags.ts: the existing strategies' own logic and
// the decision config hash are untouched. While OB1 / OF1 may paper-trade the
// live logic stamp carries orderFlowLogicSuffix() (the candidate pool changed).
//
//   ORDER_BLOCK_MODE  PAPER (default, user decision 2026-10-09) — OB-2.0 is
//                     also a paper candidate source (OB1) in the slot
//                     arbitration, through the same chain as every trigger
//                     family. SHADOW — recorded only, never traded (rollback
//                     without a deploy). OFF — nothing recorded. In every mode
//                     the INDICATOR ENGINE's own structure vote keeps the frozen
//                     legacy detector (the indicator is unchanged); LIVE (OB-2.0
//                     inside the indicator vote) is not a setting.
//   OF1_ENABLED       true (default) — OF1 candidates are evaluated and recorded.
//   OF1_TRADING       true (default, user decision 2026-10-09) — OF1 is a paper
//                     candidate source in the slot arbitration; false = shadow
//                     only (rollback without a deploy). Paper only: nothing
//                     here, or anywhere in the terminal, places a broker order.
//   ORDER_FLOW_SYMBOLS  NIFTY,BANKNIFTY,FINNIFTY,MIDCPNIFTY,CRUDEOIL,CRUDEOILM,GOLD,SILVER,NATURALGAS,NATGASMINI
//                     (default; MCX added 2026-10-09 at the user's request). Each
//                     symbol's flow is read from its nearest-expiry future on
//                     Dhan (NSE_FNO / MCX_COMM). Symbols outside the supported
//                     list are refused.
//   DHAN_CLIENT_ID / DHAN_ACCESS_TOKEN  the Dhan market-feed credentials (data
//                     only — no order API is ever called). DHAN_PIN +
//                     DHAN_TOTP_SECRET log in automatically instead (a token
//                     lasts 24 hours; services/dhan-session.ts). Absent → the
//                     feed is NOT_CONFIGURED and every order-flow measure
//                     UNAVAILABLE.
// ============================================================

import { isStrategyDisabled } from '@fno/shared';

// Local copy of trading-flags' parseFlag: trading-flags imports this file (the logic-stamp suffix).
function parseFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw == null) return fallback;
  const v = raw.trim().toLowerCase();
  if (['true', '1', 'on', 'yes'].includes(v)) return true;
  if (['false', '0', 'off', 'no'].includes(v)) return false;
  return fallback;
}

export type OrderBlockMode = 'PAPER' | 'SHADOW' | 'OFF';
// Off 30 Oct - 12 Nov (owner: all old strategies paused for the fresh start); back on 12 Nov (owner: enable every
// disabled strategy). Paper only. Off again without a deploy: ORDER_BLOCK_MODE=SHADOW.
export const ORDER_BLOCK_MODE_DEFAULT: OrderBlockMode = 'PAPER';

export function parseOrderBlockMode(raw: string | undefined): { value: OrderBlockMode; rejected: string | null } {
  const v = (raw ?? '').trim().toUpperCase();
  if (v === '') return { value: ORDER_BLOCK_MODE_DEFAULT, rejected: null };
  if (v === 'PAPER' || v === 'SHADOW' || v === 'OFF') return { value: v, rejected: null };
  return { value: ORDER_BLOCK_MODE_DEFAULT, rejected: raw ?? null };
}
const parsedObMode = parseOrderBlockMode(process.env.ORDER_BLOCK_MODE);
export const ORDER_BLOCK_MODE: OrderBlockMode = parsedObMode.value;
/** A rejected ORDER_BLOCK_MODE value (e.g. LIVE) — logged at boot. */
export const ORDER_BLOCK_MODE_REJECTED = parsedObMode.rejected;

// 7 Dec 2026 (owner): OF1 is disabled with the other negative strategies (DISABLED_STRATEGIES, @fno/shared) — not
// evaluated, not recorded, not traded. Back on: remove it from that list (or OF1_ENABLED=on without a deploy).
export const OF1_ENABLED_DEFAULT: boolean = !isStrategyDisabled('OF1');
export const OF1_ENABLED: boolean = parseFlag(process.env.OF1_ENABLED, OF1_ENABLED_DEFAULT);
// Off 30 Oct - 12 Nov, back on 12 Nov (owner). Paper only. Off again without a deploy: OF1_TRADING=off.
export const OF1_TRADING_DEFAULT = true;
/** OF1 paper trades (needs OF1_ENABLED). */
export const OF1_TRADING: boolean = OF1_ENABLED && parseFlag(process.env.OF1_TRADING, OF1_TRADING_DEFAULT);
/** Kept for the boot log (an OF1_TRADING=true with OF1_ENABLED=false cannot trade). */
export const OF1_TRADING_REQUESTED: boolean = process.env.OF1_TRADING != null && parseFlag(process.env.OF1_TRADING, OF1_TRADING_DEFAULT) && !OF1_ENABLED;
/** OB1 paper trades. */
export const OB1_TRADING: boolean = ORDER_BLOCK_MODE === 'PAPER';

/** Paper-trading candidate sources added 2026-10-09 and the version each trades under. */
// OF1-1.2: paper/shadow require verified price-reference alignment;
// OF1-1.1 traded-through-only ACCEPTANCE remains in force.
export const ORDER_FLOW_SOURCE_VERSIONS: Readonly<Record<string, string>> = Object.freeze({ OB1: 'OB-2.0', OF1: 'OF1-1.2' });

/**
 * Live logic-stamp suffix while OB1 / OF1 may take the paper slot: the
 * candidate pool every other source competes in changed, so trades minted
 * with them on are never pooled with trades minted before.
 */
export function orderFlowLogicSuffix(ob1: boolean = OB1_TRADING, of1: boolean = OF1_TRADING): string {
  return `${ob1 ? '+ob1-paper.1' : ''}${of1 ? '+of1-paper.2' : ''}`;
}

// 5 Nov: FINNIFTY, MIDCPNIFTY and the MCX minis added so the fresh-start order-flow shadow tag covers more references.
export const ORDER_FLOW_DEFAULT_SYMBOLS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'CRUDEOIL', 'CRUDEOILM', 'GOLD', 'SILVER', 'NATURALGAS', 'NATGASMINI'] as const;
/** Symbols with a Dhan futures mapping, and their exchange (NSE index futures, MCX commodity futures). */
export const ORDER_FLOW_SUPPORTED: Readonly<Record<string, 'NSE' | 'MCX'>> = Object.freeze({
  NIFTY: 'NSE', BANKNIFTY: 'NSE', FINNIFTY: 'NSE', MIDCPNIFTY: 'NSE',
  CRUDEOIL: 'MCX', CRUDEOILM: 'MCX', GOLD: 'MCX', GOLDM: 'MCX', SILVER: 'MCX', SILVERM: 'MCX', NATURALGAS: 'MCX', NATGASMINI: 'MCX',
});
export const ORDER_FLOW_VERIFIED_SYMBOLS: ReadonlySet<string> = new Set(Object.keys(ORDER_FLOW_SUPPORTED));

// ---------------- Dhan order-flow engine v2 (7 Nov 2026) ----------------
/** Rollback without a deploy: DHAN_FLOW_V2=false keeps the feed on ORDER_FLOW_SYMBOLS only. */
export const DHAN_FLOW_V2: boolean = parseFlag(process.env.DHAN_FLOW_V2, true);
/** v2 universe beyond ORDER_FLOW_SYMBOLS (resolved daily from Dhan's master; BSE_FNO = segment 8 per the v2 annexure). */
export const DHAN_FLOW_V2_SYMBOLS: Readonly<Record<string, 'NSE' | 'BSE' | 'MCX'>> = Object.freeze({
  SENSEX: 'BSE', BANKEX: 'BSE', GOLDM: 'MCX', SILVERM: 'MCX', COPPER: 'MCX', ZINC: 'MCX', ALUMINIUM: 'MCX', LEAD: 'MCX',
});
/** Every NSE stock future's nearest contract (v2). DHAN_FLOW_STOCKS=false leaves stocks out. */
export const DHAN_FLOW_STOCKS: boolean = DHAN_FLOW_V2 && parseFlag(process.env.DHAN_FLOW_STOCKS, true);

/** Dhan engine v2 phase 3: evaluate setups A-D / expiry gamma on closed bars and record SHADOW signals (no positions). */
export const DHAN_ENGINE_SHADOW: boolean = parseFlag(process.env.DHAN_ENGINE_SHADOW, true);

/** Dhan engine v2 phase 4: a DHAN_* setup SIGNAL is paper-traded in options through the fresh-start adapter (D3). */
export const DHAN_ENGINE_PAPER: boolean = DHAN_ENGINE_SHADOW && parseFlag(process.env.DHAN_ENGINE_PAPER, true);

export function parseOrderFlowSymbols(raw: string | undefined): { symbols: string[]; rejected: string[] } {
  const asked = (raw == null || raw.trim() === '' ? [...ORDER_FLOW_DEFAULT_SYMBOLS] : raw.split(',')).map((s) => s.trim().toUpperCase()).filter(Boolean);
  return { symbols: asked.filter((s) => ORDER_FLOW_VERIFIED_SYMBOLS.has(s)), rejected: asked.filter((s) => !ORDER_FLOW_VERIFIED_SYMBOLS.has(s)) };
}
const parsedSymbols = parseOrderFlowSymbols(process.env.ORDER_FLOW_SYMBOLS);
export const ORDER_FLOW_SYMBOLS: readonly string[] = Object.freeze(parsedSymbols.symbols);
export const ORDER_FLOW_SYMBOLS_REJECTED: readonly string[] = Object.freeze(parsedSymbols.rejected);

/** Volume-by-price bucket (index points) per symbol. */
// Sized to roughly 1/20th of a typical 15m range (CRUDEOIL ≈ 40, GOLD ≈ 230, SILVER ≈ 570 points).
export const ORDER_FLOW_PRICE_STEP: Readonly<Record<string, number>> = Object.freeze({
  NIFTY: 5, BANKNIFTY: 10, FINNIFTY: 5, MIDCPNIFTY: 5,
  CRUDEOIL: 2, CRUDEOILM: 2, GOLD: 10, GOLDM: 10, SILVER: 25, SILVERM: 25, NATURALGAS: 0.2, NATGASMINI: 0.2,
});

