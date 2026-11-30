import { classifyQuestion, recordOwnerDecision } from "./autonomy.mjs";
import fs from "node:fs";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { helperDriverOrder, invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";
import { closeIssue, commentOnIssue, createIssue, editIssueBody, editIssueLabels, fetchIssueComments, fetchIssueForUpdate, fetchIssueStates, fetchOpenIssues, fetchOpenIssuesByLabel, isFactoryComment } from "./github.mjs";
import { currentMainSha, ensureMainWorktree } from "./main-worktree.mjs";
import { withDependencies } from "./orchestrator.mjs";
import { isResearchTask, parseDependencies } from "./scheduler.mjs";
import { checkParkingRelease, parkedBy, parkedLabelsFor } from "./parking.mjs";
import { sendFactoryAlert } from "./alerts.mjs";
import { isOn } from "./switches.mjs";

const ACTIVE_STAGES = new Set(["implementing", "gate_a", "gate_b", "creating_pr", "pr_open", "ready_for_review", "merged", "monitoring_deploy", "blocked", "waiting_dependency"]);

function storeFor(stateFile) {
  const file = path.join(path.dirname(stateFile), "coordinator.json");
  let data = { issues: {}, runs: [] };
  try {
    data = { ...data, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    // first run
  }
  return {
    data,
    save() {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

/** Last run and per-issue results, for Mission Control. */
export function coordinatorStatus(stateFile, repoFull) {
  try {
    const { data } = storeFor(stateFile);
    const issues = Object.values(data.issues).filter((i) => i.repo === repoFull);
    return { lastRun: data.runs.filter((r) => r.repo === repoFull).at(-1) || null, checked: issues.length, waiting: issues.filter((i) => i.dependsOn?.length).length, needDecision: issues.filter((i) => i.needsDecision).length };
  } catch {
    return null;
  }
}

/**
 * Coordinator: before issues are claimed, check (on the latest main) whether each queued issue can be built yet.
 * Hidden dependencies are declared in the issue ("Depends on #N", so the scheduler holds it and builds the
 * prerequisite first), missing prerequisites get their own issues, and owner questions are raised up front.
 */
/** @param {{ config: any, repoConfig: any, state: any, logger?: any, limit?: number, agent?: Function, gh?: any, mainWorktree?: Function, force?: boolean, mainSha?: Function }} params */
export async function coordinateQueue({ config, repoConfig, state, logger = null, limit = Number(process.env.FACTORY_COORDINATOR_BATCH) || 5, agent = invokeAgent, gh = null, mainWorktree = ensureMainWorktree, force = false, mainSha = currentMainSha }) {
  const api = gh || { closeIssue, commentOnIssue, createIssue, editIssueBody, editIssueLabels, fetchIssueComments, fetchIssueForUpdate, fetchIssueStates, fetchOpenIssues, fetchOpenIssuesByLabel };
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = storeFor(config.runtime.stateFile);
  const labels = config.labels;
  const parked = parkedLabelsFor(repoConfig, config.runtime.stateFile);
  // Milestone release (e.g. SDK work once the server-build phases are done): tell the owner once.
  if (repoConfig.parking?.releaseWhen && api.fetchOpenIssues) {
    const open = await api.fetchOpenIssues(repoConfig.owner, repoConfig.name, 500).catch(() => null);
    const released = open ? checkParkingRelease({ repoConfig, stateFile: config.runtime.stateFile, openIssues: open }) : [];
    if (released.length) {
      const count = open.filter((i) => (i.labels || []).some((l) => released.includes(l))).length;
      logger?.info?.("parking_released", { repo: repoFull, labels: released, issues: count });
      await sendFactoryAlert({ event: "parking_released", title: "Parked work released", detail: `The ${(repoConfig.parking.releaseWhen.phaseLabels || []).join(", ")} work is done: ${count} issue(s) labelled ${released.join(", ")} are now in Needs you.` }).catch(() => {});
    }
  }
  // The owner's answers on waiting issues first (cheap): approved -> queue, deferred -> out, closed -> closed.
  const decided = isOn(config.runtime.stateFile, "decisions")
    ? await readOwnerDecisions({ config, repoConfig, store, agent, api, logger, state, parked: parkedLabelsFor(repoConfig, config.runtime.stateFile) }).catch(() => [])
    : [];
  const queued = await api.fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, labels.queued);
  // Nothing changed since the last run (same queue, same main, under 6 hours ago): skip the model work.
  const queueSig = queued.map((i) => `${i.number}:${i.updatedAt || ""}`).sort().join("|");
  const prevRun = store.data.runs.filter((r) => r.repo === repoFull).at(-1);
  const sha = await mainSha(config, repoConfig).catch(() => "");
  if (!force && !decided.length && prevRun && sha && prevRun.mainSha === sha && (store.data.queueSig || {})[repoFull] === queueSig && Date.now() - Date.parse(prevRun.at) < 6 * 3_600_000) {
    return { ...prevRun, skipped: "nothing changed since the last run" };
  }
  const main = await mainWorktree(config, repoConfig);
  const busy = new Set((state.listItems?.() || []).filter((it) => it.repo === repoFull && ACTIVE_STAGES.has(it.stage)).map((it) => it.issueNumber));
  const reanalyzeMs = (Number(process.env.FACTORY_COORDINATOR_REANALYZE_HOURS) || 24) * 3_600_000;
  const candidates = queued
    .filter((i) => {
      const names = (i.labels || []).map((l) => (typeof l === "string" ? l : l.name));
      if ([labels.inProgress, labels.blocked, labels.needsApproval, labels.readyForReview, "epic"].some((l) => names.includes(l))) return false;
      if (parkedBy(names, parked)) return false;
      if (busy.has(i.number)) return false;
      const prev = store.data.issues[`${repoFull}#${i.number}`];
      if (!prev) return true;
      if (Date.now() - Date.parse(prev.analyzedAt) > reanalyzeMs) return true;
      return prev.ready === false && prev.mainSha !== main.sha && !(prev.dependsOn?.length > 0);
    })
    .slice(0, limit);
  const run = { repo: repoFull, at: new Date().toISOString(), mainSha: main.sha, checked: candidates.length, declared: 0, created: 0, decisions: 0, duplicates: 0 };
  // Duplicates first: an issue marked "do not implement" that names its original is closed, not built.
  const closeAsDuplicate = async (issue, original, why) => {
    await api.closeIssue(repoConfig.owner, repoConfig.name, issue.number, `Duplicate of #${original}: ${why} Closing so the factory and its epic do not treat it as separate work. Reopen if that is wrong.`).catch(() => {});
    store.data.issues[`${repoFull}#${issue.number}`] = { repo: repoFull, number: issue.number, ready: false, duplicateOf: original, analyzedAt: new Date().toISOString(), mainSha: main.sha };
    run.duplicates++;
  };
  for (const issue of [...candidates]) {
    const texts = [issue.body || "", ...((await api.fetchIssueComments?.(repoConfig.owner, repoConfig.name, issue.number).catch(() => [])) || []).map((x) => x.body || "")];
    const marked = texts.find((t) => /do not implement/i.test(t) && /(?:copy|duplicate) of #\d+/i.test(t));
    const original = marked ? Number(/(?:copy|duplicate) of #(\d+)/i.exec(marked)[1]) : null;
    if (original && original !== issue.number) {
      await closeAsDuplicate(issue, original, `its "Do not implement" note names #${original} as the original.`);
      candidates.splice(candidates.indexOf(issue), 1);
    }
  }
  if (candidates.length === 0) {
    store.data.runs = [...store.data.runs.slice(-20), run];
    store.save();
    return run;
  }
  // Research tasks get a design proposal for the owner (one per run), instead of a coding analysis.
  let proposalsLeft = 1;
  for (const issue of [...candidates]) {
    const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
    if (!isResearchTask(issue) || names.includes("research-approved")) continue;
    candidates.splice(candidates.indexOf(issue), 1);
    const key = `${repoFull}#${issue.number}`;
    if (store.data.issues[key]?.researchProposalAt || proposalsLeft <= 0) continue;
    proposalsLeft--;
    const res = await agent({
      config, state, logger, role: "verifier", tier: "high", readOnly: true, worktreePath: main.path, baseRepoPath: main.basePath,
      prompt: renderPrompt("research-proposal", { REPO: repoFull, BRANCH: repoConfig.defaultBranch || "main", MAIN_SHA: main.sha.slice(0, 9), ISSUE_NUMBER: issue.number, ISSUE_TITLE: issue.title, ISSUE_BODY: String(issue.body || "").slice(0, 4000) }),
    });
    if (!res.ok) continue;
    const proposal = String(res.stdout || "").replace(/```json[\s\S]*?```\s*$/, "").trim().slice(-6000);
    await api.commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Research proposal (for your approval)\n\n${proposal}\n\n---\nApprove in Mission Control (with any changes) and the factory writes the design document from this proposal.`).catch(() => {});
    await api.editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [labels.needsApproval] }).catch(() => {});
    store.data.issues[key] = { repo: repoFull, number: issue.number, ready: false, researchProposalAt: new Date().toISOString(), analyzedAt: new Date().toISOString(), mainSha: main.sha };
    run.proposals = (run.proposals || 0) + 1;
  }
  const openTitles = queued.map((i) => `- #${i.number} — ${i.title}`).slice(0, 150).join("\n");
  const prompt = renderPrompt("coordinator", { PROTECTED_PATHS: (repoConfig.forbiddenGatePaths || []).join(", ") || "none extra",
    REPO: repoFull,
    BRANCH: repoConfig.defaultBranch || "main",
    MAIN_SHA: main.sha.slice(0, 9),
    ISSUES: candidates.map((i) => `### #${i.number}: ${i.title}\n${String(i.body || "").slice(0, 3000)}`).join("\n\n"),
    OPEN_ISSUES: openTitles,
  });
  const res = await agent({ config, state, logger, role: "verifier", tier: "standard", prompt, worktreePath: main.path, baseRepoPath: main.basePath, readOnly: true });
  if (!res.ok) return { ...run, error: res.rateLimited ? "all CLIs are rate-limited" : "the coordinator run failed" };
  const verdicts = new Map((extractFinalJson(res.stdout)?.issues || []).map((v) => [Number(v.number), v]));
  for (const issue of candidates) {
    const v = verdicts.get(issue.number);
    if (!v) continue;
    // Needs protected CI/config files (e.g. registering a queue in scripts/ci-ensure-queues.mjs): without the
    // ci/tooling label Gate A would block or revert it, so ask the owner for the label before building.
    const protectedFiles = (Array.isArray(v.protected_files) ? v.protected_files : []).map(String).filter(Boolean).slice(0, 5);
    const issueLabelNames = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
    if (protectedFiles.length && !issueLabelNames.some((l) => l === "ci" || l === "tooling")) {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [labels.needsApproval] }).catch(() => {});
      await api.commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Coordinator: needs the \`tooling\` label before building\n\nThis work has to change protected CI/config files: ${protectedFiles.map((f) => `\`${f}\``).join(", ")}. ${String(v.notes || "").slice(0, 400)}\n\nAdd the \`tooling\` label to allow it (then approve), or tell the factory how to proceed without those files.`).catch(() => {});
      store.data.issues[`${repoFull}#${issue.number}`] = { repo: repoFull, number: issue.number, ready: false, needsDecision: "tooling label", analyzedAt: new Date().toISOString(), mainSha: main.sha };
      run.decisions++;
      continue;
    }
    // Too large for one reviewable PR: split into parts (queued); the original becomes their epic.
    const parts = (Array.isArray(v.split) ? v.split : []).filter((p) => p?.title).slice(0, 5);
    // An issue whose work already exists (an implementation that reached a pull request, or saved progress) is
    // finished from there, not re-planned as new issues: splitting #1350 after its pull request was closed for a
    // conflict left a complete, reviewed implementation with nothing pointing at it.
    const hasWork = workAlreadyDone(state?.getItem?.(repoFull, issue.number));
    if (parts.length >= 2 && hasWork) logger?.info?.("coordinator_split_skipped_work_exists", { issue: issue.number, why: hasWork });
    if (parts.length >= 2 && !hasWork) {
      const keep = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter((l) => !String(l).startsWith("factory:") && l !== labels.needsApproval && l !== "epic");
      const made = [];
      for (const [i, p] of parts.entries()) {
        const m = await api
          .createIssue(repoConfig.owner, repoConfig.name, {
            title: String(p.title).slice(0, 200),
            body: `${String(p.body || "").trim()}\n\nPart ${i + 1} of ${parts.length}, split from #${issue.number} by the coordinator (one reviewable PR each).${made.length && p.after_previous ? `\n\nDepends on #${made.at(-1)}` : ""}`,
            labels: [...new Set([...keep, labels.queued])],
          })
          .catch(() => null);
        if (m?.number) made.push(m.number);
      }
      if (made.length) {
        await api.editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: ["epic"], remove: [labels.queued] }).catch(() => {});
        await api.commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Split into ${made.length} smaller issues\n\nToo large for one reviewable PR, so the coordinator split it: ${made.map((n) => `#${n}`).join(", ")}. This issue now tracks them.`).catch(() => {});
        store.data.issues[`${repoFull}#${issue.number}`] = { repo: repoFull, number: issue.number, ready: false, splitInto: made, analyzedAt: new Date().toISOString(), mainSha: main.sha };
        run.split = (run.split || 0) + 1;
        continue;
      }
    }
    const dup = Number(v.duplicate_of);
    if (Number.isInteger(dup) && dup > 0 && dup !== issue.number) {
      const known = await api.fetchIssueStates(repoConfig.owner, repoConfig.name, [dup]).catch(() => new Map());
      if (known.get?.(dup)) {
        await closeAsDuplicate(issue, dup, String(v.notes || "the coordinator found it covers the same work.").slice(0, 400));
        continue;
      }
    }
    const names = (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)).filter((l) => !String(l).startsWith("factory:") && l !== labels.needsApproval);
    const already = new Set(parseDependencies(issue.body || "", issue.number));
    let deps = (Array.isArray(v.depends_on) ? v.depends_on : []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n !== issue.number);
    if (deps.length) {
      const states = await api.fetchIssueStates(repoConfig.owner, repoConfig.name, deps).catch(() => new Map());
      deps = deps.filter((n) => (states.get ? states.get(n) : states[n]) === "OPEN");
    }
    for (const p of (Array.isArray(v.missing_prerequisites) ? v.missing_prerequisites : []).filter((p) => p?.title).slice(0, 2)) {
      const made = await api.createIssue(repoConfig.owner, repoConfig.name, {
        title: String(p.title).slice(0, 200),
        body: `${String(p.body || "").trim()}\n\nNeeded by #${issue.number} (found by the factory's coordinator before building it).`,
        labels: [...new Set([...names, labels.queued])],
      }).catch(() => null);
      if (made?.number) {
        deps.push(made.number);
        run.created++;
      }
    }
    const newDeps = deps.filter((n) => !already.has(n));
    if (newDeps.length) {
      const current = await api.fetchIssueForUpdate(repoConfig.owner, repoConfig.name, issue.number).catch(() => null);
      if (current) await api.editIssueBody(repoConfig.owner, repoConfig.name, issue.number, withDependencies(current.body, newDeps)).catch(() => {});
      await api.commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Coordinator: waiting for ${newDeps.map((n) => `#${n}`).join(", ")}\n\n${String(v.notes || "").slice(0, 600)}\n\nThe factory builds those first and starts this issue once they are closed.`).catch(() => {});
      run.declared++;
    }
    const question = String(v.needs_decision || "").trim();
    if (question) {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, issue.number, { add: [labels.needsApproval] }).catch(() => {});
      await api.commentOnIssue(repoConfig.owner, repoConfig.name, issue.number, `### Coordinator: needs your decision before building\n\n${question.slice(0, 1500)}\n\nAnswer in Mission Control (Approve with instructions) and the factory picks it up.`).catch(() => {});
      run.decisions++;
    }
    store.data.issues[`${repoFull}#${issue.number}`] = {
      repo: repoFull,
      number: issue.number,
      ready: Boolean(v.ready) && deps.length === 0 && !question,
      dependsOn: deps,
      needsDecision: question,
      notes: String(v.notes || "").slice(0, 400),
      analyzedAt: new Date().toISOString(),
      mainSha: main.sha,
    };
  }
  // Backlog triage: a few unqueued issues per run are checked for readiness and proposed in "Needs you"
  // (nothing changes on GitHub until the owner queues them).
  if (process.env.FACTORY_TRIAGE_BACKLOG !== "false" && isOn(config.runtime.stateFile, "triage") && api.fetchOpenIssues) {
    const skipLabels = new Set([labels.queued, labels.inProgress, labels.blocked, labels.needsApproval, labels.readyForReview, "epic", "deferred", "maintain:drift"]);
    const open = await api.fetchOpenIssues(repoConfig.owner, repoConfig.name, 300).catch(() => []);
    const fresh = (n) => {
      const t = store.data.issues[`${repoFull}#${n}`]?.triagedAt;
      return t && Date.now() - Date.parse(t) < 7 * 86_400_000;
    };
    const batch = open.filter((i) => !(i.labels || []).some((l) => skipLabels.has(l)) && !parkedBy(i.labels || [], parked) && !fresh(i.number)).slice(0, Number(process.env.FACTORY_TRIAGE_BATCH) || 3);
    if (batch.length) {
      const tres = await agent({
        config, state, logger, role: "verifier", tier: "fast", readOnly: true, driverOrder: helperDriverOrder(config), worktreePath: main.path, baseRepoPath: main.basePath,
        prompt: renderPrompt("coordinator", { PROTECTED_PATHS: (repoConfig.forbiddenGatePaths || []).join(", ") || "none extra", REPO: repoFull, BRANCH: repoConfig.defaultBranch || "main", MAIN_SHA: main.sha.slice(0, 9), ISSUES: batch.map((i) => `### #${i.number}: ${i.title}\n${String(i.body || "").slice(0, 2500)}`).join("\n\n"), OPEN_ISSUES: open.map((i) => `- #${i.number} — ${i.title}`).slice(0, 150).join("\n") }),
      });
      if (tres.ok) {
        const tv = new Map((extractFinalJson(tres.stdout)?.issues || []).map((x) => [Number(x.number), x]));
        for (const i of batch) {
          const x = tv.get(i.number);
          const key = `${repoFull}#${i.number}`;
          store.data.issues[key] = {
            ...(store.data.issues[key] || { repo: repoFull, number: i.number }),
            title: i.title,
            triagedAt: new Date().toISOString(),
            triage: !x ? "unknown" : x.duplicate_of ? "duplicate" : x.needs_decision ? "decision" : (x.depends_on || []).length ? "waiting" : x.ready ? "ready" : "not_ready",
            triageNotes: String(x?.notes || x?.needs_decision || "").slice(0, 300),
          };
        }
        run.triaged = batch.length;
      }
    }
  }
  store.data.queueSig = { ...(store.data.queueSig || {}), [repoFull]: queueSig };
  store.data.runs = [...store.data.runs.slice(-20), run];
  store.save();
  logger?.info?.("coordinator_run", run);
  return run;
}

/** Unqueued issues the coordinator found ready to build (proposed in "Needs you" for bulk queueing). */
export function readyToQueue(stateFile, repoFull) {
  try {
    return Object.values(storeFor(stateFile).data.issues).filter((i) => i.repo === repoFull && i.triage === "ready").map((i) => ({ number: i.number, title: i.title || "", notes: i.triageNotes || "" }));
  } catch {
    return [];
  }
}

const FACTORY_COMMENT = /^(<!-- factory|### (Factory|Claimed|Auto-Clarified|Coordinator|Waiting for prerequisites|Back in the queue|Design decision needed|Research proposal|Merged by the owner|Closed via Mission Control|Closed after|Owner Approval \(via Mission Control\)|Post-Merge|After-deploy|Being redesigned|Superseded|Picked up your decision|Deferred, per|Closed, per|Split into|Independent Verification)|Factory PR #|Closing PR #|Closing:|Duplicate of #|Opened #|CI on PR #)/;

/**
 * Read the owner's answers on issues waiting for them: the latest human (non-factory) comment is classified
 * as approve, defer, close or question, and applied. Each comment is handled once.
 */
export async function readOwnerDecisions({ config, repoConfig, store, agent, api, logger = null, state = null, limit = 8, parked = [] }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const labels = config.labels;
  const waiting = await api.fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, labels.needsApproval);
  const seen = (store.data.decisionsSeen ||= {});
  const batch = [];
  for (const issue of waiting) {
    if (batch.length >= limit) break;
    if (parkedBy(issue.labels || [], parked)) continue;
    const comments = (await api.fetchIssueComments(repoConfig.owner, repoConfig.name, issue.number, 10).catch(() => [])) || [];
    const owner = [...comments].reverse().find((x) => x.body?.trim() && !isFactoryComment(x) && !FACTORY_COMMENT.test(x.body.trim()));
    if (!owner || seen[`${repoFull}#${issue.number}`] === owner.createdAt) continue;
    batch.push({ issue, comment: owner });
  }
  if (!batch.length) return [];
  const res = await agent({
    config, state, logger, role: "verifier", tier: "fast", readOnly: true, driverOrder: helperDriverOrder(config), worktreePath: config.runtime.reposDir, baseRepoPath: config.runtime.reposDir,
    prompt: renderPrompt("owner-decisions", { REPO: repoFull, ISSUES: batch.map((b) => `### #${b.issue.number}: ${b.issue.title}\nOwner's latest comment (${b.comment.createdAt}):\n${String(b.comment.body).slice(0, 1500)}`).join("\n\n") }),
  });
  if (!res.ok) return [];
  const decisions = new Map((extractFinalJson(res.stdout)?.decisions || []).map((d) => [Number(d.number), d]));
  const applied = [];
  for (const b of batch) {
    const d = decisions.get(b.issue.number);
    seen[`${repoFull}#${b.issue.number}`] = b.comment.createdAt;
    const why = String(d?.reason || "").replace(/\s+/g, " ").slice(0, 400);
    if (d?.decision === "approve") {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, b.issue.number, { add: [labels.queued], remove: [labels.needsApproval] }).catch(() => {});
      await api.commentOnIssue(repoConfig.owner, repoConfig.name, b.issue.number, `### Picked up your decision\n\nApproved${why ? `: ${why}` : ""}. Back in the queue.`).catch(() => {});
    } else if (d?.decision === "defer") {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, b.issue.number, { add: ["deferred"], remove: [labels.needsApproval, labels.queued, labels.blocked] }).catch(() => {});
      await api.commentOnIssue(repoConfig.owner, repoConfig.name, b.issue.number, `### Deferred, per your decision\n\n${why || "Not now."} Remove the \`deferred\` label to bring it back.`).catch(() => {});
    } else if (d?.decision === "close") {
      await api.closeIssue(repoConfig.owner, repoConfig.name, b.issue.number, `### Closed, per your decision\n\n${why || "Closed as you asked."}`).catch(() => {});
    } else continue;
    applied.push({ issue: b.issue.number, decision: d.decision });
    // What the autonomy policy learns from: this kind of question, answered this way.
    recordOwnerDecision(config.runtime.stateFile, { repo: repoFull, issue: b.issue.number, category: classifyQuestion(`${b.issue.title || ""}\n${b.issue.body || ""}`), decision: d.decision });
  }
  store.save();
  if (applied.length) logger?.info?.("owner_decisions_applied", { repo: repoFull, applied });
  return applied;
}

/** Whether the coordinator posted a research proposal for this issue (approving it allows the design document). */
export function hasResearchProposal(stateFile, repoFull, issueNumber) {
  try {
    return Boolean(storeFor(stateFile).data.issues[`${repoFull}#${issueNumber}`]?.researchProposalAt);
  } catch {
    return false;
  }
}

/** The owner acted on issues the coordinator proposed ("ready to queue"): stop proposing them. */
export function markTriage(stateFile, repoFull, numbers, status) {
  try {
    const store = storeFor(stateFile);
    for (const n of numbers) {
      const key = `${repoFull}#${n}`;
      if (store.data.issues[key]) store.data.issues[key].triage = status;
    }
    store.save();
  } catch {
    // nothing proposed
  }
}

/**
 * Why an issue must not be split into new issues: work on it already exists. Empty string when it can be split.
 * @param {any} item the factory's record of the issue
 */
export function workAlreadyDone(item) {
  if (!item) return "";
  if (item.previousWork?.branch) return `its work is kept on ${item.previousWork.branch}`;
  if (item.rebuiltFromPr) return `it is being rebuilt from pull request #${item.rebuiltFromPr}`;
  if (item.prNumber) return `it has pull request #${item.prNumber}`;
  if (item.implCompleted) return "its implementation is finished";
  if (item.checkpointSha) return "it has saved progress";
  return "";
}
