import path from "node:path";
import { commentOnIssue, createIssue, editIssueLabels, fetchPrDetails, mergePullRequest, replyToReviewThread, resolveReviewThread } from "./github.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { recordMergeOutcome } from "./shepherd.mjs";

/**
 * Owner override: merge a factory PR despite open review findings. The threads get the owner's reason and
 * are resolved, the findings go into a follow-up issue (owner-gated, so the factory does not build it on its
 * own), the decision is recorded as a lesson, and the PR is merged without bypassing branch protection or
 * required CI. Deploy tracking then continues as for any merge.
 */
export async function mergeAnyway({ config, repoConfig, state, issueNumber, reason = "", gh = null }) {
  const api = gh || { commentOnIssue, createIssue, editIssueLabels, fetchPrDetails, mergePullRequest, replyToReviewThread, resolveReviewThread };
  const { owner, name } = repoConfig;
  const repoFull = `${owner}/${name}`;
  const labels = config.labels;
  const prNumber = state.getItem(repoFull, issueNumber)?.prNumber;
  if (!prNumber) throw new Error(`No open factory PR is tracked for #${issueNumber}.`);
  const why = String(reason || "").trim() || "Accepted by the owner; the open findings are tracked in a follow-up issue.";
  const pr = await api.fetchPrDetails(owner, name, prNumber);
  if (!pr || pr.state !== "OPEN") throw new Error(`PR #${prNumber} is not open.`);
  const open = (pr.reviewThreads?.nodes || []).filter((t) => !t.isResolved);
  let followUp = null;
  if (open.length > 0) {
    const findings = open.map((t) => `- \`${t.path || "?"}${t.line ? `:${t.line}` : ""}\`: ${String(t.comments?.nodes?.[0]?.body || "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").slice(0, 400)}`);
    followUp = await api
      .createIssue(owner, name, {
        title: `Follow-up to #${issueNumber}: ${open.length} review finding(s) left open when PR #${prNumber} was merged`,
        body: [`PR #${prNumber} was merged by the owner over these unresolved review findings.`, "", `Owner's reason: ${why}`, "", ...findings].join("\n"),
        labels: [labels.needsApproval],
      })
      .catch(() => null);
    for (const t of open) {
      if (!t.id) continue;
      await api.replyToReviewThread(t.id, `Merged by the owner: ${why}${followUp?.number ? ` Tracked in #${followUp.number}.` : ""}`).catch(() => {});
      await api.resolveReviewThread(t.id).catch(() => {});
    }
  }
  // Throws when branch protection or required checks do not allow the merge; nothing is bypassed.
  await api.mergePullRequest(owner, name, prNumber, { method: config.mergePolicy?.mergeMethod || "squash", deleteBranch: config.mergePolicy?.deleteBranch ?? true, queue: Boolean(repoConfig.mergeQueue) });
  await api.editIssueLabels(owner, name, issueNumber, { remove: [labels.blocked, labels.needsApproval, labels.inProgress, labels.readyForReview] }).catch(() => {});
  await api
    .commentOnIssue(owner, name, issueNumber, `### Merged by the owner (via Mission Control)\n\nPR #${prNumber} was merged over ${open.length} open review finding(s).\n\nReason: ${why}${followUp?.number ? `\n\nThe findings are tracked in #${followUp.number}.` : ""}`)
    .catch(() => {});
  if (config.runtime?.stateFile) {
    new LessonsAndEvalsStore(path.join(path.dirname(config.runtime.stateFile), "lessons.json")).addLesson(repoFull, {
      source: "owner_override",
      rule: `Owner merged PR #${prNumber} (#${issueNumber}) over ${open.length} open review finding(s): ${why}`.slice(0, 400),
      issueNumber,
    });
  }
  state.upsertItem(repoFull, issueNumber, { stage: "merged", prNumber, mergedAt: new Date().toISOString(), reason: "", fixRejections: [], escalated: false });
  state.markStage(repoFull, issueNumber, "mergedAt");
  try {
    recordMergeOutcome(state, repoFull, issueNumber, new Date().toISOString());
  } catch {
    // eval bookkeeping only
  }
  return { merged: true, prNumber, resolvedThreads: open.length, followUp: followUp?.number ?? null };
}
