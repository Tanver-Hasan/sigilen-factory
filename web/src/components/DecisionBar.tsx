import { useState } from "react";

export interface LinkedIssue {
  number: number;
  prNumber?: number | null;
  title?: string;
  redesign?: boolean;
}

type Action = "retry" | "requeue" | "close" | "redesign";

/**
 * Shown on a Research & Plan conversation started from "Needs you": act on what you and the research agent
 * concluded. Retry with instructions, return to the queue, close, or redesign (the published plan replaces it).
 */
export function DecisionBar({
  issue,
  repo,
  repoFull,
  lastAnswer,
  onDone,
  onAskDraft,
}: {
  issue: LinkedIssue;
  repo: string;
  repoFull: string;
  lastAnswer: string;
  onDone: (message: string) => void;
  onAskDraft: () => void;
}) {
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState<Action | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState("");

  const act = async (action: Action) => {
    setBusy(action);
    setError("");
    try {
      const res = await fetch(`/api/inbox/${issue.number}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo, action, instructions }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      onDone(data.message || "Done");
      if (action === "redesign") onAskDraft();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
      setConfirmClose(false);
    }
  };

  return (
    <section aria-label={`Decide what to do with issue ${issue.number}`} className="panel-surface rounded-2xl border border-amber-500/25 p-3.5">
      <div className="flex flex-wrap items-center gap-2 text-[12px]">
        <span className="font-semibold text-amber-100">Deciding</span>
        <a href={`https://github.com/${repoFull}/issues/${issue.number}`} target="_blank" rel="noreferrer" className="font-semibold text-white hover:underline">
          #{issue.number} {issue.title}
        </a>
        {issue.prNumber ? (
          <a href={`https://github.com/${repoFull}/pull/${issue.prNumber}`} target="_blank" rel="noreferrer" className="font-mono text-[11px] text-emerald-200 hover:underline">
            PR #{issue.prNumber} ↗
          </a>
        ) : null}
        {issue.redesign && <span className="rounded border border-blue-500/35 px-1.5 py-0.5 text-[11px] text-blue-200">redesign in progress: publish the new plan to replace it</span>}
      </div>
      <label htmlFor={`decision-${issue.number}`} className="mt-2 block text-[11px] text-slate-400">
        Instructions or reason (posted on the issue; used as the fixer's instructions on retry)
      </label>
      <textarea
        id={`decision-${issue.number}`}
        value={instructions}
        onChange={(e) => setInstructions(e.target.value)}
        rows={3}
        className="mt-1 w-full rounded-md border border-white/10 bg-surface-2 px-2 py-1.5 text-xs text-slate-100"
        placeholder="Discuss below with the research agent, then write or paste the decision here."
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" className="btn" disabled={!lastAnswer} onClick={() => setInstructions(lastAnswer.slice(0, 4000))}>
          Use the agent's last answer
        </button>
        <span className="flex-1" />
        <button type="button" className="btn btn-primary" disabled={busy !== null || !instructions.trim()} onClick={() => void act("retry")}>
          {busy === "retry" ? "Retrying…" : "Retry with instructions"}
        </button>
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void act("requeue")}>
          {busy === "requeue" ? "Returning…" : "Return to queue"}
        </button>
        <button type="button" className="btn" disabled={busy !== null} onClick={() => void act("redesign")}>
          {busy === "redesign" ? "Starting…" : "Redesign"}
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy !== null}
          onClick={() => (confirmClose ? void act("close") : setConfirmClose(true))}
          onBlur={() => setConfirmClose(false)}
        >
          {busy === "close" ? "Closing…" : confirmClose ? "Click again to close" : "Close issue"}
        </button>
      </div>
      {error && <p className="mt-2 text-[12px] text-rose-300">{error}</p>}
    </section>
  );
}
