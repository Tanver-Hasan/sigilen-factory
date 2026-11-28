import { useState } from "react";

interface TimelineEvent {
  at: string;
  kind: string;
  text: string;
}

const KIND_STYLE: Record<string, string> = {
  failure: "border-rose-500/40 text-rose-200",
  comment: "border-white/15 text-slate-300",
  attempt: "border-blue-500/40 text-blue-200",
  merged: "border-emerald-500/40 text-emerald-200",
  "log:warn": "border-amber-500/40 text-amber-200",
  "log:error": "border-rose-500/40 text-rose-200",
};

/** An issue's full history (attempts, failures, pipeline events, comments, merge), loaded on demand. */
export function Timeline({ issue }: { issue: number }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<TimelineEvent[] | null>(null);
  const [error, setError] = useState("");
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !events) {
      fetch(`/api/issues/${issue}/timeline`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => setEvents(d.events || []))
        .catch((e) => setError(e instanceof Error ? e.message : String(e)));
    }
  };
  return (
    <div>
      <button type="button" className="text-[11px] font-semibold text-blue-300 hover:underline" onClick={toggle} aria-expanded={open}>
        {open ? "Hide the timeline" : "Show the timeline"}
      </button>
      {open && (
        <div className="mt-1 max-h-72 overflow-auto rounded-lg border border-white/[0.06] bg-black/20 p-2">
          {error && <p className="text-[12px] text-rose-300">Could not load the timeline: {error}</p>}
          {!events && !error && <p className="text-[12px] text-slate-400">Loading…</p>}
          {events && events.length === 0 && <p className="text-[12px] text-slate-400">No history recorded yet.</p>}
          <ol className="space-y-1">
            {(events || []).map((e, i) => (
              <li key={`${e.at}-${i}`} className="flex gap-2 text-[11px]">
                <time className="shrink-0 font-mono text-slate-500" dateTime={e.at}>
                  {new Date(e.at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </time>
                <span className={`shrink-0 rounded border px-1 ${KIND_STYLE[e.kind] || "border-white/10 text-slate-400"}`}>{e.kind.replace("log:", "")}</span>
                <span className="text-slate-300">{e.text}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
