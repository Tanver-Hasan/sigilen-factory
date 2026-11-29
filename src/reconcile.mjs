// Full reconciliation: compare every factory label and record with GitHub and fix contradictions that are safe
// to fix (stale in-progress markers, blocked labels on work that moved on, queued + deferred/needs-approval).

const names = (labels = []) => labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/**
 * @param {{ config: any, repoConfig: any, state: any, openIssues: any[], livePipelines?: any[], editLabels: Function, logger?: any }} params
 */
export async function reconcileAll({ config, repoConfig, state, openIssues, livePipelines = [], editLabels, logger = null }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const L = config.labels;
  const live = new Set(livePipelines.filter((p) => p.repo === repoFull).map((p) => p.issueNumber));
  const fixed = [];
  const fix = async (issue, change, why) => {
    await editLabels(repoConfig.owner, repoConfig.name, issue, change).catch(() => {});
    fixed.push({ issue, why });
  };
  for (const issue of openIssues) {
    const labels = new Set(names(issue.labels));
    const item = state.getItem(repoFull, issue.number);
    if (labels.has(L.queued) && labels.has(L.inProgress) && !live.has(issue.number)) await fix(issue.number, { remove: [L.inProgress] }, "queued and in progress, with no running pipeline");
    if (labels.has(L.blocked) && item && ["pr_open", "ready_for_review", "merged", "monitoring_deploy", "deployed", "completed"].includes(item.stage)) await fix(issue.number, { remove: [L.blocked] }, `blocked label on work that moved on (${item.stage})`);
    // The record says blocked and the label does not: the label edit failed when the issue was blocked. Without the
    // label the issue is invisible in the Blocked list filter on GitHub and can be claimed again by a label search.
    // A queued label is the owner asking for a retry on GitHub: that is left alone.
    if (item?.stage === "blocked" && !labels.has(L.blocked) && !labels.has(L.queued) && !live.has(issue.number)) await fix(issue.number, { add: [L.blocked], remove: [L.inProgress] }, "recorded as blocked without the blocked label");
    if (labels.has(L.queued) && labels.has("deferred")) await fix(issue.number, { remove: [L.queued] }, "queued and deferred");
    if (labels.has(L.queued) && labels.has(L.needsApproval)) await fix(issue.number, { remove: [L.queued] }, "queued while waiting for the owner's approval");
  }
  if (fixed.length) logger?.info?.("reconcile_fixed", { repo: repoFull, fixed });
  return { at: new Date().toISOString(), fixed };
}
