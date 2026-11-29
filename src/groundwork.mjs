// Groundwork: work that other issues are waiting for. An issue that needs something built first is never rejected;
// it waits, its prerequisites are built before anything else, and every chain is followed down to the work that is
// actually holding it up. This module is the map of those chains: who waits on what, which root items hold up how
// many issues, and what state each root is in, so the factory can act on the root instead of leaving a chain idle.

const names = (labels = []) => labels.map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

/**
 * What is true of one prerequisite right now.
 * - done: closed (or deployed): nothing to wait for
 * - building: queued, being built, or in a pull request
 * - waiting: itself waiting on other work (not a root)
 * - blocked: the factory stopped on it
 * - needs_owner: waits for the owner (approval, deferred, parked)
 * - epic: a container of issues; it never lands as one change, so nothing can wait on it
 * - idle: open, but nothing has it in hand
 * - unknown: not found
 * @param {{ number: number, issue?: any, item?: any, labels: any, parkedLabels?: string[] }} input
 */
export function prerequisiteStatus({ issue = null, item = null, labels, parkedLabels = [] }) {
  if (!issue && !item) return "unknown";
  const set = new Set(names(issue?.labels || item?.labels || []));
  const stage = String(item?.stage || "");
  if (issue?.state === "CLOSED") return ["merged", "monitoring_deploy"].includes(stage) ? "building" : "done";
  if (["deployed", "completed", "deploy_skipped"].includes(stage) && issue?.state !== "OPEN") return "done";
  if (set.has("epic")) return "epic";
  if (stage === "waiting_dependency") return "waiting";
  if (set.has(labels.blocked) || stage === "blocked") return "blocked";
  if (set.has(labels.needsApproval) || stage === "needs_owner_approval" || set.has("deferred") || parkedLabels.some((l) => set.has(l))) return "needs_owner";
  if (set.has(labels.queued) || set.has(labels.inProgress) || set.has(labels.readyForReview) || ["approved", "queued", "implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework", "creating_pr", "pr_open", "ready_for_review", "merged", "monitoring_deploy", "paused_rate_limit"].includes(stage)) return "building";
  return "idle";
}

/**
 * The map of waiting chains.
 * @param {{ items: any[], repoFull: string, issues?: Map<number, any>, labels: any, parkedLabels?: string[] }} input
 *   `issues`: what GitHub says about each prerequisite (state, labels, title), keyed by number.
 * @returns {{ waiting: Array<{ issue: number, title: string, waitingOn: number[], roots: number[], since: string | null }>,
 *             roots: Array<{ issue: number, title: string, status: string, holdsUp: number[] }>,
 *             counts: Record<string, number> }}
 */
export function groundworkPlan({ items = [], repoFull, issues = new Map(), labels, parkedLabels = [] }) {
  const byNumber = new Map(items.filter((it) => it.repo === repoFull).map((it) => [it.issueNumber, it]));
  const waitingItems = [...byNumber.values()].filter((it) => it.stage === "waiting_dependency");
  const statusOf = (n) => prerequisiteStatus({ issue: issues.get(n) || null, item: byNumber.get(n) || null, labels, parkedLabels });
  const depsOf = (n) => (byNumber.get(n)?.waitingOn || []).map(Number).filter((d) => d && d !== n);

  // Follow each waiting issue down to the work that is not itself waiting: those are its roots.
  const rootsOf = (start) => {
    const roots = new Set();
    const seen = new Set([start]);
    const stack = [...depsOf(start)];
    while (stack.length) {
      const n = stack.pop();
      if (seen.has(n)) continue;
      seen.add(n);
      const status = statusOf(n);
      if (status === "done") continue;
      if (status === "waiting") {
        const next = depsOf(n).filter((d) => statusOf(d) !== "done");
        if (next.length) stack.push(...next);
        else roots.add(n); // waiting on nothing that is still open: it is ready, and holds the chain until it runs
      } else roots.add(n);
    }
    return [...roots].sort((a, b) => a - b);
  };

  const holds = new Map();
  const waiting = waitingItems
    .map((it) => {
      const roots = rootsOf(it.issueNumber);
      for (const r of roots) holds.set(r, [...(holds.get(r) || []), it.issueNumber]);
      return { issue: it.issueNumber, title: String(it.title || ""), waitingOn: depsOf(it.issueNumber), roots, since: it.updatedAt || null };
    })
    .sort((a, b) => a.issue - b.issue);
  const roots = [...holds.entries()]
    .map(([n, held]) => ({ issue: n, title: String(issues.get(n)?.title || byNumber.get(n)?.title || ""), status: statusOf(n) === "waiting" ? "building" : statusOf(n), holdsUp: [...new Set(held)].sort((a, b) => a - b) }))
    .sort((a, b) => b.holdsUp.length - a.holdsUp.length || a.issue - b.issue);
  const counts = {};
  for (const r of roots) counts[r.status] = (counts[r.status] || 0) + 1;
  return { waiting, roots, counts };
}

/**
 * What to do about each root that will not move by being left alone.
 * @param {ReturnType<typeof groundworkPlan>} plan
 * @returns {Array<{ issue: number, action: "queue" | "drop_epic" | "ask_owner" | "research_first", holdsUp: number[] }>}
 */
export function groundworkActions(plan) {
  const out = [];
  for (const r of plan.roots) {
    if (r.status === "idle") out.push({ issue: r.issue, action: "queue", holdsUp: r.holdsUp });
    else if (r.status === "epic" || r.status === "unknown") out.push({ issue: r.issue, action: "drop_epic", holdsUp: r.holdsUp });
    else if (r.status === "needs_owner") out.push({ issue: r.issue, action: "ask_owner", holdsUp: r.holdsUp });
    else if (r.status === "blocked") out.push({ issue: r.issue, action: "research_first", holdsUp: r.holdsUp });
  }
  return out;
}

/**
 * For the scheduler: how many waiting issues each open issue holds up, through any number of steps, and the most
 * urgent priority and phase among them. `waiting` is every issue skipped for open dependencies.
 * @param {Array<{ number: number, openDeps: number[], priorityRank: number, phaseRank: number }>} waiting
 * @returns {Map<number, { count: number, priorityRank: number, phaseRank: number }>}
 */
export function heldUpBy(waiting) {
  const dependents = new Map();
  const byNumber = new Map(waiting.map((w) => [w.number, w]));
  for (const w of waiting) for (const dep of w.openDeps || []) dependents.set(dep, [...(dependents.get(dep) || []), w.number]);
  const out = new Map();
  for (const root of dependents.keys()) {
    const seen = new Set();
    const stack = [...(dependents.get(root) || [])];
    let priorityRank = Infinity;
    let phaseRank = Infinity;
    while (stack.length) {
      const n = stack.pop();
      if (seen.has(n) || n === root) continue;
      seen.add(n);
      const w = byNumber.get(n);
      if (w) {
        priorityRank = Math.min(priorityRank, w.priorityRank);
        phaseRank = Math.min(phaseRank, w.phaseRank);
      }
      stack.push(...(dependents.get(n) || []));
    }
    out.set(root, { count: seen.size, priorityRank, phaseRank });
  }
  return out;
}
