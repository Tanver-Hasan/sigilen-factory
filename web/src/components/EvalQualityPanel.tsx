import { useState } from "react";

type Rate = { rate: number | null; lo: number | null; hi: number | null; n: number } | null | undefined;
type Loose = Record<string, any> | undefined;

function RateCell({ label, value, lowerIsBetter = false }: { label: string; value: Rate; lowerIsBetter?: boolean }) {
  const has = value && value.n > 0 && value.rate !== null;
  return (
    <div className="rounded-lg bg-white/[0.03] px-2 py-1.5">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`text-xs font-bold ${has ? (lowerIsBetter ? "text-amber-200" : "text-emerald-200") : "text-slate-500"}`}>
        {has ? `${value!.rate}%` : "—"}
      </div>
      <div className="text-[11px] text-slate-500">{has ? `${value!.lo}–${value!.hi}% · n=${value!.n}` : "no data yet"}</div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-white/[0.03] px-2 py-1.5">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className="text-xs font-bold text-white">{value}</div>
    </div>
  );
}

/** Post-merge quality, verifier calibration, cost, regression suite and run transcripts. */
export function EvalQualityPanel({ evals, regression }: { evals: Loose; regression: Loose }) {
  const [transcripts, setTranscripts] = useState<Array<{ name: string; repo: string; issueNumber: number; role: string; driver: string; ok: boolean; at: string }> | null>(null);
  if (!evals) return null;
  const q = evals.quality || {};
  const v = evals.verifier || {};
  const cost = evals.cost || {};
  const openTranscript = async (name: string) => {
    const res = await fetch(`/api/evals/transcripts/${encodeURIComponent(name)}`);
    if (!res.ok) return;
    const url = URL.createObjectURL(new Blob([await res.text()], { type: "text/plain" }));
    window.open(url, "_blank", "noopener");
  };
  return (
    <div className="mb-3 space-y-2 rounded-xl border border-white/[0.07] bg-surface-1 p-2.5">
      <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Quality After Merge (95% intervals)</div>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <RateCell label="Shipped & stayed shipped" value={evals.shipCi} />
        <RateCell label="Merge rate" value={q.mergeRate} />
        <RateCell label="Reverted (90 days)" value={q.revertRate} lowerIsBetter />
        <RateCell label="Follow-up fixes (14 days)" value={q.followUpRate} lowerIsBetter />
        <RateCell label="CI passed first time" value={q.ciFirstPassRate} />
        <RateCell label="Verifier misses" value={v.missRate} lowerIsBetter />
        <Stat label="Review rounds / PR" value={q.avgReviewRounds == null ? "—" : String(q.avgReviewRounds)} />
        <Stat label="PR ready → merged" value={q.avgTimeToMergeMin == null ? "—" : `${q.avgTimeToMergeMin} min`} />
        <Stat label="Est. CLI cost (Claude)" value={cost.runsWithUsage ? `$${cost.totalCostUsd}` : "—"} />
        <Stat label="Turns / attempt" value={cost.avgTurnsPerAttempt == null ? "—" : String(cost.avgTurnsPerAttempt)} />
        <Stat label="Rate-limit pauses" value={String(cost.rateLimitPauses ?? 0)} />
        <Stat label="Gate B rejections / attempt" value={v.avgRejectionsPerAttempt == null ? "—" : String(v.avgRejectionsPerAttempt)} />
      </div>
      {regression && (
        <div>
          <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
            Regression Suite · {regression.tasks?.valid ?? 0} valid / {regression.tasks?.candidate ?? 0} candidate tasks
          </div>
          {(regression.drivers || []).length === 0 ? (
            <div className="text-[11px] text-slate-500">
              No runs yet: <code>node src/cli.mjs evals:mine</code>, then <code>evals:validate</code> and <code>evals:run --driver claude</code>.
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {regression.drivers.map((d: Record<string, any>) => (
                <RateCell key={d.driver} label={`${d.driver} pass@1 (${d.tasks} tasks)`} value={d.passAt1} />
              ))}
            </div>
          )}
        </div>
      )}
      <div>
        <button
          type="button"
          className="text-[11px] font-semibold text-blue-300 hover:text-blue-200"
          onClick={async () => {
            const res = await fetch("/api/evals/transcripts");
            if (res.ok) setTranscripts(((await res.json()).transcripts || []).slice(0, 15));
          }}
        >
          {transcripts ? "Refresh run transcripts" : "Show recent run transcripts"}
        </button>
        {transcripts && (
          <ul className="mt-1 space-y-0.5">
            {transcripts.length === 0 && <li className="text-[11px] text-slate-500">No transcripts yet.</li>}
            {transcripts.map((t) => (
              <li key={t.name} className="flex items-center justify-between gap-2 text-[11px] text-slate-300">
                <span className="truncate">
                  <span className={t.ok ? "text-emerald-300" : "text-rose-300"}>{t.ok ? "ok" : "failed"}</span> · #{t.issueNumber} {t.role} on {t.driver} ·{" "}
                  {new Date(t.at).toLocaleString()}
                </span>
                <button type="button" className="shrink-0 text-blue-300 hover:text-blue-200" onClick={() => void openTranscript(t.name)}>
                  Open
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
