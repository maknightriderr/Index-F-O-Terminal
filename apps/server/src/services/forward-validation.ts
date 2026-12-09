// ============================================================
// FORWARD VALIDATION — predicted vs actual paper outcomes (measurement only)
// ============================================================
// After a session has ended, three things the engine PREDICTED are graded
// against what the market then did — from stored data only (decision
// snapshots, option plans, closed paper signals, slot decisions), never the
// broker, never a decision input:
//
//   OPTION_PAYOFF     OPTION-2.0  the theta-adjusted target premium (and its
//                                 delta + gamma − theta projection) vs the
//                                 premium path actually seen until the exit
//   STRIKE_SELECTION  OPTSEL-2.0  every strike the plan ranked, marked to the
//                                 later chains at the trade's exit: was the
//                                 selected strike the best, and did the
//                                 ranking order the realised returns
//   EVIDENCE_RANK     ARB-2.0     every arbitrated candidate's own stop /
//                                 objective on the later closed 15m bars, by
//                                 its confirmation count and rank
//
// Grading reads bars and chains AFTER the decision — that is the point of a
// forward test — but only once the session is over, and nothing graded here
// feeds back into any decision, threshold or weight. Paper / simulated only.
// It runs on the opportunity census's post-session tick (no new service) and
// also removes I/O tapes older than DECISION_TAPE_RETENTION_DAYS.
// ============================================================

import { gunzipSync } from 'node:zlib';
import type { OptionCandidate, OptionChain } from '@fno/shared';
import { sql } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { insertOnce } from '../lib/insert-once.js';
import { schemaFileReady } from './ensure-capture-schema.js';
import { DECISION_TAPE_RETENTION_DAYS } from './decision-record-store.js';
import { ARBITRATION_VERSION, OPTION_SELECTION_VERSION, OPTION_VERSION } from '../config/trading-flags.js';
import { ESTIMATED_ROUND_TRIP_COST_PCT, getSessionWindow, type Exchange } from '@fno/shared';
import { SHADOW_RULES_VERSION, simulateExits } from './shadow-rules.js';
import { sanitizeSessionCloseBars } from './bar-anomaly.js';
import { PAYOFF_GRADER_VERSION, gradeOptionPayoffV2, monitorExtremes, type PriceObservation } from './payoff-grader-v2.js';

export const FORWARD_VALIDATION_MIGRATION = '037_replay_tapes_forward_validation.sql';
const BAR_MS = 15 * 60 * 1000;
/** Subjects older than this are not graded (their snapshots may have aged out). */
const LOOKBACK_DAYS = 10;
const BATCH = 40;

// ---------------- pure helpers ----------------

/** A contract's mark in a chain: mid of a two-sided quote, else LTP; null when absent or on another expiry. */
export function markOf(chain: Pick<OptionChain, 'expiry' | 'strikes'> | null, side: 'CE' | 'PE', strike: number, expiry: string | null): number | null {
  if (!chain || (expiry != null && chain.expiry !== expiry)) return null;
  const row = chain.strikes?.find((s) => s.strike === strike);
  const leg = row ? (side === 'CE' ? row.call : row.put) : null;
  if (!leg) return null;
  const bid = Number(leg.bid);
  const ask = Number(leg.ask);
  if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask >= bid) return (bid + ask) / 2;
  const ltp = Number(leg.ltp);
  return Number.isFinite(ltp) && ltp > 0 ? ltp : null;
}

export interface TimedChain {
  at: number;
  chain: Pick<OptionChain, 'expiry' | 'strikes'> | null;
}

/** The marks of one contract over the chains in (from, to], in time order. */
export function premiumPath(chains: readonly TimedChain[], side: 'CE' | 'PE', strike: number, expiry: string | null, from: number, to: number): Array<{ at: number; premium: number }> {
  return chains
    .filter((c) => c.at > from && c.at <= to)
    .sort((a, b) => a.at - b.at)
    .map((c) => ({ at: c.at, premium: markOf(c.chain, side, strike, expiry) }))
    .filter((p): p is { at: number; premium: number } => p.premium != null);
}

const round = (v: number | null, dp = 4) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);

export interface PayoffGradeInput {
  entry: number;
  target: number | null;
  stop: number | null;
  projectedPayoff: { netGain: number; deltaGain: number; gammaGain: number; thetaDecay: number; holdHours: number } | null;
  outcome: string | null;
  exitPrice: number | null;
  path: ReadonlyArray<{ at: number; premium: number }>;
}

/** OPTION_PAYOFF: what the build projected vs what the contract did until the exit. */
export function gradeOptionPayoff(g: PayoffGradeInput): { predicted: Record<string, unknown>; actual: Record<string, unknown> } {
  const projectedGain = g.target != null ? g.target - g.entry : null;
  const maxPremium = g.path.length ? Math.max(...g.path.map((p) => p.premium)) : null;
  const minPremium = g.path.length ? Math.min(...g.path.map((p) => p.premium)) : null;
  const maxGain = maxPremium != null ? maxPremium - g.entry : null;
  return {
    predicted: {
      entry: g.entry,
      target: g.target,
      stop: g.stop,
      projectedGainPct: round(projectedGain != null && g.entry > 0 ? projectedGain / g.entry : null),
      projectedPayoff: g.projectedPayoff,
    },
    actual: {
      outcome: g.outcome,
      exitPrice: g.exitPrice,
      realisedPct: round(g.exitPrice != null && g.entry > 0 ? (g.exitPrice - g.entry) / g.entry : null),
      // Marks of the recorded chains between entry and exit (one per snapshotted bar): the best and worst seen.
      marks: g.path.length,
      maxPremium,
      minPremium,
      maxGainPct: round(maxGain != null && g.entry > 0 ? maxGain / g.entry : null),
      targetReached: maxPremium != null && g.target != null ? maxPremium >= g.target : null,
      // Share of the projected gain the contract actually offered at its best (1 = the projection was reached).
      projectionCaptured: round(maxGain != null && projectedGain != null && projectedGain > 0 ? maxGain / projectedGain : null),
    },
  };
}

/** Spearman rank correlation (no ties expected; ties take the average rank). Null below 3 pairs. */
export function spearman(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 3 || ys.length !== n) return null;
  const ranks = (v: readonly number[]) => {
    const order = v.map((x, i) => ({ x, i })).sort((a, b) => a.x - b.x);
    const r = new Array<number>(n);
    for (let k = 0; k < n; ) {
      let j = k;
      while (j + 1 < n && order[j + 1].x === order[k].x) j++;
      for (let m = k; m <= j; m++) r[order[m].i] = (k + j) / 2 + 1;
      k = j + 1;
    }
    return r;
  };
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mean = (n + 1) / 2;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    num += (rx[i] - mean) * (ry[i] - mean);
    dx += (rx[i] - mean) ** 2;
    dy += (ry[i] - mean) ** 2;
  }
  return dx > 0 && dy > 0 ? round(num / Math.sqrt(dx * dy)) : null;
}

/** STRIKE_SELECTION: every strike the plan held a premium for, marked at the trade's exit. */
export function gradeStrikeSelection(
  candidates: readonly OptionCandidate[],
  markAtExit: (c: OptionCandidate) => number | null
): { predicted: Record<string, unknown>; actual: Record<string, unknown> } {
  const priced = candidates.filter((c) => c.premium != null && c.premium > 0);
  const byStrike = priced.map((c) => {
    const exit = markAtExit(c);
    const ret = exit != null ? (exit - c.premium!) / c.premium! : null;
    return {
      strike: c.strike,
      side: c.side,
      status: c.status,
      rank: c.rank,
      rejectedAt: c.rejectedAt,
      entry: c.premium,
      exit,
      returnPct: round(ret),
      returnR: round(exit != null && c.premiumRisk != null && c.premiumRisk > 0 ? (exit - c.premium!) / c.premiumRisk : null),
    };
  });
  const selected = byStrike.find((s) => s.status === 'SELECTED') ?? null;
  const graded = byStrike.filter((s) => s.returnR != null);
  const best = graded.length ? graded.reduce((a, b) => (b.returnR! > a.returnR! ? b : a)) : null;
  const ranked = graded.filter((s) => s.rank != null);
  return {
    predicted: {
      selectedStrike: selected?.strike ?? null,
      ranking: priced.map((c) => ({ strike: c.strike, status: c.status, rank: c.rank, netRR: c.netRR, comparableRR: c.comparableRR ?? null, rejectedAt: c.rejectedAt })),
    },
    actual: {
      byStrike,
      selectedReturnR: selected?.returnR ?? null,
      bestStrike: best?.strike ?? null,
      bestReturnR: best?.returnR ?? null,
      selectedWasBest: selected && best ? selected.strike === best.strike : null,
      // Rank 1 = best predicted, so a ranking that orders realised R well correlates NEGATIVELY with rank; reported as −ρ.
      rankVsRealised: (() => {
        const rho = spearman(ranked.map((s) => s.rank!), ranked.map((s) => s.returnR!));
        return rho == null ? null : round(-rho);
      })(),
      // How the strikes the plan rejected (with a premium) did, beside the ones it ranked.
      rejectedAvgReturnR: (() => {
        const rej = graded.filter((s) => s.status === 'REJECTED');
        return rej.length ? round(rej.reduce((a, s) => a + s.returnR!, 0) / rej.length) : null;
      })(),
    },
  };
}

export interface GradeBar {
  time: number;
  high: number;
  low: number;
  close: number;
}
export type LevelOutcome = 'TARGET' | 'STOP' | 'OPEN' | 'NO_GEOMETRY' | 'NO_BARS';

/**
 * One candidate's underlying outcome on the closed bars that OPEN at or after
 * its decision (the decision bar's close): the first of its stop / objective
 * touched; a bar touching both counts the stop. Unresolved at the last bar of
 * the session = OPEN, marked at its close. R = in units of its own risk.
 */
export function gradeLevels(c: { direction: string; entry: number | null; stop: number | null; objective: number | null; decisionTime: number }, bars: readonly GradeBar[]): { outcome: LevelOutcome; r: number | null; barsToResolve: number | null } {
  if (c.entry == null || c.stop == null || c.objective == null) return { outcome: 'NO_GEOMETRY', r: null, barsToResolve: null };
  const sg = c.direction === 'BULLISH' ? 1 : c.direction === 'BEARISH' ? -1 : 0;
  const risk = sg * (c.entry - c.stop);
  const reward = sg * (c.objective - c.entry);
  if (sg === 0 || !(risk > 0) || !(reward > 0)) return { outcome: 'NO_GEOMETRY', r: null, barsToResolve: null };
  const after = bars.filter((b) => b.time >= c.decisionTime).sort((a, b) => a.time - b.time);
  if (after.length === 0) return { outcome: 'NO_BARS', r: null, barsToResolve: null };
  for (let k = 0; k < after.length; k++) {
    const b = after[k];
    const stopHit = sg > 0 ? b.low <= c.stop : b.high >= c.stop;
    const targetHit = sg > 0 ? b.high >= c.objective : b.low <= c.objective;
    if (stopHit) return { outcome: 'STOP', r: -1, barsToResolve: k + 1 };
    if (targetHit) return { outcome: 'TARGET', r: round(reward / risk), barsToResolve: k + 1 };
  }
  return { outcome: 'OPEN', r: round((sg * (after[after.length - 1].close - c.entry)) / risk), barsToResolve: null };
}

export interface EvidenceCandidate {
  source: string;
  candidateId: string;
  direction: string;
  role: string;
  rank: number | null;
  preBuildRank: number;
  confirmations: number | null;
  decisionTime: number;
  entry: number | null;
  stop: number | null;
  objective: number | null;
  /** The slot's refusal code (INELIGIBLE) or NOT_SELECTED; null for the selected one (older rows: absent). */
  code?: string | null;
  /** 9 Dec 2026: a built candidate's estimated round-trip cost in R (older rows: absent). */
  costR?: number | null;
}

/** EVIDENCE_RANK: one slot decision's candidates, each graded on its own levels. */
export function gradeEvidenceRank(cands: readonly EvidenceCandidate[], bars: readonly GradeBar[]): { predicted: Record<string, unknown>; actual: Record<string, unknown> } {
  const graded = cands.map((c) => ({ c, g: gradeLevels(c, bars) }));
  const withR = graded.filter((x) => x.g.r != null);
  const byConf: Record<string, { n: number; avgR: number | null; targets: number; stops: number }> = {};
  for (const x of withR) {
    const k = String(x.c.confirmations ?? 'NOT_MEASURED');
    const b = (byConf[k] ??= { n: 0, avgR: 0, targets: 0, stops: 0 });
    b.avgR = (b.avgR! * b.n + x.g.r!) / (b.n + 1);
    b.n += 1;
    if (x.g.outcome === 'TARGET') b.targets += 1;
    if (x.g.outcome === 'STOP') b.stops += 1;
  }
  for (const b of Object.values(byConf)) b.avgR = round(b.avgR);
  const pre = withR.filter((x) => Number.isFinite(x.c.preBuildRank));
  const best = withR.length ? withR.reduce((a, b) => (b.g.r! > a.g.r! ? b : a)) : null;
  const top = withR.find((x) => x.c.role === 'SELECTED') ?? [...withR].sort((a, b) => a.c.preBuildRank - b.c.preBuildRank)[0] ?? null;
  return {
    predicted: {
      // code / costR (9 Dec): so a refusal (e.g. the legacy entry filters) can be graded against what it skipped.
      candidates: cands.map((c) => ({ source: c.source, candidateId: c.candidateId, role: c.role, rank: c.rank, preBuildRank: c.preBuildRank, confirmations: c.confirmations, code: c.code ?? null, costR: c.costR ?? null })),
    },
    actual: {
      candidates: graded.map((x) => ({ candidateId: x.c.candidateId, confirmations: x.c.confirmations, outcome: x.g.outcome, r: x.g.r, barsToResolve: x.g.barsToResolve })),
      byConfirmations: byConf,
      // The top-ranked (selected, else best pre-build) candidate vs the best realised one.
      topCandidateId: top?.c.candidateId ?? null,
      topR: top?.g.r ?? null,
      bestCandidateId: best?.c.candidateId ?? null,
      topWasBest: top && best ? top.c.candidateId === best.c.candidateId : null,
      rankVsRealised: (() => {
        const rho = spearman(pre.map((x) => x.c.preBuildRank), pre.map((x) => x.g.r!));
        return rho == null ? null : round(-rho);
      })(),
      confirmationsVsRealised: (() => {
        const c = withR.filter((x) => x.c.confirmations != null);
        return spearman(c.map((x) => x.c.confirmations!), c.map((x) => x.g.r!));
      })(),
    },
  };
}

/** Midnight IST (epoch ms) of the day `t` falls on. */
export function istDayStart(t: number): number {
  const d = new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  return Date.parse(`${d}T00:00:00+05:30`);
}

// ---------------- the job ----------------

const VERSIONS = () => ({ option: OPTION_VERSION, arbitration: ARBITRATION_VERSION, optionSelection: OPTION_SELECTION_VERSION });

async function store(kind: string, subjectId: string, row: { snapshotId: string | null; signalId: string | null; symbol: string; exchange: string; decidedAt: Date; versions: unknown; predicted: unknown; actual: unknown }): Promise<void> {
  await insertOnce(sql`
    INSERT INTO forward_outcomes (kind, subject_id, snapshot_id, signal_id, symbol, exchange, decided_at, versions, predicted, actual)
    VALUES (${kind}, ${subjectId}, ${row.snapshotId}, ${row.signalId}, ${row.symbol}, ${row.exchange}, ${row.decidedAt},
      ${sql.json(row.versions as any)}, ${sql.json(row.predicted as any)}, ${sql.json(row.actual as any)})
  `);
}

type SlimLeg = { bid: number; ask: number; ltp: number } | null;
const slimLeg = (leg: { bid?: unknown; ask?: unknown; ltp?: unknown } | null | undefined): SlimLeg =>
  leg ? { bid: leg.bid as number, ask: leg.ask as number, ltp: leg.ltp as number } : null;

/**
 * Only what markOf reads: the expiry and, per strike, each leg's bid / ask / LTP. A full recorded chain also carries
 * Greeks, OI, tokens and timestamps for every strike; a positional window holds hundreds of chains, and keeping them
 * whole was the evening memory spike (RSS to ~3.8 GB while the heap stayed under 1 GB, 20 Nov). Marks are unchanged.
 */
export function slimChain(chain: Pick<OptionChain, 'expiry' | 'strikes'> | null): TimedChain['chain'] {
  if (!chain) return null;
  return {
    expiry: chain.expiry,
    strikes: (chain.strikes ?? []).map((s) => ({ strike: s.strike, call: slimLeg(s.call), put: slimLeg(s.put) })) as unknown as OptionChain['strikes'],
  };
}

/** The recorded chains of one symbol between two instants (from its decision snapshots), each slimmed as it is read. */
async function chainsBetween(symbol: string, exchange: string, mode: string, from: Date, to: Date): Promise<TimedChain[]> {
  const rows = await sql<{ polled_at: Date; gz: string | null }[]>`
    SELECT polled_at, inputs->>'optionChainGz' AS gz FROM signal_decision_snapshots
    WHERE symbol = ${symbol} AND exchange = ${exchange} AND mode = ${mode} AND polled_at > ${from} AND polled_at <= ${to}
    ORDER BY polled_at
  `;
  const out: TimedChain[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let chain: TimedChain['chain'] = null;
    try {
      chain = r.gz ? slimChain(JSON.parse(gunzipSync(Buffer.from(r.gz, 'base64')).toString('utf8')) as OptionChain) : null;
    } catch {
      chain = null;
    }
    out[i] = { at: new Date(r.polled_at).getTime(), chain };
    r.gz = null; // drop the compressed text as soon as it is decoded
  }
  return out;
}

/** Closed paper trades with an option plan: OPTION_PAYOFF and STRIKE_SELECTION. */
async function gradeClosedTrades(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT s.id, s.time, s.symbol, s.inputs, p.snapshot_id, p.exchange, p.mode, p.option_side, p.option_strike, p.option_expiry,
      p.option_entry, p.option_sl, p.option_t1, p.candidates, p.option_selection_version
    FROM signals s JOIN option_plans p ON p.signal_id = s.id
    WHERE s.signal_type = 'TRADE_SETUP' AND s.inputs->>'outcome' IS NOT NULL AND s.inputs->>'voided' IS NULL
      AND s.time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND s.time < ${today}
      AND NOT EXISTS (SELECT 1 FROM forward_outcomes f WHERE f.kind = 'OPTION_PAYOFF' AND f.subject_id = s.id::text)
    ORDER BY s.time
    LIMIT ${BATCH}
  `;
  for (const r of rows) {
    try {
      const inputs = r.inputs ?? {};
      const start = new Date(r.time);
      const exitAt = Number(inputs.exitTime) > 0 ? new Date(Number(inputs.exitTime)) : new Date(istDayStart(start.getTime()) + 86_400_000);
      const chains = await chainsBetween(r.symbol, r.exchange, r.mode, start, exitAt);
      const side = r.option_side as 'CE' | 'PE';
      const entry = Number(r.option_entry);
      const path = premiumPath(chains, side, Number(r.option_strike), r.option_expiry, start.getTime(), exitAt.getTime());
      const common = { snapshotId: r.snapshot_id ?? null, signalId: r.id, symbol: r.symbol, exchange: r.exchange, decidedAt: start, versions: { ...VERSIONS(), plan: r.option_selection_version } };
      // STRIKE_SELECTION first: OPTION_PAYOFF is the "done" marker for the pair.
      const last = (c: OptionCandidate) => {
        const p = premiumPath(chains, c.side as 'CE' | 'PE', c.strike, c.expiry, start.getTime(), exitAt.getTime());
        return p.length ? p[p.length - 1].premium : null;
      };
      const cands = (Array.isArray(r.candidates) ? r.candidates : []) as OptionCandidate[];
      if (cands.length) await store('STRIKE_SELECTION', String(r.id), { ...common, ...gradeStrikeSelection(cands, last) });
      await store('OPTION_PAYOFF', String(r.id), {
        ...common,
        ...gradeOptionPayoff({
          entry,
          target: r.option_t1 != null ? Number(r.option_t1) : null,
          stop: r.option_sl != null ? Number(r.option_sl) : null,
          projectedPayoff: inputs.projectedPayoff ?? null,
          outcome: inputs.outcome ?? null,
          exitPrice: inputs.exitPrice != null ? Number(inputs.exitPrice) : null,
          path,
        }),
      });
    } catch (err: any) {
      logger.warn({ error: err.message, signalId: r.id }, 'Forward validation: trade grading failed');
    }
  }
  return rows.length;
}

/**
 * OPTION_PAYOFF_V2 (payoff-grader-v2.ts): every closed single-leg paper trade of an ended
 * session, graded against ALL its timestamped option-price observations (the monitor's own
 * extremes and the chain snapshots), with missing data stated rather than inferred. Stored
 * beside — never over — the first grader's row. Measurement only.
 */
async function gradeClosedTradesV2(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT s.id, s.time, s.symbol, s.inputs, f.actual AS legacy
    FROM signals s
    LEFT JOIN forward_outcomes f ON f.kind = 'OPTION_PAYOFF' AND f.subject_id = s.id::text
    WHERE s.signal_type = 'TRADE_SETUP' AND s.inputs->>'outcome' IS NOT NULL AND s.inputs->>'voided' IS NULL
      AND coalesce(s.inputs->>'structureType', 'NAKED_LONG') <> 'SPREAD'
      AND s.time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND s.time < ${today}
      AND NOT EXISTS (SELECT 1 FROM forward_outcomes g WHERE g.kind = 'OPTION_PAYOFF_V2' AND g.subject_id = s.id::text)
    ORDER BY s.time
    LIMIT ${BATCH}
  `;
  for (const r of rows) {
    try {
      const i = r.inputs ?? {};
      const entry = Number(i.entry);
      const start = new Date(r.time);
      const exitAt = Number(i.exitTime) > 0 ? Number(i.exitTime) : null;
      const exchange = String(i.exchange ?? '');
      const base = { snapshotId: null, signalId: r.id, symbol: r.symbol, exchange, decidedAt: start, versions: { ...VERSIONS(), payoffGrader: PAYOFF_GRADER_VERSION } };
      if (!(entry > 0) || (i.side !== 'CE' && i.side !== 'PE')) {
        await store('OPTION_PAYOFF_V2', String(r.id), { ...base, predicted: {}, actual: { grader: 'OPTION_PAYOFF_V2', verdict: 'NOT_APPLICABLE', verdictBasis: 'no entry / side' } });
        continue;
      }
      const observations: PriceObservation[] = monitorExtremes(entry, i.excursion);
      if (exitAt != null) {
        const chains = await chainsBetween(r.symbol, exchange, String(i.mode ?? 'INTRADAY'), start, new Date(exitAt));
        for (const p of premiumPath(chains, i.side, Number(i.strike), i.expiry ?? null, start.getTime(), exitAt)) observations.push({ at: p.at, premium: p.premium, source: 'CHAIN_SNAPSHOT' });
      }
      const graded = gradeOptionPayoffV2({
        entry,
        target: i.target != null ? Number(i.target) : null,
        initialStop: i.stopLoss != null ? Number(i.stopLoss) : null,
        outcome: i.outcome ?? null,
        closeReason: i.closeReason ?? null,
        exitPrice: i.exitPrice != null ? Number(i.exitPrice) : null,
        entryAt: start.getTime(),
        exitAt,
        projectedPayoff: i.projectedPayoff ?? null,
        observations,
        legacy: r.legacy ? { targetReached: typeof r.legacy.targetReached === 'boolean' ? r.legacy.targetReached : null, marks: r.legacy.marks ?? null } : null,
      });
      await store('OPTION_PAYOFF_V2', String(r.id), { ...base, ...graded });
    } catch (err: any) {
      logger.warn({ error: err.message, signalId: r.id }, 'Forward validation: payoff V2 grading failed');
    }
  }
  return rows.length;
}

// ============================================================
// POST_EXIT_PATH (owner, 30 Nov): what the contract did AFTER a structural exit, to the session close
// ============================================================
// A3 (13-30 Nov): 8 SWEEP_RECLAIMED exits at -0.73R average vs -1.18R for a full stop. Whether that exit saves R or cuts
// trades that would have recovered cannot be read from the trades themselves. For every closed paper trade that ended on
// a structural exit, the option's recorded marks after the exit (until the session close) are replayed against the
// trade's own premium stop and target: which came first, and the R a hold to the close would have made. Gross premium R
// (no costs), measurement only; nothing here changes an exit.
// ============================================================
export const POST_EXIT_VERSION = 'POST-EXIT-1.0';
export const POST_EXIT_REASONS: readonly string[] = ['SWEEP_RECLAIMED', 'LEVEL_RECLAIMED', 'TRIGGER_REVERSAL', 'BIAS_REVERSED'];
export interface PostExitOutcome {
  firstHit: 'STOP' | 'TARGET' | 'NONE';
  at: number | null;
  /** Gross premium R of the actual exit (risk = entry − stop). */
  exitR: number;
  /** Gross premium R had the trade been held after the exit: the stop / target if one came first, else the last mark. */
  holdR: number | null;
  /** holdR − exitR: positive = the exit cost R, negative = the exit saved R. */
  exitEffectR: number | null;
  marks: number;
}
/** Pure: the marks after the exit, replayed against the trade's premium stop and target (long option premium). */
export function postExitOutcome(x: { entry: number; stop: number; target: number | null; exitPrice: number; exitAt: number; path: ReadonlyArray<{ at: number; premium: number }> }): PostExitOutcome | null {
  const risk = x.entry - x.stop;
  if (!(risk > 0) || !(x.entry > 0)) return null;
  const r = (p: number) => Math.round(((p - x.entry) / risk) * 1000) / 1000;
  const marks = x.path.filter((p) => p.at > x.exitAt).sort((a, b) => a.at - b.at);
  const exitR = r(x.exitPrice);
  for (const m of marks) {
    if (m.premium <= x.stop) return { firstHit: 'STOP', at: m.at, exitR, holdR: r(x.stop), exitEffectR: Math.round((r(x.stop) - exitR) * 1000) / 1000, marks: marks.length };
    if (x.target != null && m.premium >= x.target) return { firstHit: 'TARGET', at: m.at, exitR, holdR: r(x.target), exitEffectR: Math.round((r(x.target) - exitR) * 1000) / 1000, marks: marks.length };
  }
  const last = marks.at(-1);
  const holdR = last ? r(last.premium) : null;
  return { firstHit: 'NONE', at: last?.at ?? null, exitR, holdR, exitEffectR: holdR == null ? null : Math.round((holdR - exitR) * 1000) / 1000, marks: marks.length };
}

async function gradePostExit(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT s.id, s.time, s.symbol, s.inputs FROM signals s
    WHERE s.signal_type = 'TRADE_SETUP' AND s.inputs->>'outcome' IS NOT NULL AND s.inputs->>'voided' IS NULL
      AND s.inputs->>'closeReason' = ANY(${POST_EXIT_REASONS as string[]})
      AND coalesce(s.inputs->>'structureType', 'NAKED_LONG') <> 'SPREAD'
      AND s.time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND s.time < ${today}
      AND NOT EXISTS (SELECT 1 FROM forward_outcomes f WHERE f.kind = 'POST_EXIT_PATH' AND f.subject_id = s.id::text)
    ORDER BY s.time
    LIMIT ${BATCH}
  `;
  for (const r of rows) {
    try {
      const i = r.inputs ?? {};
      const exchange = String(i.exchange ?? '');
      const start = new Date(r.time);
      const base = { snapshotId: null, signalId: r.id, symbol: r.symbol, exchange, decidedAt: start, versions: { ...VERSIONS(), postExit: POST_EXIT_VERSION } };
      const predicted = { source: i.source ?? null, closeReason: i.closeReason ?? null, entry: i.entry ?? null, stop: i.stopLoss ?? null, target: i.target ?? null, exitPrice: i.exitPrice ?? null };
      const entry = Number(i.entry), stop = Number(i.stopLoss), exitPrice = Number(i.exitPrice), exitAt = Number(i.exitTime);
      const day = exitAt > 0 ? new Date(exitAt + 19_800_000).toISOString().slice(0, 10) : null; // IST date of the exit
      const session = day ? getSessionWindow(exchange as Exchange, day) : null;
      if (!(entry > 0) || !(stop > 0) || !(exitPrice > 0) || !(exitAt > start.getTime()) || (i.side !== 'CE' && i.side !== 'PE') || !session || !(session.close > exitAt)) {
        await store('POST_EXIT_PATH', String(r.id), { ...base, predicted, actual: { measured: false, reason: 'no entry / stop / exit / side / session', day } });
        continue;
      }
      const chains = await chainsBetween(r.symbol, exchange, String(i.mode ?? 'INTRADAY'), new Date(exitAt), new Date(session.close));
      const path = premiumPath(chains, i.side, Number(i.strike), i.expiry ?? null, exitAt, session.close);
      const out = postExitOutcome({ entry, stop, target: i.target != null ? Number(i.target) : null, exitPrice, exitAt, path });
      await store('POST_EXIT_PATH', String(r.id), { ...base, predicted, actual: out ? { measured: out.marks > 0, ...out } : { measured: false, reason: 'stop not below entry' } });
    } catch (err: any) {
      logger.warn({ error: err.message, signalId: r.id }, 'Forward validation: post-exit path grading failed');
    }
  }
  return rows.length;
}

/** Read-only report: per family and exit reason, what holding after the structural exit would have done (gross premium R). */
export async function postExitReport(days = 30): Promise<Array<{ source: string; closeReason: string; n: number; stopFirst: number; targetFirst: number; neither: number; avgExitR: number | null; avgHoldR: number | null; avgExitEffectR: number | null }>> {
  const rows = await sql<any[]>`
    SELECT coalesce(predicted->>'source', 'UNKNOWN') AS source, coalesce(predicted->>'closeReason', '?') AS close_reason,
      COUNT(*)::int AS n,
      COUNT(*) FILTER (WHERE actual->>'firstHit' = 'STOP')::int AS stop_first,
      COUNT(*) FILTER (WHERE actual->>'firstHit' = 'TARGET')::int AS target_first,
      COUNT(*) FILTER (WHERE actual->>'firstHit' = 'NONE')::int AS neither,
      AVG((actual->>'exitR')::numeric) AS avg_exit_r, AVG((actual->>'holdR')::numeric) AS avg_hold_r, AVG((actual->>'exitEffectR')::numeric) AS avg_effect_r
    FROM forward_outcomes
    WHERE kind = 'POST_EXIT_PATH' AND (actual->>'measured')::boolean AND decided_at >= ${new Date(Date.now() - days * 86_400_000)}
    GROUP BY 1, 2 ORDER BY 3 DESC
  `;
  const num = (v: unknown) => (v == null ? null : Math.round(Number(v) * 1000) / 1000);
  return rows.map((x) => ({ source: x.source, closeReason: x.close_reason, n: x.n, stopFirst: x.stop_first, targetFirst: x.target_first, neither: x.neither, avgExitR: num(x.avg_exit_r), avgHoldR: num(x.avg_hold_r), avgExitEffectR: num(x.avg_effect_r) }));
}

/** Slot decisions of ended sessions: EVIDENCE_RANK, on the day's last snapshotted bars. */
async function gradeSlotDecisions(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT d.id, d.time, d.symbol, d.exchange, d.mode, d.diagnostics FROM slot_decisions d
    WHERE d.candidates > 0 AND d.time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND d.time < ${today}
      AND NOT EXISTS (SELECT 1 FROM forward_outcomes f WHERE f.kind = 'EVIDENCE_RANK' AND f.subject_id = d.id::text)
    ORDER BY d.time
    LIMIT ${BATCH}
  `;
  const barsCache = new Map<string, GradeBar[]>();
  for (const r of rows) {
    try {
      const t = new Date(r.time).getTime();
      const dayStart = istDayStart(t);
      const key = `${r.exchange}:${r.symbol}:${r.mode}:${dayStart}`;
      let bars = barsCache.get(key);
      if (!bars) {
        const snap = await sql<{ bars: GradeBar[] | null }[]>`
          SELECT inputs->'ohlcv15m' AS bars FROM signal_decision_snapshots
          WHERE symbol = ${r.symbol} AND exchange = ${r.exchange} AND mode = ${r.mode}
            AND decision_bar_time >= ${new Date(dayStart)} AND decision_bar_time < ${new Date(dayStart + 86_400_000)}
          ORDER BY decision_bar_time DESC LIMIT 1
        `;
        // Grading reads the day's bars with any anomalous session-close bar flattened (bar-anomaly.ts).
        bars = sanitizeSessionCloseBars((snap[0]?.bars ?? []).filter((b) => b.time >= dayStart && b.time + BAR_MS <= dayStart + 86_400_000) as any, r.exchange) as GradeBar[];
        barsCache.set(key, bars);
      }
      const cands = ((r.diagnostics?.candidates ?? []) as EvidenceCandidate[]).filter((c) => c.direction === 'BULLISH' || c.direction === 'BEARISH');
      await store('EVIDENCE_RANK', String(r.id), {
        snapshotId: null,
        signalId: null,
        symbol: r.symbol,
        exchange: r.exchange,
        decidedAt: new Date(r.time),
        versions: VERSIONS(),
        ...gradeEvidenceRank(cands, bars),
      });
    } catch (err: any) {
      logger.warn({ error: err.message, slotDecisionId: r.id }, 'Forward validation: evidence grading failed');
    }
  }
  return rows.length;
}

/**
 * SHADOW_EXITS (shadow-rules.ts): each closed single-leg paper trade of an
 * ended session, replayed against the pre-registered exit rules on its own
 * recorded marks. Measurement only.
 */
async function gradeShadowExits(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT s.id, s.time, s.symbol, s.inputs FROM signals s
    WHERE s.signal_type = 'TRADE_SETUP' AND s.inputs->>'outcome' IS NOT NULL AND s.inputs->>'voided' IS NULL
      AND coalesce(s.inputs->>'structureType', 'NAKED_LONG') <> 'SPREAD'
      AND s.time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND s.time < ${today}
      AND NOT EXISTS (SELECT 1 FROM forward_outcomes f WHERE f.kind = 'SHADOW_EXITS' AND f.subject_id = s.id::text)
    ORDER BY s.time
    LIMIT ${BATCH}
  `;
  for (const r of rows) {
    try {
      const i = r.inputs ?? {};
      const entry = Number(i.entry);
      const exitPrice = i.exitPrice != null ? Number(i.exitPrice) : null;
      const exitAt = Number(i.exitTime);
      const start = new Date(r.time);
      const exchange = String(i.exchange ?? '');
      const cost = i.estimatedCostPct != null ? Number(i.estimatedCostPct) : ESTIMATED_ROUND_TRIP_COST_PCT;
      const base = { snapshotId: null, signalId: r.id, symbol: r.symbol, exchange, decidedAt: start, versions: { ...VERSIONS(), shadowRules: SHADOW_RULES_VERSION } };
      if (!(entry > 0) || exitPrice == null || !(exitAt > start.getTime()) || (i.side !== 'CE' && i.side !== 'PE')) {
        await store('SHADOW_EXITS', String(r.id), { ...base, predicted: {}, actual: { measured: false, reason: 'no entry / exit / side' } });
        continue;
      }
      const chains = await chainsBetween(r.symbol, exchange, String(i.mode ?? 'INTRADAY'), start, new Date(exitAt));
      const path = premiumPath(chains, i.side, Number(i.strike), i.expiry ?? null, start.getTime(), exitAt);
      const actualNetPct = Math.round((((exitPrice - entry) / entry) * 100 - cost) * 100) / 100;
      const exits = simulateExits({ entry, target: i.target != null ? Number(i.target) : null, costPct: cost, entryAt: start.getTime(), exitAt, actualNetPct, path });
      await store('SHADOW_EXITS', String(r.id), {
        ...base,
        predicted: { entry, target: i.target ?? null, cost, outcome: i.outcome, closeReason: i.closeReason ?? null },
        actual: { measured: path.length > 0, marks: path.length, actualNetPct, exits },
      });
    } catch (err: any) {
      logger.warn({ error: err.message, signalId: r.id }, 'Forward validation: shadow exit grading failed');
    }
  }
  return rows.length;
}

/**
 * Pure: MFE / MAE (in R) of a candidate over the bars that open at or after
 * its decision, up to and including the bar that resolved it (stop or target,
 * a bar touching both counts the stop) or the session's last bar.
 */
export function excursionR(c: { direction: string; entry: number; stop: number; target: number | null; decisionTime: number }, bars: readonly GradeBar[]): { mfeR: number | null; maeR: number | null } {
  const sg = c.direction === 'BULLISH' ? 1 : -1;
  const risk = sg * (c.entry - c.stop);
  if (!(risk > 0)) return { mfeR: null, maeR: null };
  const after = bars.filter((b) => b.time >= c.decisionTime).sort((a, b) => a.time - b.time);
  if (!after.length) return { mfeR: null, maeR: null };
  let mfe = 0;
  let mae = 0;
  for (const b of after) {
    mfe = Math.max(mfe, sg > 0 ? b.high - c.entry : c.entry - b.low);
    mae = Math.max(mae, sg > 0 ? c.entry - b.low : b.high - c.entry);
    const stopHit = sg > 0 ? b.low <= c.stop : b.high >= c.stop;
    const targetHit = c.target != null && (sg > 0 ? b.high >= c.target : b.low <= c.target);
    if (stopHit || targetHit) break;
  }
  const r = (v: number) => Math.round((v / risk) * 1000) / 1000;
  return { mfeR: r(mfe), maeR: r(mae) };
}

/**
 * OF1 candidates (shadow) of ended sessions: the hypothetical outcome on the
 * day's closed bars, MFE / MAE, and the candidate that actually won the slot
 * on the same decision bar (slot_decisions) — does OF1 add, or duplicate?
 */
async function gradeOf1Candidates(now: number): Promise<number> {
  const today = new Date(istDayStart(now));
  const rows = await sql<any[]>`
    SELECT id, symbol, exchange, mode, decision_bar_time, direction, entry, stop, target FROM of1_candidates
    WHERE graded_at IS NULL AND decision_bar_time >= ${new Date(now - LOOKBACK_DAYS * 86_400_000)} AND decision_bar_time < ${today}
    ORDER BY decision_bar_time
    LIMIT ${BATCH}
  `;
  const barsCache = new Map<string, GradeBar[]>();
  for (const r of rows) {
    try {
      const barOpen = new Date(r.decision_bar_time).getTime();
      const decisionTime = barOpen + BAR_MS;
      const dayStart = istDayStart(barOpen);
      const key = `${r.exchange}:${r.symbol}:${r.mode}:${dayStart}`;
      let bars = barsCache.get(key);
      if (!bars) {
        const snap = await sql<{ bars: GradeBar[] | null }[]>`
          SELECT inputs->'ohlcv15m' AS bars FROM signal_decision_snapshots
          WHERE symbol = ${r.symbol} AND exchange = ${r.exchange} AND mode = ${r.mode}
            AND decision_bar_time >= ${new Date(dayStart)} AND decision_bar_time < ${new Date(dayStart + 86_400_000)}
          ORDER BY decision_bar_time DESC LIMIT 1
        `;
        // Grading reads the day's bars with any anomalous session-close bar flattened (bar-anomaly.ts).
        bars = sanitizeSessionCloseBars((snap[0]?.bars ?? []).filter((b) => b.time >= dayStart && b.time + BAR_MS <= dayStart + 86_400_000) as any, r.exchange) as GradeBar[];
        barsCache.set(key, bars);
      }
      const c = { direction: r.direction, entry: Number(r.entry), stop: Number(r.stop), objective: r.target != null ? Number(r.target) : null, decisionTime };
      const g = gradeLevels(c, bars);
      const x = excursionR({ ...c, target: c.objective }, bars);
      const won = await sql<{ selected_source: string | null; selected_candidate_id: string | null }[]>`
        SELECT selected_source, selected_candidate_id FROM slot_decisions
        WHERE symbol = ${r.symbol} AND exchange = ${r.exchange} AND mode = ${r.mode} AND outcome = 'MINTED' AND decision_bar_time = ${new Date(decisionTime)}
        ORDER BY time LIMIT 1
      `;
      await sql`
        UPDATE of1_candidates SET outcome = ${g.outcome}, outcome_r = ${g.r}, mfe_r = ${x.mfeR}, mae_r = ${x.maeR},
          existing_source_that_won = ${won[0]?.selected_source ?? null}, existing_candidate_that_won = ${won[0]?.selected_candidate_id ?? null}, graded_at = NOW()
        WHERE id = ${r.id}
      `;
    } catch (err: any) {
      logger.warn({ error: err.message, of1CandidateId: r.id }, 'Forward validation: OF1 grading failed');
    }
  }
  return rows.length;
}

/** Tapes are bulky: kept DECISION_TAPE_RETENTION_DAYS; the snapshot and its record stay. */
async function pruneTapes(now: number): Promise<void> {
  await sql`DELETE FROM decision_tapes WHERE created_at < ${new Date(now - DECISION_TAPE_RETENTION_DAYS * 86_400_000)}`;
}

export async function runForwardValidation(now = Date.now()): Promise<{ trades: number; slots: number }> {
  if (!schemaFileReady(FORWARD_VALIDATION_MIGRATION)) return { trades: 0, slots: 0 };
  const trades = await gradeClosedTrades(now).catch((err: any) => (logger.warn({ error: err.message }, 'Forward validation: trades pass failed'), 0));
  const slots = await gradeSlotDecisions(now).catch((err: any) => (logger.warn({ error: err.message }, 'Forward validation: slots pass failed'), 0));
  await gradeShadowExits(now).catch((err: any) => logger.warn({ error: err.message }, 'Forward validation: shadow exits pass failed'));
  await gradePostExit(now).catch((err: any) => logger.warn({ error: err.message }, 'Forward validation: post-exit path pass failed'));
  await gradeClosedTradesV2(now).catch((err: any) => logger.warn({ error: err.message }, 'Forward validation: payoff V2 pass failed'));
  if (schemaFileReady('038_order_blocks_order_flow_of1.sql')) await gradeOf1Candidates(now).catch((err: any) => logger.warn({ error: err.message }, 'Forward validation: OF1 pass failed'));
  await pruneTapes(now).catch((err: any) => logger.warn({ error: err.message }, 'Forward validation: tape prune failed'));
  if (trades || slots) logger.info({ trades, slots }, 'Forward validation: graded');
  return { trades, slots };
}
