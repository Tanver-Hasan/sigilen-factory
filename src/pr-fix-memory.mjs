// PR fix memory: a review fix that the gates rejected is kept and continued on the next pass, not redone from scratch.
// PR Pilot used to start every pass with a fresh worktree and a fresh agent session: work a Gate A or Gate B check
// rejected was deleted with the worktree, the next pass redid every fix for every thread, and automatic resets
// (unblock research, a lifted stop) let that repeat (PR #1335: 18 pushed commits plus the discarded attempts).
// Now the rejected work is saved as a checkpoint tied to the PR head, restored into the next pass with the agent's
// own session (Claude) and a note on what is already done and what failed, and a daily budget caps fixer runs per
// pull request whatever resets the retry counter.

export const prFixKey = (issueNumber) => `${issueNumber}-prfix`;

/** Fixer runs on this PR in the last 24 hours (an owner retry clears them) against FACTORY_PR_FIX_RUNS_PER_DAY (6). */
export function prFixBudget(saved, { now = Date.now(), limit = Number(process.env.FACTORY_PR_FIX_RUNS_PER_DAY) || 6 } = {}) {
  const runs = (Array.isArray(saved?.prFixRuns) ? saved.prFixRuns : []).filter((t) => now - Date.parse(t) < 86_400_000);
  return { allowed: runs.length < limit, runs: runs.length, limit };
}

export function recordPrFixRun(state, repoFull, issueNumber, now = new Date()) {
  const saved = state.getItem(repoFull, issueNumber) || {};
  state.upsertItem(repoFull, issueNumber, { prFixRuns: [...(Array.isArray(saved.prFixRuns) ? saved.prFixRuns : []), now.toISOString()].slice(-40) });
}

/** What the next pass needs to continue a rejected attempt. */
export function wipRecord({ head, sha, failedAt, feedback, threadActions = [], res = null }) {
  return {
    head,
    sha,
    failedAt,
    at: new Date().toISOString(),
    feedback: String(feedback || "").slice(0, 2000),
    threads: (Array.isArray(threadActions) ? threadActions : []).map((t) => ({ id: t?.id, action: t?.action || t?.status || "" })).filter((t) => t.id).slice(0, 40),
    sessionId: res?.sessionId || null,
    driver: res?.driver || null,
  };
}

/** The prompt note for a continued attempt: what is already applied, what failed, what to do now. */
export function continuationNote(wip, restored) {
  if (!wip || !restored?.restored) return "";
  const done = wip.threads.length ? wip.threads.map((t) => `- ${t.id}: ${t.action || "addressed"}`).join("\n") : "- (not recorded)";
  return [
    "## Continue your previous attempt (do not start over)",
    `Your previous attempt on this pull request is already applied in the worktree (${restored.files} file(s) changed, not pushed). It was rejected by ${wip.failedAt === "gate_b" ? "the independent review (Gate B)" : "the checks (Gate A)"}:`,
    "```",
    String(wip.feedback || "").slice(0, 1800),
    "```",
    "Threads that attempt already answered (keep those changes; do not redo them):",
    done,
    "Fix what was rejected, keep everything else, and report every thread in thread_actions as before.",
    "",
  ].join("\n");
}
