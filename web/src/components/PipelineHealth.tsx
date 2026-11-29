import { useCallback, useEffect, useState } from "react";
import { TimeBreakdown } from "./TimeBreakdown";

interface Diagnosis {
  issue: number;
  title: string;
  stage: string;
  state: "running" | "waiting" | "stuck" | "blocked" | "needs_owner" | "done";
  headline: string;
  waitingFor: string | null;
  next: string | null;
  lastActivityAt: string | null;
  idleMin: number | null;
  lastProblem: { at: string; event: string; detail: string } | null;
  facts: string[];
}
interface Health {
  at: string;
  slots: { used: number; max: number };
  counts: Record<string, number>;
  pipelines: Diagnosis[];
}
interface TraceRecord {
  at?: string;
  ts?: string;
  type?: string;
  level?: string;
  event?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}
interface Trace {
  diagnosis: Diagnosis;
  events: TraceRecord[];
  logs: TraceRecord[];
}

const STATE: Record<Diagnosis["state"], { label: string; pill: string; edge: string }> = {
  stuck: { label: "Stuck", pill: "border-rose-500/40 bg-rose-500/15 text-rose-200", edge: "border-l-rose-400/80" },
  blocked: { label: "Blocked", pill: "border-rose-500/35 bg-rose-500/10 text-rose-200", edge: "border-l-rose-400/50" },
  needs_owner: { label: "Needs you", pill: "border-amber-500/40 bg-amber-500/10 text-amber-200", edge: "border-l-amber-400/70" },
  waiting: { label: "Waiting", pill: "border-white/15 bg-white/5 text-slate-300", edge: "border-l-slate-500/60" },
  running: { label: "Running", pill: "border-emerald-500/35 bg-emerald-500/10 text-emerald-200", edge: "border-l-emerald-400/70" },
  done: { label: "Done", pill: "border-white/10 text-slate-400", edge: "border-l-slate-600" },
};
const ORDER: Diagnosis["state"][] = ["stuck", "blocked", "needs_owner", "waiting", "running"];

const idle = (m: number | null) => (m === null ? "" : m < 1 ? "active now" : m < 90 ? `quiet ${m} min` : m < 2880 ? `quiet ${Math.round(m / 60)} h` : `quiet ${Math.round(m / 1440)} d`);
const clock = (iso?: string) => (iso ? iso.slice(5, 16).replace("T", " ") : "");

/** One row of the trace: an event from the issue's event log or a line from the persisted log. */
function traceLine(r: TraceRecord): { at: string; tone: string; text: string } {
  const data = (r.data || {}) as Record<string, unknown>;
  const level = String(r.level || data.level || "");
  const name = String(r.event || data.event || r.type || "");
  const skip = new Set(["ts", "at", "level", "event", "type", "service", "repo", "issue", "data", "workerId"]);
  const src = r.data ? data : r;
  const detail = Object.entries(src)
    .filter(([k, v]) => !skip.has(k) && v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join(" · ")
    .slice(0, 420);
  const tone = level === "error" ? "text-rose-300" : level === "warn" ? "text-amber-300" : "text-slate-300";
  return { at: clock(String(r.at || r.ts || "")), tone, text: `${name}${detail ? ` — ${detail}` : ""}` };
}

function TracePanel({ issue }: { issue: number }) {
  const [trace, setTrace] = useState<Trace | null>(null);
  const [error, setError] = useState("");
  const [source, setSource] = useState<"events" | "logs">("events");
  useEffect(() => {
    let live = true;
    fetch(`/api/issues/${issue}/trace`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => live && setTrace(d))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [issue]);
  if (error) return <p className="mt-2 text-[12px] text-rose-300">Could not load the trace: {error}</p>;
  if (!trace) return <p className="mt-2 text-[12px] text-slate-400">Loading the trace…</p>;
  // Both come oldest first; show the newest first.
  const rows = [...(source === "events" ? trace.events : trace.logs)].reverse().slice(0, 200).map(traceLine);
  const d = trace.diagnosis;
  return (
    <div className="mt-3 space-y-2">
      {d.facts.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-[12px] text-slate-300">
          {d.facts.map((f) => (
            <li key={f} className="break-words">
              {f}
            </li>
          ))}
        </ul>
      )}
      {d.lastProblem && (
        <p className="rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[12px] text-amber-100">
          Last warning or error ({clock(d.lastProblem.at)} UTC): <span className="font-mono">{d.lastProblem.event}</span>
          {d.lastProblem.detail ? ` — ${d.lastProblem.detail}` : ""}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Trace source">
        {(["events", "logs"] as const).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={source === s}
            onClick={() => setSource(s)}
            className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${source === s ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}
          >
            {s === "events" ? `Key events (${trace.events.length})` : `All log lines (${trace.logs.length})`}
          </button>
        ))}
        <a href={`/api/issues/${issue}/trace`} target="_blank" rel="noreferrer" className="ml-auto text-[11px] text-blue-300 hover:underline">
          Raw trace (JSON) ↗
        </a>
      </div>
      <div className="max-h-80 overflow-auto rounded-lg border border-white/[0.06] bg-black/25 p-2">
        {rows.length === 0 && <p className="text-[12px] text-slate-400">Nothing recorded yet.</p>}
        <ul className="space-y-0.5 font-mono text-[11px] leading-snug">
          {rows.map((r, i) => (
            <li key={`${r.at}-${i}`} className={`break-words ${r.tone}`}>
              <span className="text-slate-500">{r.at}</span> {r.text}
            </li>
          ))}
        </ul>
      </div>
      <p className="text-[11px] text-slate-500">Times are UTC, newest first.</p>
    </div>
  );
}

/** Every unfinished pipeline: what it is doing and, if nothing, why. Worst first; open a row for its full trace. */
export function PipelineHealth({ repoFull }: { repoFull: string }) {
  const [data, setData] = useState<Health | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<"all" | Diagnosis["state"]>("all");
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(() => {
    fetch("/api/pipelines/health")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const rows = (data?.pipelines || []).filter((p) => filter === "all" || p.state === filter);
  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-4 sm:p-5" aria-labelledby="health-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="health-title" className="text-lg font-semibold text-white">
          Pipeline health
        </h2>
        {data && (
          <span className="text-[12px] text-slate-400">
            {data.pipelines.length} unfinished · build slots {data.slots.used} of {data.slots.max} in use
          </span>
        )}
      </div>
      <p className="mt-1 text-[12px] text-slate-400">What each issue is doing and, if nothing, why. Worst first. Open one for everything recorded about it.</p>
      <TimeBreakdown />
      {data && data.pipelines.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by state">
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")} className={`rounded-full border px-3 py-1 text-[12px] font-semibold ${filter === "all" ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}>
            All <span className="tabular-nums opacity-80">{data.pipelines.length}</span>
          </button>
          {ORDER.filter((s) => data.counts[s]).map((s) => (
            <button key={s} type="button" aria-pressed={filter === s} onClick={() => setFilter(filter === s ? "all" : s)} className={`rounded-full border px-3 py-1 text-[12px] font-semibold ${filter === s ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}>
              {STATE[s].label} <span className="tabular-nums opacity-80">{data.counts[s]}</span>
            </button>
          ))}
        </div>
      )}
      {error && <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">Could not load pipeline health: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && data.pipelines.length === 0 && <p className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-5 text-center text-sm text-emerald-200">No unfinished pipelines.</p>}
      <ul className="mt-4 space-y-2">
        {rows.map((p) => {
          const s = STATE[p.state];
          const isOpen = open === p.issue;
          return (
            <li key={p.issue} className={`rounded-xl border border-l-2 border-y-white/[0.08] border-r-white/[0.08] ${s.edge} bg-surface-2 p-3 text-[12px]`}>
              <button type="button" className="block w-full text-left" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : p.issue)}>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${s.pill}`}>{s.label}</span>
                  <span className="min-w-0 flex-1 break-words text-[13px] font-semibold text-white">
                    <span className="font-mono text-slate-400">#{p.issue}</span> {p.title || "(no title recorded)"}
                  </span>
                  <span className="text-[11px] text-slate-500">
                    {p.stage.replace(/_/g, " ")}
                    {idle(p.idleMin) ? ` · ${idle(p.idleMin)}` : ""}
                  </span>
                </div>
                <p className="mt-1.5 break-words text-slate-200">{p.headline}</p>
                {p.waitingFor && (
                  <p className="mt-1 break-words text-slate-400">
                    <span className="font-semibold text-slate-300">Waiting for:</span> {p.waitingFor}
                  </p>
                )}
                {p.next && <p className="mt-1 break-words text-slate-400">{p.next}</p>}
              </button>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 text-[11px]">
                <button type="button" className="text-blue-300 hover:underline" onClick={() => setOpen(isOpen ? null : p.issue)}>
                  {isOpen ? "Hide the trace" : "Show the trace"}
                </button>
                <a href={`https://github.com/${repoFull}/issues/${p.issue}`} target="_blank" rel="noreferrer" className="text-blue-300 hover:underline">
                  Issue on GitHub ↗
                </a>
              </div>
              {isOpen && <TracePanel issue={p.issue} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
