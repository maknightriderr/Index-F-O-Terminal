// Legacy entry filters (owner, 9 Dec 2026): no single-stock options, no entry costing 0.15R or more.
// The filter must refuse only what it says, run last in the slot's final check, and leave the refused
// candidate recorded (code + cost) so the forward grading can check it.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { TradeSetup } from '@fno/shared';
import { LEGACY_MAX_COST_R, legacyEntryFilterRefusal, legacySetupCostR } from '../legacy-entry-filters.js';
import { settleSlot, type DeferredSetup, type SlotArbitrationRecord, type SlotCandidate } from '../slot-arbitration.js';
import { slotDecisionRow } from '../slot-decisions.js';
import { classifyRefusal } from '../research-contract.js';
import { noTradeStage } from '../no-trade-diagnostics.js';
import { LEGACY_ENTRY_FILTERS, entryFiltersLogicSuffix, liveLogicStamp } from '../../config/trading-flags.js';

const leg = (entry: number, stopLoss: number, estimatedCostPct?: number, structureType?: 'NAKED_LONG' | 'SPREAD') => ({ entry, stopLoss, estimatedCostPct, structureType });

describe('legacySetupCostR: the paper-trade view\'s cost formula', () => {
  it('cost % of the entry premium over the premium risk, rounded to 4 places', () => {
    expect(legacySetupCostR(leg(100, 70, 3))).toBe(0.1); // 3 / 30
    expect(legacySetupCostR(leg(100, 80, 3))).toBe(0.15); // 3 / 20
    expect(legacySetupCostR(leg(37, 26, 4.2))).toBe(0.1413);
  });
  it('no recorded cost: the same default the paper-trade view assumes (3%)', () => {
    expect(legacySetupCostR(leg(100, 70))).toBe(0.1);
  });
  it('not measurable: a spread, or levels with no positive risk', () => {
    expect(legacySetupCostR(leg(100, 70, 3, 'SPREAD'))).toBeNull();
    expect(legacySetupCostR(leg(100, 100, 3))).toBeNull();
    expect(legacySetupCostR(leg(100, 120, 3))).toBeNull();
    expect(legacySetupCostR({ entry: undefined, stopLoss: 70, estimatedCostPct: 3 })).toBeNull();
  });
});

describe('legacyEntryFilterRefusal', () => {
  const on = (exchange: string, underlying: string, setup = leg(100, 70, 3)) => legacyEntryFilterRefusal({ enabled: true, exchange, underlying, setup });

  it('refuses a single-stock option on NSE or BSE, never an index or MCX', () => {
    expect(on('NSE', 'RELIANCE')?.code).toBe('STOCK_OPTIONS_PAUSED');
    expect(on('NSE', 'policybzr')?.code).toBe('STOCK_OPTIONS_PAUSED');
    expect(on('BSE', 'SOMESTOCK')?.code).toBe('STOCK_OPTIONS_PAUSED');
    for (const [ex, u] of [['NSE', 'NIFTY'], ['NSE', 'banknifty'], ['NSE', 'FINNIFTY'], ['NSE', 'MIDCPNIFTY'], ['BSE', 'SENSEX'], ['BSE', 'BANKEX'], ['MCX', 'GOLD'], ['MCX', 'CRUDEOIL']]) {
      expect(on(ex, u), `${ex}:${u}`).toBeNull();
    }
  });
  it('refuses an entry costing 0.15R or more (the limit itself included), on any segment', () => {
    expect(LEGACY_MAX_COST_R).toBe(0.15);
    expect(on('NSE', 'NIFTY', leg(100, 80, 3))?.code).toBe('COST_R_TOO_HIGH'); // exactly 0.15R
    expect(on('MCX', 'SILVER', leg(100, 75, 5))?.code).toBe('COST_R_TOO_HIGH'); // 0.2R
    expect(on('NSE', 'NIFTY', leg(100, 79.9, 3))).toBeNull(); // 0.1493R
    expect(on('MCX', 'GOLD', leg(100, 70, 3))).toBeNull(); // 0.1R
    expect(on('NSE', 'NIFTY', leg(100, 70, 3, 'SPREAD'))).toBeNull(); // not measurable: not refused on cost
  });
  it('the reason names the cost and the limit', () => {
    expect(on('NSE', 'NIFTY', leg(100, 75, 5))!.reason).toContain('0.2R is at or above the 0.15R limit');
  });
  it('off (LEGACY_ENTRY_FILTERS=off): refuses nothing', () => {
    expect(legacyEntryFilterRefusal({ enabled: false, exchange: 'NSE', underlying: 'RELIANCE', setup: leg(100, 99, 9) })).toBeNull();
  });
  it('is on by default, and trades minted under it carry their own logic-version mark', () => {
    expect(LEGACY_ENTRY_FILTERS).toBe(true);
    expect(entryFiltersLogicSuffix(true)).toBe('+entry-filters.1');
    expect(entryFiltersLogicSuffix(false)).toBe('');
    expect(liveLogicStamp().logicVersion).toContain('+owner-disable.2+entry-filters.1');
  });
  it('its codes are classified: stock options a policy block, cost a refusal of the setup', () => {
    expect(classifyRefusal('STOCK_OPTIONS_PAUSED')).toBe('BLOCKED_BY_RISK_CONTROL');
    expect(classifyRefusal('COST_R_TOO_HIGH')).toBe('REFUSED');
    expect(noTradeStage('STOCK_OPTIONS_PAUSED', null)).toBe('SAFETY_GATE');
    expect(noTradeStage('COST_R_TOO_HIGH', null)).toBe('OPTION_COST_LIQUIDITY');
  });
});

describe('in the slot: refused, recorded with its code and cost, and the next-best is tried', () => {
  const slot = (source: string, netRR: number): SlotCandidate => ({
    source, candidateId: `id-${source}`, direction: 'BULLISH', parentId: `P-${source}`, anchorKeys: [`P-${source}`], timingClass: 'ACCEPTABLE', movePotential: 'NORMAL',
    moveConsumedPct: 0.2, objectiveDistanceAtr: 2, netRR, entryQuality: 0.6, evidence: 2, decisionTime: 1_000,
    geometry: { entry: 100, stop: 95, objective: 110 },
  } as unknown as SlotCandidate);
  const built = (sl: SlotCandidate, setup: Partial<TradeSetup>, log: string[]): DeferredSetup => ({
    kind: 'DEFERRED',
    setup: { available: true, reason: sl.source, ...setup } as TradeSetup,
    slot: sl,
    commit: async () => { log.push(`MINT ${sl.source}`); return { setup: { available: true, reason: `minted ${sl.source}` } as TradeSetup, minted: true }; },
    decline: async (reason) => { log.push(`DECLINE ${sl.source}: ${reason}`); },
  });

  it('the best-ranked candidate costs 0.2R: refused COST_R_TOO_HIGH, the next one (0.1R) is minted', async () => {
    const log: string[] = [];
    let records: SlotArbitrationRecord[] = [];
    const out = await settleSlot({
      underlying: 'NIFTY',
      exchange: 'NSE',
      entries: [built(slot('A2', 3), leg(100, 75, 5), log), built(slot('OB1', 1.6), leg(100, 70, 3), log)],
      record: (r) => (records = r),
      preMint: (e) => legacyEntryFilterRefusal({ enabled: true, exchange: 'NSE', underlying: 'NIFTY', setup: e.setup }),
    });
    expect(out?.reason).toBe('minted OB1');
    expect(log[0]).toMatch(/^DECLINE A2: COST_R_TOO_HIGH: Estimated round-trip cost 0.2R/);
    expect(log[1]).toBe('MINT OB1');
    const a2 = records.find((r) => r.slot.source === 'A2')!;
    expect(a2).toMatchObject({ role: 'INELIGIBLE', refusalCode: 'COST_R_TOO_HIGH', finalCheck: true, costR: 0.2 });
    expect(records.find((r) => r.slot.source === 'OB1')).toMatchObject({ role: 'SELECTED', costR: 0.1 });
    // The slot decision row keeps the code, the cost and the candidate's own levels: what EVIDENCE_RANK grades.
    const row = slotDecisionRow({ at: 2_000, symbol: 'NIFTY', exchange: 'NSE', mode: 'INTRADAY', decisionBarTime: 1_000, records, minted: true, noTrade: null, versions: { option: null, arbitration: null, optionSelection: null } });
    expect(row.diagnostics.byCode).toEqual({ COST_R_TOO_HIGH: 1 });
    expect(row.diagnostics.rejections.thetaCost).toBe(1);
    expect(row.diagnostics.candidates.find((c) => c.source === 'A2')).toMatchObject({ code: 'COST_R_TOO_HIGH', costR: 0.2, entry: 100, stop: 95, objective: 110, finalCheck: true });
  });
  it('a stock: every candidate refused STOCK_OPTIONS_PAUSED — NO TRADE, each one recorded', async () => {
    const log: string[] = [];
    let records: SlotArbitrationRecord[] = [];
    const out = await settleSlot({
      underlying: 'RELIANCE',
      exchange: 'NSE',
      entries: [built(slot('A2', 3), leg(100, 70, 3), log), built(slot('INDICATOR', 1.6), leg(100, 70, 3), log)],
      record: (r) => (records = r),
      preMint: (e) => legacyEntryFilterRefusal({ enabled: true, exchange: 'NSE', underlying: 'RELIANCE', setup: e.setup }),
    });
    expect(out).toBeNull();
    expect(log.some((l) => l.startsWith('MINT'))).toBe(false);
    expect(records.map((r) => [r.slot.source, r.role, r.refusalCode])).toEqual([['A2', 'INELIGIBLE', 'STOCK_OPTIONS_PAUSED'], ['INDICATOR', 'INELIGIBLE', 'STOCK_OPTIONS_PAUSED']]);
  });
});

describe('wiring: the legacy slot runs the filters last in its final check', () => {
  it('market-bias passes legacyEntryFilterRefusal after preMintCheck, behind LEGACY_ENTRY_FILTERS', () => {
    const src = readFileSync(fileURLToPath(new URL('../market-bias.ts', import.meta.url)), 'utf8');
    const chain = src.slice(src.indexOf('preMint: async (entry) =>'), src.indexOf('onSelected: async (slot) =>'));
    expect(chain).toContain('legacyEntryFilterRefusal({ enabled: LEGACY_ENTRY_FILTERS, exchange, underlying, setup: entry.setup })');
    expect(chain.indexOf('preMintCheck(')).toBeLessThan(chain.indexOf('legacyEntryFilterRefusal('));
    expect(chain.indexOf('legacyLessonRefusal(')).toBeLessThan(chain.indexOf('preMintCheck('));
  });
});
