import { useCallback, useEffect, useState } from "react";
import { Pause, Play } from "lucide-react";

interface PauseState {
  paused: boolean;
  at?: string;
  stopped?: number;
  running?: number;
  saved?: Array<{ issue: number; saved: boolean; onGithub?: boolean; why?: string }>;
}

/**
 * Pause all agent work and keep it, or resume it. Pausing stops the running agents, saves every unfinished change to
 * its issue's checkpoint branch, and starts nothing new until work is resumed. The factory itself stays up.
 */
export function PauseControl({ flash, onChange }: { flash: (message: string) => void; onChange?: () => void }) {
  const [state, setState] = useState<PauseState | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const load = useCallback(() => {
    fetch("/api/pause")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setState(d))
      .catch(() => {});
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  const pause = async () => {
    setBusy(true);
    setConfirming(false);
    try {
      const res = await fetch("/api/pause", { method: "POST" });
      const d = (await res.json()) as PauseState;
      setState(d);
      const saved = (d.saved || []).filter((s) => s.saved).length;
      flash(res.ok ? `Paused: ${d.stopped ?? 0} agent container(s) stopped, work saved for ${saved} of ${(d.saved || []).length} issue(s)` : "Could not pause");
      onChange?.();
    } catch {
      flash("Could not pause");
    } finally {
      setBusy(false);
    }
  };
  const resume = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/resume-work", { method: "POST" });
      if (res.ok) setState({ paused: false });
      flash(res.ok ? "Work resumed: issues continue from their saved work" : "Could not resume");
      onChange?.();
    } catch {
      flash("Could not resume");
    } finally {
      setBusy(false);
    }
  };

  if (!state) return null;
  if (state.paused) {
    const saved = state.saved || [];
    const kept = saved.filter((s) => s.saved);
    const local = kept.filter((s) => s.onGithub === false);
    return (
      <div className="flex min-h-9 flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-xs text-amber-100" role="status">
        <Pause className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="font-semibold">All work is paused.</span>
        {saved.length > 0 && (
          <span title={saved.map((s) => `#${s.issue}: ${s.saved ? (s.onGithub === false ? "saved on this machine only" : "saved") : s.why || "nothing to save"}`).join("\n")}>
            Saved {kept.length} of {saved.length} issue{saved.length === 1 ? "" : "s"}
            {local.length > 0 ? ` (${local.length} on this machine only)` : ""}.
          </span>
        )}
        <button type="button" onClick={() => void resume()} disabled={busy} className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-semibold text-white hover:bg-emerald-500 disabled:opacity-60">
          <Play className="h-3.5 w-3.5" aria-hidden="true" />
          {busy ? "Resuming…" : "Resume work"}
        </button>
      </div>
    );
  }
  return confirming ? (
    <div className="flex min-h-9 flex-wrap items-center gap-2 rounded-lg border border-white/15 bg-surface-2 px-2.5 py-1 text-xs text-slate-200">
      <span>
        Stop {state.running ?? 0} running agent{state.running === 1 ? "" : "s"} and save their work?
      </span>
      <button type="button" onClick={() => void pause()} disabled={busy} className="rounded-md bg-amber-600 px-2.5 py-1 font-semibold text-white hover:bg-amber-500 disabled:opacity-60">
        {busy ? "Pausing…" : "Pause and save"}
      </button>
      <button type="button" onClick={() => setConfirming(false)} className="text-slate-400 hover:text-white">
        Cancel
      </button>
    </div>
  ) : (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      disabled={busy}
      title="Stop every running agent, save its unfinished work, and start nothing new until you resume"
      className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/10 bg-surface-2 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-surface-4 disabled:opacity-60"
    >
      <Pause className="h-3.5 w-3.5" aria-hidden="true" />
      Pause all
    </button>
  );
}
