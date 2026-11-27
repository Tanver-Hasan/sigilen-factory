import { useEffect, useState } from "react";

type StageStat = { stage: string; count: number; p50Ms: number | null; p90Ms: number | null };

const LABELS: Record<string, string> = {
  implement: "Implement",
  gate_a: "Gate A",
  gate_b: "Gate B",
  open_pr: "Open PR",
  ci: "CI",
  review: "Review",
  merge: "Merge",
  deploy: "Deploy",
  total: "Start → deploy",
};

function formatDuration(ms: number | null) {
  if (ms === null) return "—";
  const minutes = ms / 60_000;
  return minutes >= 90 ? `${(minutes / 60).toFixed(1)}h` : `${Math.max(1, Math.round(minutes))}m`;
}

/** p50/p90 time per pipeline stage, from GET /api/metrics/lead-time. */
export function LeadTimePanel() {
  const [stages, setStages] = useState<StageStat[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetch("/api/metrics/lead-time")
        .then((res) => (res.ok ? res.json() : { stages: [] }))
        .then((data: { stages?: StageStat[] }) => !cancelled && setStages(data.stages ?? []))
        .catch(() => {});
    void load();
    const timer = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  if (!stages.some((s) => s.count > 0)) return null;
  return (
    <div className="mb-3 rounded-xl border border-white/[0.07] bg-surface-1 p-2.5">
      <div className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">Lead Time per Stage (p50 / p90)</div>
      <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-5 lg:grid-cols-9">
        {stages.map((s) => (
          <div key={s.stage} className="rounded-lg bg-white/[0.03] px-2 py-1.5 text-center">
            <div className="text-[11px] text-slate-400">{LABELS[s.stage] ?? s.stage}</div>
            <div className="text-xs font-bold text-white">
              {formatDuration(s.p50Ms)} / {formatDuration(s.p90Ms)}
            </div>
            <div className="text-[11px] text-slate-500">n={s.count}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
