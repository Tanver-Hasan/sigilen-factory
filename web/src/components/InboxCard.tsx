import { useState, useEffect } from "react";
import { Timeline } from "./Timeline";

export interface InboxCardEntry {
  kind: string;
  issue: number;
  pr?: number | null;
  title?: string;
  detail: string;
  ageDays?: number | null;
  stale?: boolean;
  research?: ResearchFinding | null;
}

export interface ResearchFinding {
  action?: string;
  rootCause?: string;
  question?: string;
  recommendation?: string;
  at?: string | null;
}

const RESEARCH_VERDICT: Record<string, string> = {
  retry_with_plan: "Retried with a new plan",
  rerun_ci: "Re-ran the checks",
  wait_for: "Other work has to land first",
  factory_problem: "The factory is at fault, not the code",
  needs_owner: "Only you can decide this",
  research_failed: "Research could not finish",
};

/** What the research agent concluded about a stopped issue: shown first, because it is the shortest way in. */
export function ResearchNote({ research }: { research?: ResearchFinding | null }) {
  if (!research || !(research.rootCause || research.question || research.recommendation)) return null;
  return (
    <div className="rounded-lg border border-violet-500/25 bg-violet-500/[0.06] p-2.5 text-[12px]">
      <div className="flex flex-wrap items-baseline gap-x-2 text-[11px]">
        <span className="font-semibold uppercase tracking-wide text-violet-200">Research agent</span>
        {research.action && <span className="text-violet-100/80">{RESEARCH_VERDICT[research.action] || research.action.replace(/_/g, " ")}</span>}
      </div>
      {research.rootCause && <p className="mt-1 break-words text-slate-200">{research.rootCause}</p>}
      {research.question && (
        <p className="mt-1.5 break-words text-amber-100">
          <span className="font-semibold">Question for you: </span>
          {research.question}
        </p>
      )}
      {research.recommendation && (
        <p className="mt-1.5 break-words text-slate-300">
          <span className="font-semibold text-slate-200">It recommends: </span>
          {research.recommendation}
        </p>
      )}
    </div>
  );
}

const KIND_TONE: Record<string, string> = {
  decision: "border-l-amber-400/70",
  blocked: "border-l-rose-400/70",
  ready: "border-l-emerald-400/70",
};

interface IssueContext {
  title: string;
  labels: string[];
  body: string;
  comments: Array<{ author: string; at: string; body: string }>;
  stage: string | null;
  reason: string;
  rejections: string[];
  findings: Array<{ where: string; text: string }>;
}

interface Suggestion {
  summary: string;
  recommendation: string;
  reason: string;
  suggestedInstructions: string;
  questions: string[];
  cached?: boolean;
}

const REC_LABEL: Record<string, string> = {
  approve: "Approve",
  retry: "Retry",
  defer: "Defer",
  park: "Park for later",
  close: "Close",
  redesign: "Redesign",
  discuss: "Discuss first",
};

/**
 * One item in "Needs you": open it to see the context, ask the AI for a summary and a suggestion, write your
 * decision, and act (approve & queue, approve & run now, defer, park, close, discuss, or jump to its Build card).
 */
export function InboxCard({
  entry,
  repoFull,
  selected,
  onToggleSelect,
  onDone,
  onDiscuss,
  onShowCard,
  focused = false,
}: {
  focused?: boolean;
  entry: InboxCardEntry;
  repoFull: string;
  selected: boolean;
  onToggleSelect: () => void;
  onDone: (message: string) => void;
  onDiscuss: (issue: number) => void;
  onShowCard: (issue: number) => void;
}) {
  const repoKey = repoFull.split("/").pop() || repoFull;
  const [open, setOpen] = useState(false);
  const [ctx, setCtx] = useState<IssueContext | null>(null);
  const [ctxError, setCtxError] = useState("");
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [suggestError, setSuggestError] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [showBody, setShowBody] = useState(false);

  // Arrived here from another page for this issue: open it, load its context, and bring it into view.
  useEffect(() => {
    if (!focused) return;
    if (!open) toggle();
    document.getElementById(`inbox-${entry.issue}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focused]);
  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !ctx) {
      fetch(`/api/inbox/${entry.issue}/context`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then(setCtx)
        .catch((e) => setCtxError(e instanceof Error ? e.message : String(e)));
    }
  };
  const suggest = async (refresh = false) => {
    setSuggesting(true);
    setSuggestError("");
    try {
      const res = await fetch(`/api/inbox/${entry.issue}/suggest`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refresh }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setSuggestion(d);
    } catch (e) {
      setSuggestError(e instanceof Error ? e.message : String(e));
    } finally {
      setSuggesting(false);
    }
  };
  const post = async (url: string, body: unknown) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.ok === false) throw new Error(d.error || (d.failed?.length ? "the action failed" : `HTTP ${res.status}`));
    return d;
  };
  const act = async (action: "approve" | "run" | "queue" | "defer" | "park" | "close") => {
    setBusy(action);
    try {
      const comment = note.trim();
      if (action === "approve" || action === "run") await post(`/api/issues/${entry.issue}/approve`, { repo: repoKey, comment: comment || "Approved to proceed.", triggerRun: action === "run" });
      else if (action === "close") await post(`/api/issues/${entry.issue}/close`, { repo: repoKey, comment, runNext: false });
      else await post("/api/inbox/bulk", { repo: repoFull, issues: [entry.issue], action, comment });
      onDone(
        {
          approve: `#${entry.issue} approved and queued`,
          run: `#${entry.issue} approved; starting now`,
          queue: `#${entry.issue} queued`,
          defer: `#${entry.issue} deferred`,
          park: `#${entry.issue} parked for later`,
          close: `#${entry.issue} closed`,
        }[action]
      );
    } catch (e) {
      onDone(`#${entry.issue}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy("");
      setConfirmClose(false);
    }
  };

  const isReady = entry.kind === "ready";
  return (
    <li id={`inbox-${entry.issue}`} className={`scroll-mt-24 rounded-xl border border-l-2 bg-white/[0.02] text-[12px] transition-colors ${KIND_TONE[entry.kind] || ""} ${open ? "border-y-blue-500/30 border-r-blue-500/30" : "border-y-white/[0.07] border-r-white/[0.07]"} ${focused ? "ring-2 ring-amber-400/80" : ""}`}>
      <div className="flex items-start gap-2.5 px-3 py-2.5">
        <input type="checkbox" aria-label={`Select #${entry.issue}`} checked={selected} onChange={onToggleSelect} className="mt-1 h-4 w-4 shrink-0 accent-blue-500" />
        <div className="min-w-0 flex-1">
          <button type="button" onClick={toggle} aria-expanded={open} className="block w-full text-left text-[13px] font-semibold leading-snug text-white hover:underline">
            <span className="font-mono text-slate-400">#{entry.issue}</span> {entry.title}
          </button>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
            {typeof entry.ageDays === "number" && <span className={entry.stale ? "font-semibold text-rose-300" : ""}>{entry.ageDays === 0 ? "since today" : `waiting ${entry.ageDays} day${entry.ageDays === 1 ? "" : "s"}`}</span>}
            <a href={`https://github.com/${repoFull}/issues/${entry.issue}`} target="_blank" rel="noreferrer" className="hover:text-slate-200 hover:underline">
              Issue ↗
            </a>
            {entry.pr ? (
              <a href={`https://github.com/${repoFull}/pull/${entry.pr}`} target="_blank" rel="noreferrer" className="font-mono text-emerald-300 hover:underline">
                PR #{entry.pr} ↗
              </a>
            ) : null}
            {!open && entry.research?.action && <span className="text-violet-300">Research: {(RESEARCH_VERDICT[entry.research.action] || entry.research.action.replace(/_/g, " ")).toLowerCase()}</span>}
          </div>
          {!open && <p className="mt-1.5 line-clamp-2 break-words text-slate-400">{entry.research?.question || entry.research?.rootCause || entry.detail}</p>}
        </div>
        <button type="button" className={`btn shrink-0 ${open ? "" : "btn-primary"}`} onClick={toggle} aria-expanded={open}>
          {open ? "Close" : isReady ? "Review" : entry.kind === "blocked" ? "Unblock" : "Decide"}
        </button>
      </div>
      {open && (
        <div className="space-y-3 border-t border-white/[0.06] px-3 py-3">
          <ResearchNote research={entry.research} />
          {/* Context */}
          {ctxError && <p className="text-rose-300">Could not load the issue: {ctxError}</p>}
          {!ctx && !ctxError && <p className="text-slate-400">Loading the issue…</p>}
          {ctx && (
            <div className="space-y-2">
              {ctx.labels.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {ctx.labels.map((l) => (
                    <span key={l} className="rounded-full border border-white/10 px-2 py-0.5 text-[11px] text-slate-300">
                      {l}
                    </span>
                  ))}
                </div>
              )}
              {(ctx.reason || entry.detail) && <div className="whitespace-pre-line rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-slate-300">{ctx.reason || entry.detail}</div>}
              {ctx.rejections.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-slate-400">Why the last fix attempts were not pushed</div>
                  <ul className="list-disc pl-5 text-slate-300">{ctx.rejections.map((r) => <li key={r}>{r}</li>)}</ul>
                </div>
              )}
              {ctx.findings.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-slate-400">Open review findings</div>
                  <ul className="list-disc pl-5 text-slate-300">{ctx.findings.map((f) => <li key={f.where + f.text.slice(0, 20)}><code className="text-[11px]">{f.where}</code> {f.text}</li>)}</ul>
                </div>
              )}
              {ctx.body && (
                <div>
                  <button type="button" className="text-[11px] font-semibold text-blue-300 hover:underline" onClick={() => setShowBody((s) => !s)}>
                    {showBody ? "Hide the description" : "Show the description"}
                  </button>
                  {showBody && <div className="mt-1 max-h-72 overflow-auto whitespace-pre-line rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-slate-300">{ctx.body}</div>}
                </div>
              )}
              {ctx.comments.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-slate-400">Latest comments</div>
                  <ul className="space-y-1.5">
                    {ctx.comments.map((cm) => (
                      <li key={cm.at + cm.body.slice(0, 16)} className="rounded-lg border border-white/[0.05] bg-white/[0.02] p-2">
                        <div className="text-[11px] text-slate-500">
                          {cm.author} · {cm.at.slice(0, 10)}
                        </div>
                        <div className="line-clamp-4 whitespace-pre-line text-slate-300">{cm.body}</div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <Timeline issue={entry.issue} />

          {/* AI help */}
          <div className="rounded-lg border border-violet-500/25 bg-violet-500/[0.05] p-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold text-violet-200">AI help</span>
              <button type="button" className="btn" disabled={suggesting} onClick={() => void suggest(Boolean(suggestion))}>
                {suggesting ? "Reading the issue…" : suggestion ? "Ask again" : "Summarize & suggest"}
              </button>
              <button type="button" className="btn" onClick={() => onDiscuss(entry.issue)} title="Open a Research & Plan conversation about this issue">
                Discuss in Research & Plan
              </button>
              {suggestion?.cached && <span className="text-[11px] text-slate-500">(from the last 30 minutes)</span>}
            </div>
            {suggestError && <p className="mt-2 text-rose-300">{suggestError}</p>}
            {suggestion && (
              <div className="mt-2 space-y-1.5 text-slate-200">
                <p>{suggestion.summary}</p>
                <p>
                  <span className="mr-1.5 rounded border border-violet-400/40 bg-violet-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-violet-100">
                    Suggests: {REC_LABEL[suggestion.recommendation] || suggestion.recommendation}
                  </span>
                  <span className="text-slate-300">{suggestion.reason}</span>
                </p>
                {suggestion.questions.length > 0 && (
                  <ul className="list-disc pl-5 text-slate-300">
                    {suggestion.questions.map((q) => (
                      <li key={q}>{q}</li>
                    ))}
                  </ul>
                )}
                {suggestion.suggestedInstructions && (
                  <div className="rounded-md border border-white/[0.06] bg-black/20 p-2">
                    <div className="text-[11px] text-slate-500">Suggested instructions</div>
                    <div className="whitespace-pre-line text-slate-300">{suggestion.suggestedInstructions}</div>
                    <button type="button" className="btn mt-1.5" onClick={() => setNote(suggestion.suggestedInstructions)}>
                      Use as my decision
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Decision */}
          <div>
            <label htmlFor={`decision-note-${entry.issue}`} className="text-[11px] text-slate-400">
              Your decision or comment (posted on the issue; used as instructions when approving)
            </label>
            <textarea
              id={`decision-note-${entry.issue}`}
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Approved: keep the existing schema; add a regression test for tenant isolation."
              className="mt-1 w-full rounded-md border border-white/10 bg-surface-2 px-2 py-1.5 text-xs text-slate-100"
            />
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {isReady ? (
                <button type="button" className="btn btn-primary" disabled={Boolean(busy)} onClick={() => void act("queue")}>
                  {busy === "queue" ? "Queueing…" : "Queue"}
                </button>
              ) : (
                <>
                  <button type="button" className="btn btn-primary" disabled={Boolean(busy)} onClick={() => void act("approve")}>
                    {busy === "approve" ? "Approving…" : note.trim() ? "Approve with comment & queue" : "Approve & queue"}
                  </button>
                  <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void act("run")}>
                    {busy === "run" ? "Starting…" : "Approve & run now"}
                  </button>
                </>
              )}
              <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void act("defer")}>
                Defer
              </button>
              <button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void act("park")} title="Leave for later (adds horizon:later)">
                Park
              </button>
              <span className="flex-1" />
              <button type="button" className="btn" onClick={() => onShowCard(entry.issue)}>
                Card in Build
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={Boolean(busy)}
                onClick={() => (confirmClose ? void act("close") : setConfirmClose(true))}
                onBlur={() => setConfirmClose(false)}
              >
                {busy === "close" ? "Closing…" : confirmClose ? "Click again to close" : "Close issue"}
              </button>
            </div>
          </div>
        </div>
      )}
    </li>
  );
}
