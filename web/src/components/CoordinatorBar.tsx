interface CoordinatorInfo {
  running?: boolean;
  checked?: number;
  waiting?: number;
  needDecision?: number;
  lastRun?: { at: string; checked: number; declared: number; created: number; decisions: number; duplicates?: number; error?: string } | null;
}

/** Build view: what the coordinator last checked, and a button to run it now. */
export function CoordinatorBar({ coordinator, onRun }: { coordinator: CoordinatorInfo; onRun: () => void }) {
  const last = coordinator.lastRun;
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-white/[0.07] bg-surface-1 px-3.5 py-2 text-[12px] text-slate-300" role="status">
      <span className="font-semibold text-slate-200">Coordinator</span>
      <span className="text-slate-400">
        {coordinator.running
          ? "checking queued issues against main…"
          : last
            ? `last run ${new Date(last.at).toLocaleTimeString()}: ${last.checked} checked, ${last.duplicates ?? 0} duplicates closed, ${last.declared} dependencies declared, ${last.created} prerequisites opened, ${last.decisions} questions for you${last.error ? ` (${last.error})` : ""}`
            : "not run yet"}
      </span>
      <span className="text-slate-500">
        · {coordinator.waiting ?? 0} waiting on prerequisites · {coordinator.needDecision ?? 0} need a decision
      </span>
      <button type="button" className="btn ml-auto" disabled={Boolean(coordinator.running)} onClick={onRun}>
        Check queue now
      </button>
    </div>
  );
}
