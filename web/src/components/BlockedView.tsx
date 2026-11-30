import { useEffect, useState } from "react";
import { MarkdownView } from "./MarkdownView";
import { Timeline } from "./Timeline";
import { ResearchNote, type ResearchFinding } from "./InboxCard";

/** Block reasons are the factory's GitHub comments (markdown): drop hidden markers before rendering them. */
function readableReason(reason: string): string {
  return String(reason || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

interface BlockedEntry {
  issue: number;
  title: string;
  pr: number | null;
  prUrl: string | null;
  reason: string;
  cause: string;
  rejections: string[];
  escalated: boolean;
  ageDays: number | null;
  tracked: boolean;
  research?: ResearchFinding | null;
  /** "waiting" or "running": the research agent has this issue; nothing is asked of the owner yet. */
  withResearch?: string | null;
}

type Action = "retry" | "requeue" | "close" | "defer" | "merge";

/**
 * Every blocked issue in one place, with its reason in full and all actions on the card: retry (with or without
 * instructions), return to the queue, merge anyway, discuss, defer or close. Filters by cause; bulk actions.
 */
export function BlockedView({
  repo,
  repoFull,
  onDiscuss,
  onShowCard,
  onOpenResearch,
  flash,
}: {
  repo: string;
  repoFull: string;
  onDiscuss: (issue: number) => void;
  onShowCard: (issue: number) => void;
  onOpenResearch?: () => void;
  flash: (message: string) => void;
}) {
  const [showResearch, setShowResearch] = useState(false);
  const [data, setData] = useState<{ total: number; causes: Record<string, number>; entries: BlockedEntry[] } | null>(null);
  const [error, setError] = useState("");
  const [cause, setCause] = useState("all");
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState<string>("");
  const [confirmClose, setConfirmClose] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/blocked")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = window.setInterval(load, 20_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [reloadKey]);

  const post = async (url: string, body: unknown) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.ok === false) throw new Error(d.error || (d.failed?.length ? `failed for ${d.failed.map((n: number) => `#${n}`).join(", ")}` : `HTTP ${res.status}`));
    return d;
  };
  const act = async (e: BlockedEntry, action: Action) => {
    const note = (drafts[e.issue] || "").trim();
    setBusy(`${e.issue}:${action}`);
    try {
      if (action === "defer") await post("/api/inbox/bulk", { repo, issues: [e.issue], action: "defer" });
      else if (action === "merge") await post(`/api/issues/${e.issue}/merge-anyway`, { repo, reason: note || "Accepted as is; open findings tracked in a follow-up issue." });
      else await post(`/api/inbox/${e.issue}/action`, { repo, action, instructions: note });
      flash(
        { retry: `#${e.issue} is being retried`, requeue: `#${e.issue} is back in the queue`, close: `#${e.issue} is closed`, defer: `#${e.issue} is deferred`, merge: `PR #${e.pr} merged` }[action]
      );
      setDrafts((d) => ({ ...d, [e.issue]: "" }));
      setReloadKey((k) => k + 1);
    } catch (err) {
      flash(`#${e.issue}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy("");
      setConfirmClose(null);
    }
  };
  const bulk = async (action: "approve" | "requeue" | "defer" | "close") => {
    setBusy(`bulk:${action}`);
    try {
      const issues = [...selected];
      if (action === "requeue") for (const n of issues) await post(`/api/inbox/${n}/action`, { repo, action: "requeue" });
      else await post("/api/inbox/bulk", { repo, issues, action });
      flash(`${issues.length} issue(s): ${action === "approve" ? "retried" : action === "requeue" ? "back in the queue" : action === "defer" ? "deferred" : "closed"}`);
      setSelected(new Set());
      setReloadKey((k) => k + 1);
    } catch (err) {
      flash(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy("");
    }
  };

  // Issues the research agent is handling are listed in the Research queue, not here: nothing is asked of you yet.
  const withResearch = (data?.entries || []).filter((e) => e.withResearch).length;
  const entries = (data?.entries || []).filter((e) => (showResearch || !e.withResearch) && (cause === "all" || e.cause === cause));
  const toggle = (set: Set<number>, n: number) => {
    const next = new Set(set);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    return next;
  };

  const oldest = Math.max(0, ...(data?.entries || []).map((e) => e.ageDays ?? 0));
  const allShown = entries.length > 0 && entries.every((e) => selected.has(e.issue));

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-4 sm:p-5" aria-labelledby="blocked-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="blocked-title" className="text-lg font-semibold text-white">
          Blocked
        </h2>
        {data && data.total > 0 && (
          <span className="text-[12px] text-slate-400">
            {data.total} issue{data.total === 1 ? "" : "s"}
            {oldest > 0 ? ` · oldest stopped ${oldest} day${oldest === 1 ? "" : "s"} ago` : ""}
          </span>
        )}
      </div>
      <p className="mt-1 text-[12px] text-slate-400">Work the factory stopped on, oldest first. Saved progress is kept when you retry or return an issue to the queue.</p>
      {withResearch > 0 && (
        <p className="mt-2 rounded-lg border border-violet-500/25 bg-violet-500/[0.06] px-3 py-2 text-[12px] text-violet-100">
          {withResearch} stopped issue{withResearch === 1 ? " is" : "s are"} with the research agent and {showResearch ? "shown below" : "not listed here"}: nothing is asked of you for {withResearch === 1 ? "it" : "them"} yet.{" "}
          {onOpenResearch && (
            <button type="button" className="font-semibold text-violet-200 underline hover:text-white" onClick={onOpenResearch}>
              Open the Research queue
            </button>
          )}{" "}
          <button type="button" className="text-violet-300 underline hover:text-white" onClick={() => setShowResearch((v) => !v)}>
            {showResearch ? "Hide them here" : "Show them here too"}
          </button>
        </p>
      )}
      {data && data.total > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by cause">
          {[["all", data.total] as const, ...Object.entries(data.causes)].map(([k, n]) => (
            <button
              key={k}
              type="button"
              aria-pressed={cause === k}
              onClick={() => setCause(cause === k ? "all" : k)}
              className={`rounded-full border px-3 py-1 text-[12px] font-semibold transition ${cause === k ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}
            >
              {k === "all" ? "All" : k} <span className="tabular-nums opacity-80">{n}</span>
            </button>
          ))}
          <span className="flex-1" />
          {entries.length > 1 && (
            <button
              type="button"
              className="text-[12px] text-blue-300 hover:underline"
              onClick={() =>
                setSelected((prev) => {
                  const next = new Set(prev);
                  for (const e of entries) allShown ? next.delete(e.issue) : next.add(e.issue);
                  return next;
                })
              }
            >
              {allShown ? "Clear selection" : `Select all ${entries.length}`}
            </button>
          )}
        </div>
      )}
      {error && <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">Could not load blocked issues: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && data.total === 0 && (
        <div className="mt-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-4 py-6 text-center">
          <div className="text-sm font-semibold text-emerald-200">Nothing is blocked</div>
          <div className="mt-1 text-[12px] text-slate-400">Every issue is either moving or waiting its turn.</div>
        </div>
      )}
      {selected.size > 0 && (
        <div className="sticky top-2 z-10 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-blue-500/40 bg-surface-2 px-3 py-2 text-[12px] shadow-lg" role="toolbar" aria-label="Actions for the selected issues">
          <span className="font-semibold text-slate-100">{selected.size} selected</span>
          <span className="flex-1" />
          <button type="button" className="btn btn-primary" disabled={Boolean(busy)} onClick={() => void bulk("approve")}>
            Retry
          </button>
          <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void bulk("requeue")}>
            Return to queue
          </button>
          <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void bulk("defer")}>
            Defer
          </button>
          <button type="button" className="btn btn-danger" disabled={Boolean(busy)} onClick={() => void bulk("close")}>
            Close
          </button>
          <button type="button" className="text-[12px] text-slate-400 hover:text-white" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}
      <ul className="mt-4 space-y-3">
        {entries.map((e) => {
          const reason = readableReason(e.reason);
          const long = reason.length > 320;
          const open = expanded.has(e.issue);
          const working = busy.startsWith(`${e.issue}:`);
          const draft = (drafts[e.issue] || "").trim();
          return (
            <li key={e.issue} className="rounded-xl border border-l-2 border-y-white/[0.08] border-l-rose-400/70 border-r-white/[0.08] bg-surface-2 p-3 text-[12px] sm:p-4">
              <div className="flex items-start gap-2.5">
                <input type="checkbox" aria-label={`Select #${e.issue}`} checked={selected.has(e.issue)} onChange={() => setSelected((s) => toggle(s, e.issue))} className="mt-1 h-4 w-4 shrink-0 accent-blue-500" />
                <div className="min-w-0 flex-1">
                  <a href={`https://github.com/${repoFull}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="block text-[13px] font-semibold leading-snug text-white hover:underline sm:text-sm">
                    <span className="font-mono text-slate-400">#{e.issue}</span> {e.title}
                  </a>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500">
                    <span className="rounded-full border border-rose-500/35 bg-rose-500/10 px-2 py-0.5 font-semibold text-rose-200">{e.cause}</span>
                    {typeof e.ageDays === "number" && <span className={e.ageDays >= 7 ? "font-semibold text-rose-300" : ""}>{e.ageDays === 0 ? "stopped today" : `stopped ${e.ageDays} day${e.ageDays === 1 ? "" : "s"} ago`}</span>}
                    {e.escalated && <span className="text-amber-300">strongest model already tried</span>}
                    {e.pr ? (
                      <a href={e.prUrl || `https://github.com/${repoFull}/pull/${e.pr}`} target="_blank" rel="noreferrer" className="font-mono text-emerald-300 hover:underline">
                        PR #{e.pr} ↗
                      </a>
                    ) : null}
                    {e.tracked && (
                      <button type="button" className="text-blue-300 hover:underline" onClick={() => onShowCard(e.issue)}>
                        Card in Build
                      </button>
                    )}
                    <button type="button" className="text-blue-300 hover:underline" onClick={() => onDiscuss(e.issue)} title="Talk it through with the research agent first">
                      Discuss
                    </button>
                  </div>
                </div>
              </div>

              <div className="mt-3 space-y-2">
                <ResearchNote research={e.research} />
                {reason && (
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Why it stopped</div>
                    <div className={`relative mt-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 ${long && !open ? "max-h-24 overflow-hidden" : ""}`}>
                      <MarkdownView text={reason} compact />
                      {long && !open && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-surface-2 to-transparent" />}
                    </div>
                    {long && (
                      <button type="button" className="mt-1 text-[11px] text-blue-300 hover:underline" onClick={() => setExpanded((s) => toggle(s, e.issue))}>
                        {open ? "Show less" : "Show the full reason"}
                      </button>
                    )}
                  </div>
                )}
                <details className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5">
                  <summary className="cursor-pointer text-[11px] font-semibold text-slate-400">
                    History{e.rejections.length > 0 ? ` · ${e.rejections.length} fix attempt${e.rejections.length === 1 ? "" : "s"} not pushed` : ""}
                  </summary>
                  {e.rejections.length > 0 && (
                    <ul className="mt-1.5 list-disc break-words pl-5 text-slate-300">
                      {e.rejections.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-2">
                    <Timeline issue={e.issue} />
                  </div>
                </details>
              </div>

              <label htmlFor={`blocked-note-${e.issue}`} className="mt-3 block text-[11px] text-slate-400">
                Instructions for the next attempt, or your reason (posted on the issue)
              </label>
              <textarea
                id={`blocked-note-${e.issue}`}
                rows={2}
                value={drafts[e.issue] || ""}
                onChange={(ev) => setDrafts((d) => ({ ...d, [e.issue]: ev.target.value }))}
                className="mt-1 w-full rounded-md border border-white/10 bg-surface-1 px-2 py-1.5 text-xs text-slate-100"
                placeholder={e.escalated ? "The strongest model already tried: say what to change or decide." : "Optional. A retry with instructions works better than a plain one."}
              />
              {e.research?.recommendation && !draft && (
                <button type="button" className="mt-1 text-[11px] text-violet-300 hover:underline" onClick={() => setDrafts((d) => ({ ...d, [e.issue]: e.research?.recommendation || "" }))}>
                  Use the research agent's recommendation
                </button>
              )}
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <button type="button" className="btn btn-primary flex-1 sm:flex-none" disabled={working || (e.escalated && !draft)} onClick={() => void act(e, "retry")} title={e.escalated && !draft ? "Add instructions: a plain retry already failed with the strongest model" : ""}>
                  {draft ? "Retry with instructions" : "Retry"}
                </button>
                <button type="button" className="btn flex-1 sm:flex-none" disabled={working} onClick={() => void act(e, "requeue")}>
                  Return to queue
                </button>
                <span className="hidden flex-1 sm:block" />
                {e.pr ? (
                  <button type="button" className="btn" disabled={working} onClick={() => void act(e, "merge")} title="Merge despite open review findings (branch protection still applies)">
                    Merge anyway
                  </button>
                ) : null}
                <button type="button" className="btn" disabled={working} onClick={() => void act(e, "defer")}>
                  Defer
                </button>
                <button type="button" className="btn btn-danger" disabled={working} onClick={() => (confirmClose === e.issue ? void act(e, "close") : setConfirmClose(e.issue))} onBlur={() => setConfirmClose(null)}>
                  {confirmClose === e.issue ? "Click again to close" : "Close"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
