import fs from "node:fs";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";
import { closeIssue, commentOnIssue, createIssue, editIssueBody, editIssueLabels, fetchIssueComments, fetchIssueForUpdate, fetchIssueStates, fetchOpenIssuesByLabel } from "./github.mjs";
import { ensureMainWorktree } from "./main-worktree.mjs";
import { withDependencies } from "./orchestrator.mjs";
import { isResearchTask, parseDependencies } from "./scheduler.mjs";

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
/** @param {{ config: any, repoConfig: any, state: any, logger?: any, limit?: number, agent?: Function, gh?: any, mainWorktree?: Function }} params */
export async function coordinateQueue({ config, repoConfig, state, logger = null, limit = Number(process.env.FACTORY_COORDINATOR_BATCH) || 5, agent = invokeAgent, gh = null, mainWorktree = ensureMainWorktree }) {
  const api = gh || { closeIssue, commentOnIssue, createIssue, editIssueBody, editIssueLabels, fetchIssueComments, fetchIssueForUpdate, fetchIssueStates, fetchOpenIssuesByLabel };
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = storeFor(config.runtime.stateFile);
  const labels = config.labels;
  const queued = await api.fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, labels.queued);
  const main = await mainWorktree(config, repoConfig);
  const busy = new Set((state.listItems?.() || []).filter((it) => it.repo === repoFull && ACTIVE_STAGES.has(it.stage)).map((it) => it.issueNumber));
  const reanalyzeMs = (Number(process.env.FACTORY_COORDINATOR_REANALYZE_HOURS) || 24) * 3_600_000;
  const candidates = queued
    .filter((i) => {
      const names = (i.labels || []).map((l) => (typeof l === "string" ? l : l.name));
      if ([labels.inProgress, labels.blocked, labels.needsApproval, labels.readyForReview, "epic"].some((l) => names.includes(l))) return false;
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
  const prompt = renderPrompt("coordinator", {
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
  store.data.runs = [...store.data.runs.slice(-20), run];
  store.save();
  logger?.info?.("coordinator_run", run);
  return run;
}

/** Whether the coordinator posted a research proposal for this issue (approving it allows the design document). */
export function hasResearchProposal(stateFile, repoFull, issueNumber) {
  try {
    return Boolean(storeFor(stateFile).data.issues[`${repoFull}#${issueNumber}`]?.researchProposalAt);
  } catch {
    return false;
  }
}
