import { useEffect, useState } from "react";

type BulkAction = "approve" | "defer" | "park" | "close";
const BULK: Record<string, BulkAction> = { approve: "approve", defer: "defer", park: "park", close: "close" };

/** Precomputed suggestions for the decisions waiting on the owner, grouped by recommendation, applied per group. */
export function SuggestedDecisions({ repoFull, onChanged }: { repoFull: string; onChanged: () => void }) {
  const [groups, setGroups] = useState<Record<string, number[]>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [confirmClose, setConfirmClose] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    try {
      const res = await fetch("/api/inbox/suggestions");
      const d = await res.json();
      if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
      setGroups(d.groups || {});
      setError("");
    } catch {
      setError("Could not load the suggested decisions.");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    void load();
  }, [repoFull]);

  const apply = async (rec: string) => {
    const action = BULK[rec];
    if (!action) return;
    if (action === "close" && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    setBusy(rec);
    try {
      const res = await fetch("/api/inbox/bulk", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: repoFull, issues: groups[rec], action, comment: "Accepted the factory's suggestion." }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) setError(d.error || `HTTP ${res.status}`);
      else if (d.failed?.length) setError(`Could not ${action}: ${d.failed.map((n: number) => `#${n}`).join(", ")}`);
    } finally {
      setBusy("");
      setConfirmClose(false);
      onChanged();
      void load();
    }
  };

  const computeNow = async () => {
    setBusy("compute");
    await fetch("/api/inbox/suggest-all", { method: "POST" }).catch(() => {});
    setBusy("");
    void load();
  };

  const entries = Object.entries(groups);
  return (
    <div className="mt-3 rounded-xl border border-white/[0.07] bg-surface-2 p-3" aria-label="Suggested decisions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-white">Suggested decisions</p>
        <button type="button" className="btn" disabled={busy === "compute"} onClick={() => void computeNow()}>
          {busy === "compute" ? "Computing…" : "Compute now"}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {error}
        </p>
      )}
      {loading ? (
        <p className="mt-2 text-xs text-white/60">Loading…</p>
      ) : entries.length === 0 ? (
        <p className="mt-2 text-xs text-white/60">No suggestions yet. They are computed every 30 minutes, or press Compute now.</p>
      ) : (
        <ul className="mt-2 space-y-2">
          {entries.map(([rec, issues]) => (
            <li key={rec} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="font-medium capitalize text-white">{rec}</span>
              <span className="text-white/70">{issues.map((n) => `#${n}`).join(", ")}</span>
              {BULK[rec] && (
                <button type="button" className="btn" disabled={busy === rec} onClick={() => void apply(rec)}>
                  {busy === rec ? "Applying…" : rec === "close" && confirmClose ? `Confirm: close ${issues.length}` : `${rec[0].toUpperCase()}${rec.slice(1)} all ${issues.length}`}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
