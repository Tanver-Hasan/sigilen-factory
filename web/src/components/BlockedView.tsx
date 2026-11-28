import { useEffect, useState } from "react";
import { MarkdownView } from "./MarkdownView";
import { Timeline } from "./Timeline";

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
  flash,
}: {
  repo: string;
  repoFull: string;
  onDiscuss: (issue: number) => void;
  onShowCard: (issue: number) => void;
  flash: (message: string) => void;
}) {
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

  const entries = (data?.entries || []).filter((e) => cause === "all" || e.cause === cause);
  const toggle = (set: Set<number>, n: number) => {
    const next = new Set(set);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    return next;
  };

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-5" aria-labelledby="blocked-title">
      <h2 id="blocked-title" className="text-base font-semibold text-white">
        Blocked{data ? ` (${data.total})` : ""}
      </h2>
      <p className="mt-1 text-[12px] text-slate-400">
        Why each issue stopped, what the fixer tried, and every action on the card. Oldest first. Saved progress is kept when you retry or return an issue to the queue.
      </p>
      {data && data.total > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Filter by cause">
          {[["all", data.total] as const, ...Object.entries(data.causes)].map(([k, n]) => (
            <button
              key={k}
              type="button"
              aria-pressed={cause === k}
              onClick={() => setCause(k)}
              className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${cause === k ? "border-blue-400/60 bg-blue-500/20 text-blue-100" : "border-white/10 text-slate-300 hover:bg-white/5"}`}
            >
              {k === "all" ? "All" : k} ({n})
            </button>
          ))}
        </div>
      )}
      {error && <p className="mt-3 text-[12px] text-rose-300">Could not load blocked issues: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && data.total === 0 && <p className="mt-3 text-[12px] text-emerald-300">Nothing is blocked.</p>}
      {selected.size > 0 && (
        <div className="sticky top-2 z-10 mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-blue-500/30 bg-surface-2 px-3 py-2 text-[12px]" role="toolbar" aria-label="Bulk actions">
          <span className="font-semibold text-slate-200">{selected.size} selected</span>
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
          <button type="button" className="btn" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}
      <ul className="mt-3 space-y-3">
        {entries.map((e) => {
          const long = e.reason.length > 420;
          const open = expanded.has(e.issue);
          const working = busy.startsWith(`${e.issue}:`);
          return (
            <li key={e.issue} className="rounded-xl border border-white/[0.08] bg-surface-2 p-4 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                <input type="checkbox" aria-label={`Select #${e.issue}`} checked={selected.has(e.issue)} onChange={() => setSelected((s) => toggle(s, e.issue))} className="h-3.5 w-3.5 accent-blue-500" />
                <a href={`https://github.com/${repoFull}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="text-sm font-semibold text-white hover:underline">
                  #{e.issue} {e.title}
                </a>
                {e.pr ? (
                  <a href={e.prUrl || `https://github.com/${repoFull}/pull/${e.pr}`} target="_blank" rel="noreferrer" className="rounded-md border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-200 hover:underline">
                    PR #{e.pr} ↗
                  </a>
                ) : null}
                <span className="rounded border border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-rose-200">{e.cause}</span>
                {typeof e.ageDays === "number" && <span className={`text-[11px] ${e.ageDays >= 7 ? "font-semibold text-rose-300" : "text-slate-500"}`}>{e.ageDays === 0 ? "today" : `${e.ageDays} day${e.ageDays === 1 ? "" : "s"}`}</span>}
                <span className="flex-1" />
                {e.tracked && (
                  <button type="button" className="btn" onClick={() => onShowCard(e.issue)}>
                    Card in Build
                  </button>
                )}
                <button type="button" className="btn" onClick={() => onDiscuss(e.issue)} title="Talk it through with the research agent first">
                  Discuss
                </button>
              </div>
              <div className={`relative mt-2 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 ${long && !open ? "max-h-28 overflow-hidden" : ""}`}>
                <MarkdownView text={readableReason(e.reason)} compact />
                {long && !open && <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-surface-2 to-transparent" />}
              </div>
              {long && (
                <button type="button" className="mt-1 text-[11px] text-blue-300 hover:underline" onClick={() => setExpanded((s) => toggle(s, e.issue))}>
                  {open ? "Show less" : "Show the full reason"}
                </button>
              )}
              {e.rejections.length > 0 && (
                <div className="mt-2">
                  <div className="text-[11px] font-semibold text-slate-400">Why the last fix attempts were not pushed</div>
                  <ul className="mt-0.5 list-disc pl-5 text-slate-300">
                    {e.rejections.map((r) => (
                      <li key={r}>{r}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="mt-2">
                <Timeline issue={e.issue} />
              </div>
              <label htmlFor={`blocked-note-${e.issue}`} className="mt-3 block text-[11px] text-slate-400">
                Instructions for the fixer, or your reason (posted on the issue)
              </label>
              <textarea
                id={`blocked-note-${e.issue}`}
                rows={2}
                value={drafts[e.issue] || ""}
                onChange={(ev) => setDrafts((d) => ({ ...d, [e.issue]: ev.target.value }))}
                className="mt-1 w-full rounded-md border border-white/10 bg-surface-1 px-2 py-1.5 text-xs text-slate-100"
                placeholder={e.escalated ? "The strongest model already tried: say what to change or decide." : "Optional for a plain retry; a retry with instructions works better."}
              />
              <div className="mt-2 flex flex-wrap justify-end gap-2">
                <button type="button" className="btn btn-primary" disabled={working || (e.escalated && !(drafts[e.issue] || "").trim())} onClick={() => void act(e, "retry")} title={e.escalated && !(drafts[e.issue] || "").trim() ? "Add instructions: a plain retry already failed with the strongest model" : ""}>
                  {(drafts[e.issue] || "").trim() ? "Retry with instructions" : "Retry"}
                </button>
                <button type="button" className="btn" disabled={working} onClick={() => void act(e, "requeue")}>
                  Return to queue
                </button>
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
