import { heldUpBy } from "./groundwork.mjs";
const PRIORITY_ORDER = new Map([
  ["priority:P0", 0],
  ["priority:P1", 1],
  ["priority:P2", 2],
  ["priority:P3", 3],
]);

const PHASE_ORDER = new Map([
  ["phase-0", 0],
  ["phase-1", 1],
  ["phase-2", 2],
  ["phase-3", 3],
  ["phase-4", 4],
]);

const AREA_LABELS = new Set([
  "control-plane",
  "dashboard",
  "management-api",
  "vault",
  "signer",
  "platform-idp",
  "invitations",
  "pricing-billing",
  "sdk",
]);

/**
 * Extract issue numbers listed under `## Dependencies` (or `Depends on #123` / `Blocked by #123`)
 * in an issue body, ignoring self-references.
 */
export function parseDependencies(body, selfNumber) {
  if (!body || typeof body !== "string") return [];
  const deps = new Set();

  // 1. Parse `## Dependencies` / `### Dependencies` markdown section until the next heading or EOF.
  const sectionMatch = body.match(
    /^#{2,3}\s+Dependencies\b[^\n]*\n([\s\S]*?)(?=^#{1,3}\s+|(?![\s\S]))/im
  );
  if (sectionMatch) {
    const section = sectionMatch[1];
    if (!/\bnone\b/i.test(section.trim())) {
      for (const m of section.matchAll(/#(\d+)/g)) {
        const num = Number.parseInt(m[1], 10);
        if (num !== selfNumber) deps.add(num);
      }
    }
  }

  // 2. Also recognize explicit inline clauses like "Depends on #358" or "Blocked by #42".
  for (const m of body.matchAll(/\b(?:depends\s+on|blocked\s+by)\s+#(\d+)/gi)) {
    const num = Number.parseInt(m[1], 10);
    if (num !== selfNumber) deps.add(num);
  }

  return [...deps].sort((a, b) => a - b);
}

export function getPriorityRank(labels = []) {
  let best = 99;
  for (const label of labels) {
    const rank = PRIORITY_ORDER.get(label);
    if (rank !== undefined && rank < best) best = rank;
  }
  return best;
}

export function getPhaseRank(labels = []) {
  let best = 99;
  for (const label of labels) {
    const rank = PHASE_ORDER.get(label);
    if (rank !== undefined && rank < best) best = rank;
  }
  return best;
}

export function getAreaSet(labels = []) {
  return new Set(labels.filter((l) => AREA_LABELS.has(l)));
}

/**
 * @typedef {object} FactoryIssue
 * @property {number} number
 * @property {string} title
 * @property {string} state
 * @property {string[]} labels
 * @property {string} body
 * @property {boolean} [hasOpenPr]
 * @property {string} [url]
 * @property {number[]} [blockedBy]
 */

/**
 * Evaluate all subtasks of an Epic (or candidate issue list) and classify each as
 * eligible or skipped with an explicit machine-readable reason.
 *
 * @param {object} params
 * @param {Array<FactoryIssue>} params.issues
 * @param {Map<number, string>} params.issueStates  map of issueNumber -> "OPEN" | "CLOSED"
 * @param {object} params.labelsConfig              { queued, inProgress, readyForReview, blocked, needsApproval }
 * @param {boolean} [params.requireQueuedLabel]
 * @param {Array<FactoryIssue>} [params.activeIssues]     currently running issues for area-overlap check
 */
export function planBacklog({
  issues,
  issueStates,
  labelsConfig,
  requireQueuedLabel = false,
  activeIssues = [],
  parkedLabels = [],
}) {
  const activeAreas = new Set();
  for (const active of activeIssues) {
    for (const a of getAreaSet(active.labels)) activeAreas.add(a);
  }

  const eligible = [];
  const skipped = [];

  for (const issue of issues) {
    const labels = issue.labels ?? [];
    const labelSet = new Set(labels);

    if (issue.state !== "OPEN") {
      skipped.push({ issue, reason: "already_closed" });
      continue;
    }

    if (labelSet.has("epic")) {
      skipped.push({ issue, reason: "is_epic" });
      continue;
    }

    // Design / architecture work belongs to the research agents (Research & Plan), not the coding pipeline.
    if (isResearchTask(issue) && !labelSet.has("research-approved")) {
      skipped.push({ issue, reason: "research_task" });
      continue;
    }

    if (labelSet.has(labelsConfig.needsApproval)) {
      skipped.push({ issue, reason: "needs_owner_approval" });
      continue;
    }

    if (!labelSet.has("unparked") && parkedLabels.some((l) => labelSet.has(l))) {
      skipped.push({ issue, reason: "parked" });
      continue;
    }

    if (labelSet.has("deferred")) {
      skipped.push({ issue, reason: "deferred" });
      continue;
    }

    if (labelSet.has(labelsConfig.blocked)) {
      skipped.push({ issue, reason: "factory_blocked" });
      continue;
    }

    if (labelSet.has(labelsConfig.inProgress)) {
      skipped.push({ issue, reason: "already_in_progress" });
      continue;
    }

    if (labelSet.has(labelsConfig.readyForReview)) {
      skipped.push({ issue, reason: "pr_awaiting_human_review" });
      continue;
    }

    if (requireQueuedLabel && !labelSet.has(labelsConfig.queued)) {
      skipped.push({ issue, reason: "missing_queued_label" });
      continue;
    }

    if (issue.hasOpenPr) {
      skipped.push({ issue, reason: "open_pr_exists" });
      continue;
    }

    const bodyDeps = parseDependencies(issue.body, issue.number);
    const allDeps = [...new Set([...(issue.blockedBy ?? []), ...bodyDeps])].sort((a, b) => a - b);
    const openDeps = allDeps.filter((depNum) => issueStates.get(depNum) !== "CLOSED");
    if (openDeps.length > 0) {
      skipped.push({ issue, reason: "waiting_on_dependencies", openDeps });
      continue;
    }

    const areas = getAreaSet(labels);
    const conflictingAreas = [...areas].filter((a) => activeAreas.has(a));
    if (conflictingAreas.length > 0) {
      skipped.push({ issue, reason: "area_overlap_with_active_worker", conflictingAreas });
      continue;
    }

    eligible.push({
      issue,
      phaseRank: getPhaseRank(labels),
      priorityRank: getPriorityRank(labels),
      dependencies: allDeps,
      unblocks: 0,
    });
  }

  // Work that unblocks waiting issues goes first, at the priority (and phase) of the most urgent
  // issue waiting on it, so a prerequisite is built before the issues that need it.
  // The whole chain counts: an issue that holds up one issue which holds up eight others holds up nine, and takes
  // the priority of the most urgent of them. Only the direct dependents used to be counted.
  const inherited = heldUpBy(
    skipped
      .filter((w) => w.reason === "waiting_on_dependencies")
      .map((w) => ({ number: w.issue.number, openDeps: w.openDeps || [], priorityRank: getPriorityRank(w.issue.labels ?? []), phaseRank: getPhaseRank(w.issue.labels ?? []) }))
  );
  for (const e of eligible) {
    const inh = inherited.get(e.issue.number);
    e.unblocks = inh?.count || 0;
    if (inh) {
      e.priorityRank = Math.min(e.priorityRank, inh.priorityRank);
      e.phaseRank = Math.min(e.phaseRank, inh.phaseRank);
    }
  }

  // Groundwork is its own lane at the front of the queue: anything other issues are waiting for is built before
  // work nothing waits for (FACTORY_GROUNDWORK_FIRST=false returns to phase and priority alone).
  const groundworkFirst = process.env.FACTORY_GROUNDWORK_FIRST !== "false";
  eligible.sort((a, b) => {
    if (groundworkFirst && (a.unblocks > 0) !== (b.unblocks > 0)) return a.unblocks > 0 ? -1 : 1;
    if (a.phaseRank !== b.phaseRank) return a.phaseRank - b.phaseRank;
    if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
    if (a.unblocks !== b.unblocks) return b.unblocks - a.unblocks;
    return a.issue.number - b.issue.number;
  });

  return { eligible, skipped };
}

export function selectModelTier(labels = []) {
  const list = Array.isArray(labels) ? labels : Array.isArray(labels?.labels) ? labels.labels : [];
  const set = new Set(list);
  if (
    set.has("priority:P0") ||
    set.has("priority:P1") ||
    set.has("security") ||
    set.has("vault") ||
    set.has("signer")
  ) {
    return "high";
  }
  if (set.has("documentation") || set.has("docs")) {
    return "fast";
  }
  return "standard";
}

/** An issue whose deliverable is a design or architecture document (title "Design: …" or a design/research label). */
export function isResearchTask(issue) {
  const labels = (issue?.labels ?? []).map((l) => (typeof l === "string" ? l : l?.name || "").toLowerCase());
  if (labels.some((l) => ["design", "architecture", "research", "rfc", "adr"].includes(l))) return true;
  return /(^|[\]:\s])(design|architecture|rfc|adr)\s*:/i.test(String(issue?.title || ""));
}
