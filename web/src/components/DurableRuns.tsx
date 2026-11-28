import { useEffect, useState } from "react";

type Run = { id: string; workflow: string; status: string; createdAt: string; updatedAt: string };
const LABEL: Record<string, string> = { issuePipelineWorkflow: "Issue pipeline", afterMergeWorkflow: "After merge", ownerDecisionWorkflow: "Waiting for your decision" };

/** Durable workflow runs (Workflow SDK): what is running, waiting or finished, with cancel for running ones. */
export function DurableRuns() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");

  const load = async () => {
    try {
      const res = await fetch("/api/durable/runs");
      const d = await res.json();
      setEnabled(d.enabled !== false);
      setRuns(d.runs || []);
      setError(res.ok ? "" : d.error || `HTTP ${res.status}`);
    } catch {
      setError("Could not load the durable runs.");
    }
  };
  useEffect(() => {
    if (open) void load();
  }, [open]);

  const cancel = async (id: string) => {
    setBusy(id);
    const res = await fetch(`/api/durable/runs/${encodeURIComponent(id)}/cancel`, { method: "POST" });
    if (!res.ok) setError((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    setBusy("");
    void load();
  };

  const active = runs.filter((r) => r.status === "running" || r.status === "pending");
  return (
    <details className="rounded-2xl border border-white/[0.07] bg-surface-1 p-4" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer text-sm font-semibold text-white">Durable runs{open && enabled ? ` (${active.length} active)` : ""}</summary>
      {!enabled ? (
        <p className="mt-2 text-xs text-amber-200">Durable workflows are not running (pipelines run directly). Check that workflow-postgres is up.</p>
      ) : (
        <>
          {error && (
            <p role="alert" className="mt-2 text-xs text-red-300">
              {error}
            </p>
          )}
          {runs.length === 0 && !error ? (
            <p className="mt-2 text-xs text-white/60">No runs yet.</p>
          ) : (
            <ul className="mt-2 space-y-1 text-xs">
              {runs.slice(0, 50).map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2">
                  <span className="text-white">{LABEL[r.workflow] || r.workflow}</span>
                  <span className={r.status === "failed" ? "text-red-300" : r.status === "completed" ? "text-emerald-300" : "text-amber-200"}>{r.status}</span>
                  <span className="text-white/50">{r.createdAt ? new Date(r.createdAt).toLocaleString() : ""}</span>
                  {(r.status === "running" || r.status === "pending") && (
                    <button type="button" className="btn" disabled={busy === r.id} onClick={() => void cancel(r.id)}>
                      {busy === r.id ? "Cancelling…" : "Cancel"}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </details>
  );
}
