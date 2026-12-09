// ============================================================
// API ROUTES — SIGNAL DIAGNOSTICS (Stage 2: signal-diagnostics)
// ============================================================
// Read-only. Every endpoint is a SELECT over setup_events /
// opportunity_census(_daily); none of them touches a live decision.
//
//   GET /api/diagnostics/summary     detection + decision, by instrument
//   GET /api/diagnostics/rejections  rejection-reason distribution
//   GET /api/diagnostics/census      the daily opportunity census
//   GET /api/diagnostics/grades      performance by grade/pool/trigger
//   GET /api/diagnostics/leakage     filter leakage (rejected setups that
//                                    later hit 2R)
//   GET /api/diagnostics/performance PF, drawdown, gross/net R, MFE/MAE and
//                                    cost leakage, per instrument and cohort
//   GET /api/diagnostics/opportunity objective opportunities, detection and
//                                    capture rates with numerator/denominator
//   GET /api/diagnostics/major-moves large moves: what started them, who
//                                    recognised them, traded / missed / why
//   GET /api/diagnostics/triggers    the trigger registry, live stages, who needs displacement
//   GET /api/diagnostics/shadow      SHADOW families' forward record
//   GET /api/diagnostics/versions    strategy/cost versions present
//   GET /api/diagnostics/setup-outcomes?lifecycleIds=a,b  per-setup measurement
//                                    for the Trade Setup card
//   GET /api/diagnostics/reconciliation the last nightly plan-vs-trade check
//   GET /api/diagnostics/target-shadow  trigger candidates re-graded on archived
//                                    bars under nearer targets (measurement only)
//
// Query: from=YYYY-MM-DD, to=YYYY-MM-DD, instrument=SYMBOL, strategyVersion,
// costVersion (all optional; without an instrument every instrument is
// returned SEPARATELY — never pooled).
// ============================================================

import { DHAN_ENGINE_PAPER } from '../config/order-flow-flags.js';
import { Router, type Request, type Response } from 'express';
import { logger } from '../lib/logger.js';
import { redis, scanKeys } from '../lib/redis.js';
import { decisionDiagnostics, listDecisions } from '../services/decision-diagnostics.js';
import { readReconciliationReport } from '../services/record-reconciliation.js';

const SNAPSHOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import {
  diagnosticsSummary,
  diagnosticsRejections,
  diagnosticsCensus,
  diagnosticsGrades,
  diagnosticsLeakage,
  diagnosticsPerformance,
  diagnosticsOpportunity,
  diagnosticsVersions,
  diagnosticsSetupOutcomes,
  diagnosticsMajorMoves,
  diagnosticsShadow,
  diagnosticsSlotRefusals,
  type DiagnosticsQuery,
} from '../services/signal-diagnostics.js';
import { TRIGGER_REGISTRY, DISPLACEMENT_REQUIRED_BY } from '@fno/analytics';
import { liveTriggerStages } from '../services/trigger-router.js';
import { EVENT_ENGINE_VERSION } from '../config/trading-flags.js';
import { shadowRulesReport, signalEngineMetrics } from '../services/signal-engine-metrics.js';
import { orderFlowReport } from '../services/order-flow-metrics.js';
import { postExitReport, POST_EXIT_VERSION } from '../services/forward-validation.js';
import { dhanEngineSnapshot, dhanEngineSummary } from '../services/dhan-engine-state.js';
import { dhanShadowFiveStatus, dhanShadowSignals, dhanShadowStatus } from '../services/dhan-engine-shadow.js';
import { dhanReplay, dhanValidation } from '../services/dhan-engine-validation.js';
import { replayFull } from '../services/full-replay.js';
import { targetShadowReport } from '../services/target-shadow.js';
import { measurementReport } from '../services/measurement-report.js';
import { gateValidationReport, logEvaluationFailure, portfolioRiskReport, scorecardReport, signalQualityReport } from '../services/evaluation-reports.js';

/** One full replay at a time: it re-runs the whole decision path in this process. */
let fullReplayRunning = false;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^[A-Za-z0-9._-]{1,32}$/;
const LIFECYCLE_ID = /^[A-Za-z0-9:._&-]{1,120}$/;

function parseQuery(req: Request): DiagnosticsQuery {
  const from = typeof req.query.from === 'string' && DATE.test(req.query.from) ? req.query.from : null;
  const to = typeof req.query.to === 'string' && DATE.test(req.query.to) ? req.query.to : null;
  const instrument = typeof req.query.instrument === 'string' && req.query.instrument.trim() !== '' ? req.query.instrument.trim().toUpperCase().slice(0, 40) : null;
  const version = (v: unknown) => (typeof v === 'string' && VERSION.test(v) ? v : null);
  return {
    since: from ? new Date(`${from}T00:00:00+05:30`) : null,
    until: to ? new Date(`${to}T23:59:59+05:30`) : null,
    instrument,
    strategyVersion: version(req.query.strategyVersion),
    costVersion: version(req.query.costVersion),
  };
}

const SIMULATION_NOTE = 'Every figure is a simulated paper-trade outcome from recorded setup_events, never a broker fill or account P&L. Instruments are reported separately — never pooled across index and MCX.';

export function createDiagnosticsRoutes(): Router {
  const router = Router();

  router.get('/summary', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, byInstrument: await diagnosticsSummary(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics summary failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/rejections', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsRejections(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics rejections failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/census', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsCensus(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics census failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/grades', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsGrades(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics grades failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/leakage', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsLeakage(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics leakage failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/performance', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await diagnosticsPerformance(q)) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics performance failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/opportunity', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await diagnosticsOpportunity(q)) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics opportunity failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/major-moves', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsMajorMoves(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics major moves failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // The trigger registry: every rule's pre-registered definition, its live stage, and which rules need a displacement.
  router.get('/triggers', (_req: Request, res: Response) => {
    res.json({ success: true, data: { engineVersion: EVENT_ENGINE_VERSION, triggers: TRIGGER_REGISTRY, stages: liveTriggerStages(), displacementRequiredBy: DISPLACEMENT_REQUIRED_BY } });
  });

  // SHADOW families' forward record: live candidates, would-have-traded, graded outcomes.
  router.get('/shadow', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsShadow(q) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics shadow failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 7 Dec 2026: what the paper-trade slot did with each trigger family's candidates (each candidate counted once). Read-only.
  router.get('/slot-refusals', async (req: Request, res: Response) => {
    try {
      const trigger = typeof req.query.trigger === 'string' && /^[A-Z0-9_]{1,40}$/.test(req.query.trigger.trim().toUpperCase()) ? req.query.trigger.trim().toUpperCase() : null;
      res.json({ success: true, data: { note: SIMULATION_NOTE, rows: await diagnosticsSlotRefusals(parseQuery(req), trigger) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics slot refusals failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // 9 Dec 2026: the same trigger candidates graded under nearer targets, on archived bars (no broker call). Measurement only.
  // ?firstBar=include grades from the first bar after the decision instead of the production grader's next one.
  router.get('/target-shadow', async (req: Request, res: Response) => {
    try {
      const includeFirstBar = req.query.firstBar === 'include';
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await targetShadowReport(parseQuery(req), { includeFirstBar })) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics target shadow failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/versions', async (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await diagnosticsVersions() });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics versions failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/setup-outcomes', async (req: Request, res: Response) => {
    try {
      const raw = typeof req.query.lifecycleIds === 'string' ? req.query.lifecycleIds.split(',') : [];
      const ids = [...new Set(raw.map((s) => s.trim()).filter((s) => LIFECYCLE_ID.test(s)))].slice(0, 20);
      res.json({ success: true, data: { rows: await diagnosticsSetupOutcomes(ids) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics setup outcomes failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Phase 8: the DecisionRecord research view.
  router.get('/decisions', async (req: Request, res: Response) => {
    try {
      const symbol = typeof req.query.symbol === 'string' && /^[A-Z0-9&_-]{1,30}$/.test(req.query.symbol) ? req.query.symbol : undefined;
      const limit = Number(req.query.limit);
      res.json({ success: true, data: { rows: await listDecisions({ symbol, limit: Number.isFinite(limit) ? limit : undefined }) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics decisions failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  router.get('/decision/:snapshotId', async (req: Request, res: Response) => {
    const id = req.params.snapshotId;
    if (!SNAPSHOT_ID.test(id)) {
      res.status(400).json({ success: false, error: 'snapshotId must be a UUID.' });
      return;
    }
    try {
      const view = await decisionDiagnostics(id, { replay: req.query.replay === '1' });
      if (!view) {
        res.status(404).json({ success: false, error: 'No decision snapshot with this id.' });
        return;
      }
      res.json({ success: true, data: view });
    } catch (err: any) {
      logger.error({ error: err.message, snapshotId: id }, 'Signal diagnostics decision failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Full replay (io-tape.ts): the unchanged decision path re-run at the poll's
  // own instant with every read served from its tape — no network, no writes
  // (writes are compared as effects). Read-only; one at a time.
  router.get('/decision/:snapshotId/replay-full', async (req: Request, res: Response) => {
    const id = req.params.snapshotId;
    if (!SNAPSHOT_ID.test(id)) {
      res.status(400).json({ success: false, error: 'snapshotId must be a UUID.' });
      return;
    }
    if (fullReplayRunning) {
      res.status(429).json({ success: false, error: 'A full replay is already running — try again shortly.' });
      return;
    }
    fullReplayRunning = true;
    try {
      const report = await replayFull(id);
      res.status(report.status === 'NOT_FOUND' ? 404 : 200).json({ success: report.status !== 'NOT_FOUND', data: report });
    } catch (err: any) {
      logger.error({ error: err.message, snapshotId: id }, 'Full replay failed');
      res.status(500).json({ success: false, error: err.message });
    } finally {
      fullReplayRunning = false;
    }
  });

  // The slot's behaviour and forward validation (signal-engine-metrics.ts).
  router.get('/signal-engine', async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await signalEngineMetrics(parseQuery(req))) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics signal-engine metrics failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // POST_EXIT_PATH (30 Nov): what holding past a structural exit (SWEEP_RECLAIMED …) would have done. Measurement only.
  router.get('/post-exit', async (req: Request, res: Response) => {
    try {
      const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 90);
      res.json({ success: true, data: { note: SIMULATION_NOTE, version: POST_EXIT_VERSION, days, basis: 'Gross option-premium R (risk = entry − stop), from recorded chain marks after the exit to the session close; no costs.', rows: await postExitReport(days) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics post-exit report failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Order Block (OB-2.0) shadow, Dhan Order Flow bars and OF1 candidates — measurement only.
  router.get('/order-flow', async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await orderFlowReport(parseQuery(req))) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics order-flow report failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Dhan engine v2 (phase 6): recorded signals graded on recorded trade events, and a bounded footprint replay.
  const isDay = (x: unknown): x is string => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x);
  const istToday = () => new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
  router.get('/order-flow/engine/validation', async (req: Request, res: Response) => {
    try {
      const to = isDay(req.query.to) ? req.query.to : istToday();
      const from = isDay(req.query.from) ? req.query.from : new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86_400_000).toISOString().slice(0, 10);
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await dhanValidation(from, to)) } });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });
  router.get('/order-flow/engine/replay', async (req: Request, res: Response) => {
    try {
      const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : null;
      if (!symbol) return res.status(400).json({ success: false, error: 'symbol is required' });
      const to = isDay(req.query.to) ? req.query.to : istToday();
      const from = isDay(req.query.from) ? req.query.from : to;
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await dhanReplay(symbol, from, to)) } });
    } catch (err: any) {
      res.status(400).json({ success: false, error: err.message });
    }
  });

  // Dhan engine v2 (phase 3): shadow signals of setups A-D and expiry gamma for an IST day (default today). Recorded only.
  router.get('/order-flow/engine/signals', async (req: Request, res: Response) => {
    try {
      const day = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
      res.json({ success: true, data: { note: SIMULATION_NOTE, mode: DHAN_ENGINE_PAPER ? 'PAPER' : 'SHADOW_ONLY', day, status: dhanShadowStatus(), fiveMinuteShadow: dhanShadowFiveStatus(), signals: await dhanShadowSignals(day) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics order-flow engine signals failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Dhan engine v2 (phase 2): per-contract engine state from the live flow store — read-only, ESTIMATED values labelled.
  router.get('/order-flow/engine', (req: Request, res: Response) => {
    try {
      const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.toUpperCase() : null;
      if (!symbol) return res.json({ success: true, data: { note: SIMULATION_NOTE, contracts: dhanEngineSummary() } });
      const snap = dhanEngineSnapshot(symbol);
      if (!snap) return res.status(404).json({ success: false, error: `No flow data for ${symbol}` });
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...snap } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics order-flow engine failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Pre-registered shadow experiments (shadow-rules.ts): measured, never traded.
  router.get('/shadow-rules', async (req: Request, res: Response) => {
    try {
      res.json({ success: true, data: { note: SIMULATION_NOTE, ...(await shadowRulesReport(parseQuery(req))) } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics shadow rules failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Measurement gaps (2026-10-09): cost components, post-exit excursion, payoff grader V2 and the
  // conservative-fill scenario — by cohort, family and instrument, with denominators. Read-only.
  router.get('/measurement', async (req: Request, res: Response) => {
    try {
      const q = parseQuery(req);
      res.json({ success: true, data: await measurementReport({ since: q.since, until: q.until, instrument: q.instrument }) });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics measurement report failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Evidence reports (2026-10-15 audit): strategy scorecard, direction-call quality, gate validation and the
  // portfolio-limits replay. Read-only SELECTs over existing records; cached a few minutes; never read by a decision.
  const evidenceRoute = (path: string, report: string, build: () => Promise<unknown>) =>
    router.get(path, async (_req: Request, res: Response) => {
      try {
        res.json({ success: true, data: { note: SIMULATION_NOTE, ...((await build()) as object) } });
      } catch (err: any) {
        logEvaluationFailure(report, err);
        res.status(500).json({ success: false, error: err.message });
      }
    });
  evidenceRoute('/scorecard', 'scorecard', scorecardReport);
  evidenceRoute('/signal-quality', 'signal-quality', signalQualityReport);
  evidenceRoute('/gate-validation', 'gate-validation', gateValidationReport);
  evidenceRoute('/portfolio-risk', 'portfolio-risk', portfolioRiskReport);

  // Audit 2026-10-18 (REC-1): the last nightly plan-vs-trade reconciliation. Read-only: the stored report, never a run.
  router.get('/reconciliation', async (_req: Request, res: Response) => {
    try {
      res.json({ success: true, data: await readReconciliationReport() });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Reconciliation report read failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  // Phase 5: feed-gap checks of open paper trades (last 3 days) — FILL_UNCERTAIN /
  // MISSED_TOUCH_POSSIBLE are surfaced here; nothing was assumed for them.
  router.get('/feed-gaps', async (_req: Request, res: Response) => {
    try {
      const keys = (await scanKeys('feed_gap:*')).slice(0, 500);
      const values = keys.length ? await redis.mget(...keys) : [];
      const rows = values
        .map((v) => {
          try {
            return v ? JSON.parse(v) : null;
          } catch {
            return null;
          }
        })
        .filter((r): r is Record<string, unknown> & { checkedAt: number } => r != null)
        .sort((a, b) => b.checkedAt - a.checkedAt);
      res.json({ success: true, data: { rows } });
    } catch (err: any) {
      logger.error({ error: err.message }, 'Signal diagnostics feed gaps failed');
      res.status(500).json({ success: false, error: err.message });
    }
  });

  return router;
}
