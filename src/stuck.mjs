// Stages the factory drives itself, with how long an issue may stay in each before someone should know.
// Stages waiting on a person (ready_for_review, needs_owner_approval, blocked) are not timed.
export const STAGE_LIMIT_MIN = { implementing: 120, gate_a: 60, gate_b: 45, creating_pr: 20, pr_open: 180, merged: 60, monitoring_deploy: 60 };

/** Limits, with FACTORY_STAGE_LIMITS (JSON, minutes per stage) overriding the defaults. */
export function stageLimits(env = process.env) {
  try {
    return { ...STAGE_LIMIT_MIN, ...JSON.parse(env.FACTORY_STAGE_LIMITS || "{}") };
  } catch {
    return { ...STAGE_LIMIT_MIN };
  }
}

/** Issues that have stayed in a timed stage past its limit (time measured from the last stage change). */
export function findStuckItems(state, { now = Date.now(), limits = stageLimits() } = {}) {
  const stuck = [];
  for (const item of state.listItems?.() || []) {
    const limit = limits[item.stage];
    if (!limit) continue;
    const since = [...state.listEvents(item.repo, item.issueNumber, 50)].reverse().find((e) => e.type === "stage")?.at || item.updatedAt;
    const minutes = (now - Date.parse(since || "")) / 60_000;
    if (Number.isFinite(minutes) && minutes >= limit) stuck.push({ item, stage: item.stage, since, minutes: Math.round(minutes), limit });
  }
  return stuck;
}
