import { SuggestedDecisions } from "./SuggestedDecisions";
import { useEffect, useState } from "react";
import { InboxCard } from "./InboxCard";

interface InboxEntry {
  kind: "decision" | "blocked" | "ready" | "rules" | "coordinator" | "credentials" | "watchdog" | "self_test";
  issue?: number;
  pr?: number | null;
  title?: string;
  detail: string;
  at?: string;
  ageDays?: number | null;
  stale?: boolean;
}

const KIND_LABEL: Record<InboxEntry["kind"], string> = {
  decision: "Decision needed",
  blocked: "Blocked",
  ready: "Ready to queue",
  rules: "Rules to approve",
  coordinator: "Questions before building",
  credentials: "Login or token",
  watchdog: "Factory health",
  self_test: "Self-test failed",
};

/** Everything that needs the owner, in one place (the factory mostly waits on these). */
export function InboxView({
  repoFull,
  onOpen,
  onDiscuss,
  flash,
}: {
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

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-5" aria-labelledby="inbox-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="inbox-title" className="text-base font-semibold text-white">
          Needs you{data ? ` (${data.total})` : ""}
        </h2>
        <button type="button" className="btn" onClick={() => void fetch("/api/self-test", { method: "POST" })}>
          Run self-test
        </button>
      </div>
      <SuggestedDecisions repoFull={repoFull} onChanged={() => setReloadKey((k) => k + 1)} />
      <p className="mt-1 text-[12px] text-slate-400">
        Decisions, blocked work, issues ready to queue, approvals and factory health in one list, oldest first. Select several to act on them at
        once. A daily digest goes to your alert channel.
      </p>
      {error && <p className="mt-3 text-[12px] text-rose-300">Could not load the inbox: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && data.total === 0 && <p className="mt-3 text-[12px] text-emerald-300">Nothing needs you right now.</p>}
      {selected.size > 0 && (
        <div className="sticky top-2 z-10 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-blue-500/30 bg-surface-2 px-3 py-2 text-[12px]" role="toolbar" aria-label="Bulk actions">
          <span className="font-semibold text-slate-200">{selected.size} selected</span>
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
          <button type="button" className="btn" disabled={bulkBusy} onClick={() => void bulk("park")} title="Leave for later (adds horizon:later)">
            Park
          </button>
          <button type="button" className="btn btn-danger" disabled={bulkBusy} onClick={() => void bulk("close")}>
            Close
          </button>
          <button type="button" className="btn" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}
      <ul className="mt-3 space-y-2">
        {data?.entries.map((e, i) =>
          e.issue && ["decision", "blocked", "ready"].includes(e.kind) ? (
            <InboxCard
              key={`${e.kind}-${e.issue}`}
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
          <li key={`${e.kind}-${e.issue ?? i}`} className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              {e.issue && ["decision", "blocked", "ready"].includes(e.kind) ? (
                <input
                  type="checkbox"
                  aria-label={`Select #${e.issue}`}
                  checked={selected.has(e.issue)}
                  onChange={() => toggle(e.issue as number)}
                  className="h-3.5 w-3.5 accent-blue-500"
                />
              ) : null}
              <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">{KIND_LABEL[e.kind] || e.kind}</span>
              {typeof e.ageDays === "number" && (
                <span className={`text-[11px] ${e.stale ? "font-semibold text-rose-300" : "text-slate-500"}`}>
                  {e.ageDays === 0 ? "today" : `waiting ${e.ageDays} day${e.ageDays === 1 ? "" : "s"}`}
                </span>
              )}
              {e.issue ? (
                <a href={`https://github.com/${repoFull}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="font-semibold text-white hover:underline">
                  #{e.issue} {e.title}
                </a>
              ) : null}
              {e.pr ? (
                <a href={`https://github.com/${repoFull}/pull/${e.pr}`} target="_blank" rel="noreferrer" className="font-mono text-[11px] text-emerald-200 hover:underline">
                  PR #{e.pr} ↗
                </a>
              ) : null}
              {(e.kind === "decision" || e.kind === "blocked") && e.issue ? (
                <span className="ml-auto flex gap-2">
                  <button type="button" className="btn btn-primary" onClick={() => onDiscuss(e.issue as number)} title="Discuss with the research agent, then retry, return to the queue, close or redesign">
                    Discuss
                  </button>
                  <button type="button" className="btn" onClick={() => onOpen("backlog", e.issue)} title="Jump to this issue's card in Build (retry, merge anyway, defer, close)">
                    Show card in Build
                  </button>
                </span>
              ) : null}
              {e.kind === "decision" && e.issue ? (
                <button type="button" className="btn" onClick={() => void one(e.issue as number, "park")} title="Leave for later (adds horizon:later)">
                  Park
                </button>
              ) : null}
              {e.kind === "rules" && (
                <button type="button" className="btn ml-auto" onClick={() => onOpen("rules")}>
                  Open Rules
                </button>
              )}
            </div>
            <p className="mt-1 whitespace-pre-line text-slate-300">{e.detail}</p>
          </li>
        ))}
      </ul>
      {(data?.parked?.total ?? 0) > 0 && (
        <details className="mt-4 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
          <summary className="cursor-pointer text-[12px] font-semibold text-slate-300">
            Parked for later ({data!.parked!.total}): not counted, not queued, not asked about until you bring them back or their milestone is done
          </summary>
          {data!.parked!.groups.map((g) => (
            <div key={g.name} className="mt-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                {g.name} ({g.items.length})
              </div>
              <ul className="mt-1 space-y-1">
                {g.items.map((p) => (
                  <li key={p.issue} className="flex flex-wrap items-center gap-2 text-[12px]">
                    <a href={`https://github.com/${repoFull}/issues/${p.issue}`} target="_blank" rel="noreferrer" className="text-slate-200 hover:underline">
                      #{p.issue} {p.title}
                    </a>
                    <span className="text-[11px] text-slate-500">({p.parkedBy})</span>
                    <button type="button" className="btn ml-auto" onClick={() => void one(p.issue, "unpark")} title="Treat as current work (adds unparked)">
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
