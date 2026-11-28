/**
 * Start-to-deploy lead time per pipeline stage, from the `timeline` milestones
 * that the orchestrator and PR shepherd record on each tracked item.
 */
export const LEAD_TIME_STAGES = [
  ["implement", "claimedAt", "implementedAt"],
  ["gate_a", "implementedAt", "gateAPassedAt"],
  ["gate_b", "gateAPassedAt", "gateBPassedAt"],
  ["open_pr", "gateBPassedAt", "prReadyAt"],
  ["ci", "prReadyAt", "ciGreenAt"],
  ["review", "prReadyAt", "reviewClearAt"],
  ["merge", ["ciGreenAt", "reviewClearAt"], "mergedAt"],
  ["deploy", "mergedAt", "deployedAt"],
  ["total", "claimedAt", "deployedAt"],
];

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** @param {Array<{ timeline?: Record<string, string> }>} items */
export function computeLeadTimeStats(items = []) {
  // CI split into waiting for a runner and running (measured per commit from the slowest job).
  const split = (key) => {
    const values = items.map((it) => Number(it?.ciTiming?.[key])).filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
    return { stage: key === "queueMs" ? "ci_queue" : "ci_run", from: "jobCreated", to: key === "queueMs" ? "jobStarted" : "jobCompleted", count: values.length, p50Ms: percentile(values, 50), p90Ms: percentile(values, 90) };
  };
  return [...computeMilestoneStats(items), split("queueMs"), split("runMs")];
}

function computeMilestoneStats(items) {
  return LEAD_TIME_STAGES.map(([name, from, to]) => {
    const durations = [];
    for (const item of items) {
      // A stage that waits on parallel work (CI and review) starts when the last of them finished.
      const start = Array.isArray(from)
        ? Math.max(...from.map((key) => Date.parse(item?.timeline?.[key] || "")))
        : Date.parse(item?.timeline?.[from] || "");
      const end = Date.parse(item?.timeline?.[to] || "");
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start) durations.push(end - start);
    }
    durations.sort((a, b) => a - b);
    return { stage: name, from, to, count: durations.length, p50Ms: percentile(durations, 50), p90Ms: percentile(durations, 90) };
  });
}
