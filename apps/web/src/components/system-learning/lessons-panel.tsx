'use client';

// ============================================================
// STRATEGY LESSONS (owner, 8 Dec): per strategy and situation, how its closed paper trades did, how many more are
// needed before a block is possible, and whether a block is in force. Read-only.
// ============================================================

import React, { useEffect, useMemo, useState } from 'react';
import { api } from '@/lib/api';
import { strategyName } from '@/lib/command-center';
import { LESSON_LABEL, LESSON_ORDER, lessonRows, type LessonCell, type LessonsPayload } from '@/lib/lessons-view';

const sgn = (n: number | null) => (n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(2)}R`);
const STATUS: Record<LessonCell['status'], { label: string; cls: string }> = {
  BLOCKED: { label: 'Blocked', cls: 'border-red-500/50 bg-red-500/10 light:bg-red-50' },
  RECORDED_ONLY: { label: 'Would block · record only', cls: 'border-amber-500/50 bg-amber-500/10 light:bg-amber-50' },
  WATCH: { label: 'Watch', cls: 'border-amber-500/40 bg-amber-500/5 light:bg-amber-50/60' },
  OK: { label: 'OK', cls: 'border-gray-700/50 light:border-slate-200' },
  NO_DATA: { label: 'No trades', cls: 'border-gray-800/60 light:border-slate-100 opacity-60' },
};

function Cell({ c, min }: { c: LessonCell; min: number }) {
  const s = STATUS[c.status];
  const tone = c.avgNetR == null ? 'text-gray-400 light:text-slate-500' : c.avgNetR < 0 ? 'text-red-400 light:text-red-600' : 'text-emerald-400 light:text-emerald-600';
  return (
    <td className="px-1.5 py-1.5 align-top">
      <div className={`rounded border px-2 py-1 min-w-[120px] ${s.cls}`} title={c.applied ? 'This engine refuses entries once this lesson blocks.' : 'Recorded for the stats only: this engine uses its own regime rule for this situation.'}>
        <div className="flex items-center justify-between gap-1 text-[10px] font-mono uppercase tracking-wide text-gray-400 light:text-slate-500">
          <span>{s.label}</span>{!c.applied && <span title="not applied by this engine">stat</span>}
        </div>
        {c.trades > 0 && (
          <>
            <div className="text-xs tabular-nums"><span className={tone}>{sgn(c.avgNetR)}</span> <span className="text-gray-500 light:text-slate-500">over {c.trades}</span></div>
            <div className="text-[11px] tabular-nums text-gray-500 light:text-slate-500">others {sgn(c.othersAvgNetR)} · {c.others}</div>
          </>
        )}
        {c.status !== 'BLOCKED' && c.status !== 'RECORDED_ONLY' && (
          <div className="text-[11px] tabular-nums text-gray-500 light:text-slate-500">{c.tradesToMin > 0 ? `${c.tradesToMin} more to reach ${min}` : `${min}+ reached`}</div>
        )}
      </div>
    </td>
  );
}

export function LessonsPanel() {
  const [data, setData] = useState<LessonsPayload | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showDisabled, setShowDisabled] = useState(false);
  useEffect(() => {
    let live = true;
    api.getLessons<LessonsPayload>().then((d) => live && setData(d)).catch((e) => live && setErr(e?.message ?? 'failed'));
    return () => { live = false; };
  }, []);
  const rows = useMemo(() => lessonRows(data), [data]);
  const min = data?.rules?.minTrades ?? 10, others = data?.rules?.minOtherTrades ?? 5, days = data?.rules?.windowDays ?? 60;
  const shown = rows.filter((r) => showDisabled || !r.disabled);
  const hidden = rows.length - shown.length;

  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-sm font-semibold text-gray-200 light:text-slate-800">Strategy lessons</h2>
        <p className="text-xs text-gray-500 light:text-slate-500 mt-0.5">
          Each strategy is judged on its own closed paper trades of the last {days} days. A situation is blocked once at least {min} trades were
          entered in it, their average net R is below zero, and they did worse than the same strategy&apos;s other trades (when it has {others}+ of
          those). &quot;Watch&quot; = losing there, not yet {min} trades. Legacy &quot;against the trend&quot; / &quot;quiet market&quot; are recorded from the
          signal&apos;s regime for these stats only (marked <span className="font-mono">stat</span>); the legacy engine acts on those two through its own regime rule.
        </p>
      </div>
      {err && <div className="text-xs text-red-400 light:text-red-700">Could not load lessons: {err}</div>}
      {!err && !data && <div className="text-xs text-gray-500">loading…</div>}
      {data && !data.newEngine && !data.legacyEngine && <div className="text-xs text-gray-500">The engines have not read their lessons yet (they do so shortly after the server starts).</div>}
      {hidden > 0 && (
        <label className="flex items-center gap-1.5 text-xs text-gray-400 light:text-slate-600">
          <input type="checkbox" checked={showDisabled} onChange={(e) => setShowDisabled(e.target.checked)} /> show {hidden} owner-disabled strategies
        </label>
      )}
      {shown.length > 0 && (
        <div className="overflow-x-auto border border-gray-700/60 light:border-slate-300 rounded-lg">
          <table className="w-full text-xs">
            <thead className="bg-gray-800/60 light:bg-slate-100">
              <tr className="text-left text-xs uppercase tracking-wider text-gray-500 light:text-slate-500 font-mono">
                <th className="px-3 py-2">Strategy</th>
                {LESSON_ORDER.map((id) => <th key={id} className="px-1.5 py-2">{LESSON_LABEL[id]}</th>)}
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={`${r.engine}:${r.strategy}`} className={`border-t border-gray-700/40 light:border-slate-200 ${r.disabled ? 'opacity-55' : ''}`}>
                  <td className="px-3 py-1.5 align-top whitespace-nowrap">
                    <div className="font-medium text-gray-100 light:text-slate-900">{r.engine === 'NEW' ? strategyName(r.strategy) : r.strategy}</div>
                    <div className="text-[11px] text-gray-500 light:text-slate-500">{r.engine === 'NEW' ? 'new engine' : 'legacy'} · {r.trades} closed{r.disabled ? ' · disabled' : ''}</div>
                  </td>
                  {r.cells.map((c) => <Cell key={c.lesson} c={c} min={min} />)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
