import { SuggestedDecisions } from "./SuggestedDecisions";
import { useEffect, useState } from "react";
import { InboxCard } from "./InboxCard";

type Kind = "decision" | "blocked" | "ready" | "rules" | "coordinator" | "credentials" | "watchdog" | "self_test" | "papercut";

interface InboxEntry {
  kind: Kind;
  issue?: number;
  pr?: number | null;
  title?: string;
  detail: string;
  at?: string;
  ageDays?: number | null;
  stale?: boolean;
  research?: { action?: string; rootCause?: string; question?: string; recommendation?: string } | null;
}

type GroupId = "decision" | "blocked" | "ready" | "factory";

/** The four things this screen asks of the owner, in the order they matter. */
const GROUPS: Array<{ id: GroupId; label: string; help: string; chip: string; dot: string }> = [
  { id: "decision", label: "Decisions", help: "A question only you can answer. The research agent has already tried to settle it from the code.", chip: "border-amber-400/50 bg-amber-500/15 text-amber-100", dot: "bg-amber-400" },
  { id: "blocked", label: "Blocked", help: "Work the factory stopped on. Retry it with instructions, send it back to the queue, or close it.", chip: "border-rose-400/50 bg-rose-500/15 text-rose-100", dot: "bg-rose-400" },
  { id: "ready", label: "Ready to queue", help: "Checked against main and ready to build. Queue the ones you want done.", chip: "border-emerald-400/50 bg-emerald-500/15 text-emerald-100", dot: "bg-emerald-400" },
  { id: "factory", label: "Factory health", help: "Problems with the factory itself: logins, rules to approve, recurring environment faults.", chip: "border-sky-400/50 bg-sky-500/15 text-sky-100", dot: "bg-sky-400" },
];
const groupOf = (kind: Kind): GroupId => (kind === "decision" || kind === "blocked" || kind === "ready" ? kind : "factory");
const FACTORY_LABEL: Partial<Record<Kind, string>> = {
  rules: "Rules to approve",
  coordinator: "Question before building",
  credentials: "Login or token",
  watchdog: "Health alert",
  self_test: "Self-test failed",
  papercut: "Recurring factory problem",
};

/** Everything that needs the owner, in one place (the factory mostly waits on these). */
export function InboxView({
  repoFull,
  onOpen,
  onDiscuss,
  flash,
  focusIssue = null,
}: {
  focusIssue?: number | null;
  repoFull: string;
  onOpen: (view: "backlog" | "rules", issue?: number) => void;
  onDiscuss: (issue: number) => void;
  flash?: (message: string) => void;
}) {
  const [data, setData] = useState<{
    total: number;
    entries: InboxEntry[];
    parked?: { total: number; groups: Array<{ name: string; items: Array<{ issue: number; title: string; parkedBy: string }> }> };
  } | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<GroupId | "all">("all");
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const toggle = (n: number) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  const one = async (issue: number, action: "park" | "unpark") => {
    const res = await fetch("/api/inbox/bulk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: repoFull, issues: [issue], action }) });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    setReloadKey((k) => k + 1);
  };
  const bulk = async (action: "approve" | "defer" | "close" | "queue" | "park") => {
    setBulkBusy(true);
    try {
      const res = await fetch("/api/inbox/bulk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: repoFull, issues: [...selected], action }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) setError(d.error || `HTTP ${res.status}`);
      else if (d.failed?.length) setError(`Could not ${action}: ${d.failed.map((n: number) => `#${n}`).join(", ")}`);
      setSelected(new Set());
      setReloadKey((k) => k + 1);
    } finally {
      setBulkBusy(false);
    }
  };
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/inbox")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = window.setInterval(load, 15_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [reloadKey]);

  const entries = data?.entries ?? [];
  const byGroup = (id: GroupId) => entries.filter((e) => groupOf(e.kind) === id);
  const oldest = Math.max(0, ...entries.map((e) => e.ageDays ?? 0));
  // Sent here for one issue: show every group so its card is not hidden by a filter.
  useEffect(() => {
    if (focusIssue) setFilter("all");
  }, [focusIssue]);
  const focusMissing = Boolean(focusIssue && data && !entries.some((e) => e.issue === focusIssue));
  const visibleGroups = GROUPS.filter((g) => (filter === "all" || filter === g.id) && byGroup(g.id).length > 0);

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-4 sm:p-5" aria-labelledby="inbox-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="inbox-title" className="text-lg font-semibold text-white">
          Needs you
        </h2>
        {data && data.total > 0 && (
          <span className="text-[12px] text-slate-400">
            {data.total} item{data.total === 1 ? "" : "s"}
            {oldest > 0 ? ` · oldest has waited ${oldest} day${oldest === 1 ? "" : "s"}` : ""}
          </span>
        )}
      </div>
      <p className="mt-1 text-[12px] text-slate-400">The factory works on everything else by itself. What is here is waiting on you.</p>

      {data && data.total > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Show">
          <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")} className={`rounded-full border px-3 py-1 text-[12px] font-semibold transition ${filter === "all" ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}>
            All <span className="tabular-nums opacity-80">{data.total}</span>
          </button>
          {GROUPS.map((g) => {
            const n = byGroup(g.id).length;
            if (n === 0) return null;
            return (
              <button key={g.id} type="button" aria-pressed={filter === g.id} onClick={() => setFilter(filter === g.id ? "all" : g.id)} className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12px] font-semibold transition ${filter === g.id ? g.chip : "border-white/10 text-slate-300 hover:bg-white/5"}`}>
                <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${g.dot}`} />
                {g.label} <span className="tabular-nums opacity-80">{n}</span>
              </button>
            );
          })}
        </div>
      )}

      {focusMissing && (
        <p className="mt-3 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[12px] text-slate-300">
          #{focusIssue} is not waiting on you any more: the factory or the research agent is handling it.
        </p>
      )}
      {error && <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">Could not load: {error}</p>}
      {!data && !error && <p className="mt-4 text-[12px] text-slate-400">Loading…</p>}
      {data && data.total === 0 && (
        <div className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-6 text-center">
          <div className="text-sm font-semibold text-emerald-200">Nothing needs you right now</div>
          <div className="mt-1 text-[12px] text-slate-400">The factory is working through the queue on its own.</div>
        </div>
      )}

      {selected.size > 0 && (
        <div className="sticky top-2 z-10 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-blue-500/40 bg-surface-2 px-3 py-2 text-[12px] shadow-lg" role="toolbar" aria-label="Actions for the selected issues">
          <span className="font-semibold text-slate-100">{selected.size} selected</span>
          <span className="flex-1" />
          <button type="button" className="btn btn-primary" disabled={bulkBusy} onClick={() => void bulk("approve")}>
            Approve
          </button>
          <button type="button" className="btn" disabled={bulkBusy} onClick={() => void bulk("queue")}>
            Queue
          </button>
          <button type="button" className="btn" disabled={bulkBusy} onClick={() => void bulk("defer")}>
            Defer
          </button>
          <button type="button" className="btn" disabled={bulkBusy} onClick={() => void bulk("park")} title="Leave for later">
            Park
          </button>
          <button type="button" className="btn btn-danger" disabled={bulkBusy} onClick={() => void bulk("close")}>
            Close
          </button>
          <button type="button" className="text-[12px] text-slate-400 hover:text-white" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}

      {(filter === "all" || filter === "decision") && byGroup("decision").length > 1 && <SuggestedDecisions repoFull={repoFull} onChanged={() => setReloadKey((k) => k + 1)} />}

      {visibleGroups.map((g) => {
        const list = byGroup(g.id);
        const selectable = list.filter((e) => e.issue && g.id !== "factory").map((e) => e.issue as number);
        const allSelected = selectable.length > 0 && selectable.every((n) => selected.has(n));
        return (
          <div key={g.id} className="mt-5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-white/[0.06] pb-1.5">
              <h3 className="inline-flex items-center gap-2 text-sm font-semibold text-white">
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${g.dot}`} />
                {g.label}
                <span className="font-normal tabular-nums text-slate-500">{list.length}</span>
              </h3>
              {selectable.length > 1 && (
                <button
                  type="button"
                  className="text-[12px] text-blue-300 hover:underline"
                  onClick={() =>
                    setSelected((prev) => {
                      const next = new Set(prev);
                      for (const n of selectable) allSelected ? next.delete(n) : next.add(n);
                      return next;
                    })
                  }
                >
                  {allSelected ? "Clear selection" : `Select all ${selectable.length}`}
                </button>
              )}
            </div>
            <p className="mt-1.5 text-[12px] text-slate-500">{g.help}</p>
            <ul className="mt-2.5 space-y-2">
              {list.map((e, i) =>
                e.issue && g.id !== "factory" ? (
                  <InboxCard
                    key={`${e.kind}-${e.issue}`}
                    focused={focusIssue === e.issue}
                    entry={{ ...e, issue: e.issue }}
                    repoFull={repoFull}
                    selected={selected.has(e.issue)}
                    onToggleSelect={() => toggle(e.issue as number)}
                    onDiscuss={onDiscuss}
                    onShowCard={(n) => onOpen("backlog", n)}
                    onDone={(message) => {
                      flash?.(message);
                      setReloadKey((k) => k + 1);
                    }}
                  />
                ) : (
                  <li key={`${e.kind}-${i}`} className="flex flex-wrap items-start gap-x-3 gap-y-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px]">
                    <div className="min-w-0 flex-1">
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-sky-300">{FACTORY_LABEL[e.kind] || e.kind}</div>
                      <p className="mt-0.5 whitespace-pre-line break-words text-slate-200">{e.detail}</p>
                    </div>
                    {e.kind === "rules" && (
                      <button type="button" className="btn" onClick={() => onOpen("rules")}>
                        Open Rules
                      </button>
                    )}
                    {e.kind === "self_test" && (
                      <button type="button" className="btn" onClick={() => void fetch("/api/self-test", { method: "POST" }).then(() => setReloadKey((k) => k + 1))}>
                        Run again
                      </button>
                    )}
                  </li>
                )
              )}
            </ul>
          </div>
        );
      })}

      {(data?.parked?.total ?? 0) > 0 && (
        <details className="mt-6 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
          <summary className="cursor-pointer text-[12px] font-semibold text-slate-300">
            Parked for later ({data!.parked!.total}) <span className="font-normal text-slate-500">· not counted and not asked about until you bring them back</span>
          </summary>
          {data!.parked!.groups.map((g) => (
            <div key={g.name} className="mt-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                {g.name} ({g.items.length})
              </div>
              <ul className="mt-1 divide-y divide-white/[0.05]">
                {g.items.map((p) => (
                  <li key={p.issue} className="flex items-center gap-2 py-1.5 text-[12px]">
                    <a href={`https://github.com/${repoFull}/issues/${p.issue}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate text-slate-200 hover:underline">
                      #{p.issue} {p.title}
                    </a>
                    <button type="button" className="btn shrink-0" onClick={() => void one(p.issue, "unpark")} title="Treat as current work again">
                      Bring back
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
