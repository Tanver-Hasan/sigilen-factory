import { useEffect, useState } from "react";

interface PipelineTime {
  issue: number;
  title: string;
  stage: string;
  totalMin: number;
  downMin: number;
  byKind: Record<string, number>;
  agents: Record<string, { runs: number; min: number }>;
  checks: Record<string, { runs: number; failed: number; min: number }>;
  counts: Record<string, number>;
  betweenStepsMin: number;
  biggest: { what: string; min: number; share: number } | null;
  parts: Array<{ what: string; min: number }>;
}
interface TimeReport {
  hours: number;
  downtime: Array<{ from: string; to: string; min: number }>;
  summary: {
    windowMin: number;
    downMin: number;
    stops: number;
    totals: Record<string, number>;
    agentMin: number;
    checkMin: number;
    betweenStepsMin: number;
    lostAgentMin?: number;
    agents: Record<string, { runs: number; min: number }>;
    checks: Record<string, { runs: number; failed: number; min: number }>;
    counts: Record<string, number>;
    findings: string[];
  };
  pipelines: PipelineTime[];
}

const WINDOWS = [
  { hours: 24, label: "24 hours" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
];
const dur = (min: number) => (min < 1 ? "<1 min" : min < 90 ? `${min} min` : min < 2880 ? `${(min / 60).toFixed(1)} h` : `${(min / 1440).toFixed(1)} d`);

/** Where time went, in total and per pipeline, with the factory's own downtime shown separately. */
export function TimeBreakdown() {
  const [hours, setHours] = useState(24);
  const [data, setData] = useState<TimeReport | null>(null);
  const [error, setError] = useState("");
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    let live = true;
    setData(null);
    fetch(`/api/pipelines/time?hours=${hours}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => live && (setData(d), setError("")))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [hours]);

  const s = data?.summary;
  // Pipeline time by kind, with building split into what it was spent on.
  const rows: Array<{ what: string; min: number }> = s
    ? [
        ...Object.entries(s.totals)
          .filter(([k]) => k !== "building")
          .map(([what, min]) => ({ what, min })),
        { what: "building: agents working", min: s.agentMin },
        { what: "building: checks running", min: s.checkMin },
        { what: "building: between steps", min: s.betweenStepsMin },
        { what: "building: agent runs with no result", min: s.lostAgentMin || 0 },
      ]
        .filter((r) => r.min > 0)
        .sort((a, b) => b.min - a.min)
    : [];
  const max = Math.max(1, ...rows.map((r) => r.min));
  const pipelines = (data?.pipelines || []).slice(0, showAll ? 60 : 8);

  return (
    <div className="mt-4 rounded-xl border border-white/[0.08] bg-surface-2 p-3 sm:p-4" aria-labelledby="time-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="time-title" className="text-sm font-semibold text-white">
          Where the time went
        </h3>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Time window">
          {WINDOWS.map((w) => (
            <button key={w.hours} type="button" aria-pressed={hours === w.hours} onClick={() => setHours(w.hours)} className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${hours === w.hours ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}>
              {w.label}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="mt-2 text-[12px] text-rose-300">Could not load the time report: {error}</p>}
      {!data && !error && <p className="mt-2 text-[12px] text-slate-400">Loading…</p>}
      {s && (
        <>
          {s.downMin > 0 && (
            <p className="mt-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[12px] text-amber-100">
              The factory was not running for {dur(s.downMin)} of this window ({s.stops} stop{s.stops === 1 ? "" : "s"}). That time is left out of the figures below.
            </p>
          )}
          {s.findings.length > 0 && (
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[12px] text-slate-200">
              {s.findings.map((f) => (
                <li key={f} className="break-words">
                  {f}
                </li>
              ))}
            </ul>
          )}
          {rows.length > 0 && (
            <table className="mt-3 w-full text-[12px]">
              <caption className="sr-only">Pipeline time by kind</caption>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.what}>
                    <th scope="row" className="w-[46%] py-0.5 pr-2 text-left font-normal text-slate-300">
                      {r.what}
                    </th>
                    <td className="py-0.5">
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 flex-1 rounded-full bg-white/[0.06]">
                          <div className={`h-1.5 rounded-full ${r.what.startsWith("building") ? "bg-emerald-400/70" : "bg-slate-400/60"}`} style={{ width: `${Math.max(2, (100 * r.min) / max)}%` }} />
                        </div>
                        <span className="w-16 shrink-0 text-right tabular-nums text-slate-200">{dur(r.min)}</span>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mt-2 text-[11px] text-slate-500">
            {Object.entries(s.agents)
              .map(([role, a]) => `${a.runs} ${role} run${a.runs === 1 ? "" : "s"} (${dur(a.min)})`)
              .join(" · ") || "No agent runs in this window"}
            {s.counts.reviewRejections ? ` · ${s.counts.reviewRejections} review rejection${s.counts.reviewRejections === 1 ? "" : "s"}` : ""}
            {s.counts.gateAFixers ? ` · ${s.counts.gateAFixers} Gate A fix round${s.counts.gateAFixers === 1 ? "" : "s"}` : ""}
            {s.counts.interrupted ? ` · ${s.counts.interrupted} interrupted` : ""}
          </p>
          {pipelines.length > 0 && (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[520px] text-[12px]">
                <caption className="sr-only">Time per pipeline</caption>
                <thead>
                  <tr className="text-left text-[11px] text-slate-500">
                    <th scope="col" className="py-1 pr-2 font-semibold">Issue</th>
                    <th scope="col" className="py-1 pr-2 text-right font-semibold">Building</th>
                    <th scope="col" className="py-1 pr-2 text-right font-semibold">Total</th>
                    <th scope="col" className="py-1 pr-2 font-semibold">Most time went to</th>
                    <th scope="col" className="py-1 font-semibold">Rework</th>
                  </tr>
                </thead>
                <tbody>
                  {pipelines.map((p) => (
                    <tr key={p.issue} className="border-t border-white/[0.05] align-top">
                      <td className="max-w-[220px] py-1 pr-2 text-slate-200">
                        <span className="font-mono text-slate-400">#{p.issue}</span> <span className="break-words">{p.title}</span>
                      </td>
                      <td className="py-1 pr-2 text-right tabular-nums text-slate-200">{dur(p.byKind.building || 0)}</td>
                      <td className="py-1 pr-2 text-right tabular-nums text-slate-300">{dur(p.totalMin)}</td>
                      <td className="py-1 pr-2 text-slate-300">{p.biggest ? `${p.biggest.what} (${dur(p.biggest.min)}, ${p.biggest.share}%)` : ""}</td>
                      <td className="py-1 text-slate-400">
                        {[p.counts.gateAFixers ? `${p.counts.gateAFixers} check fix` : "", p.counts.reviewRejections ? `${p.counts.reviewRejections} review` : "", p.counts.interrupted ? `${p.counts.interrupted} interrupted` : "", p.counts.rebuilds ? `${p.counts.rebuilds} rebuilt` : ""].filter(Boolean).join(" · ") || "none"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(data?.pipelines.length || 0) > 8 && (
                <button type="button" className="mt-1.5 text-[11px] text-blue-300 hover:underline" onClick={() => setShowAll((v) => !v)}>
                  {showAll ? "Show fewer" : `Show all ${data?.pipelines.length} pipelines`}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
