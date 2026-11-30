// Unblock research: a blocked issue is not left for the owner by default. A read-only research agent diagnoses the
// block from the factory's evidence and the code, and chooses one next step that plain code then carries out:
// retry with a plan, re-run CI, wait for other issues, ask the owner one precise question, or report a problem with
// the factory itself. Each block is researched once, and an issue is moved on automatically at most
// FACTORY_UNBLOCK_RESEARCH_MAX (2) times, so research can never turn into an endless retry loop.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { knowledgePrefix } from "./project-knowledge.mjs";

export const UNBLOCK_ACTIONS = ["retry_with_plan", "rerun_ci", "wait_for", "needs_owner", "factory_problem"];
// Blocks the factory never retries on its own: tampering with gates or CI config, secrets, security findings.
const NEVER_AUTO = /gate-integrity|forbidden gate\/config|looks like a secret|security gate|security finding/i;
// Questions the factory never answers for the owner (the implementer's hard-stop list): cryptography, new
// dependencies, secrets and production infrastructure.
const OWNER_ONLY = /cryptograph|signing algorithm|hashing algorithm|\bFIPS\b|TLS mode|AEAD|new (?:npm|go|runtime) dependenc|add(?:ing)? a (?:new )?dependenc|pnpm-lock|go\.mod|rotat(?:e|ing) (?:a |the )?secret|production (?:cloudflare|aws|infrastructure)|remote migration|--remote\b/i;

/** Stages on which the research agent is consulted before anything reaches the owner. */
export const RESEARCH_STAGES = ["blocked", "needs_owner_approval"];

const line = (v, max = 400) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (v, max, each = 400) => (Array.isArray(v) ? v : []).map((x) => line(x, each)).filter(Boolean).slice(0, max);

export const unblockResearchEnabled = (env = process.env) => env.FACTORY_UNBLOCK_RESEARCH !== "false";
export const unblockResearchMax = (env = process.env) => Math.max(0, Number(env.FACTORY_UNBLOCK_RESEARCH_MAX ?? 2) || 0);

/** A stable key for one block (its reason, without numbers that change between attempts). */
export function blockKey(reason) {
  const text = String(reason || "").toLowerCase().replace(/[0-9a-f]{7,40}/g, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").slice(0, 400);
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/**
 * Blocked issues that have not been researched for their current block and have automatic moves left.
 * @param {{ items?: any[], repoFull: string, live?: Set<number>, max?: number }} params
 */
export function selectUnblockCandidates({ items = [], repoFull, live = new Set(), max = unblockResearchMax() }) {
  return items
    .filter((it) => it.repo === repoFull && RESEARCH_STAGES.includes(it.stage) && !it.deferred && !it.redesigning && String(it.reason || "").trim())
    .filter((it) => !live.has(it.issueNumber))
    .filter((it) => it.unblock?.key !== blockKey(it.reason))
    .filter((it) => (it.unblock?.moves || 0) < max)
    // A blocked issue that other issues wait for goes first: unblocking it moves a whole chain.
    .sort((a, b) => (b.holdsUp?.length || 0) - (a.holdsUp?.length || 0) || String(a.updatedAt || "").localeCompare(String(b.updatedAt || "")));
}

const inFlight = new Set();
/** Issues the research agent is working on at this moment. */
export const researchInFlight = () => new Set(inFlight);

let cachedBuildId = null;
/** Which build of the factory is running: changes with every deploy (FACTORY_BUILD_ID overrides it). */
export function factoryBuildId(env = process.env) {
  if (env.FACTORY_BUILD_ID) return String(env.FACTORY_BUILD_ID);
  if (cachedBuildId !== null) return cachedBuildId;
  try {
    cachedBuildId = crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex").slice(0, 12);
  } catch {
    cachedBuildId = "";
  }
  return cachedBuildId;
}

/**
 * Blocks the research agent put down to the factory itself, still the same block, on a factory build other than
 * the one that diagnosed them, and not yet retried for that reason. Nothing follows that verdict otherwise.
 * @param {{ items?: any[], repoFull: string, build: string, live?: Set<number>, max?: number }} params
 */
export function selectFactoryFaultRetries({ items = [], repoFull, build, live = new Set(), max = 1 }) {
  if (!build) return [];
  return items
    .filter((it) => it.repo === repoFull && it.stage === "blocked" && !it.deferred && !it.redesigning && !live.has(it.issueNumber))
    .filter((it) => it.unblock?.action === "factory_problem" && it.unblock.key === blockKey(it.reason))
    .filter((it) => it.unblock.build !== build && (it.unblock.buildRetries || 0) < max);
}

/**
 * Put those issues back to work, once each, saying why on the issue. A block that comes back the same way stays
 * blocked for the owner (same block key, so no new research; retry already used).
 * @param {{ config: any, repoConfig: any, state: any, api: any, build: string, live?: Set<number>, logger?: any, limit?: number }} params
 */
export async function retryFactoryFaults({ config, repoConfig, state, api, build, live = new Set(), logger = null, limit = 3 }) {
  if (process.env.FACTORY_FAULT_RETRY === "false" || process.env.FACTORY_DRY_RUN === "true") return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const L = config.labels;
  const done = [];
  for (const item of selectFactoryFaultRetries({ items: state.listItems?.() || [], repoFull, build, live }).slice(0, limit)) {
    const n = item.issueNumber;
    const cause = String(item.unblock.rootCause || "").replace(/\s+/g, " ").slice(0, 600);
    const body = [
      "### Factory: trying again after a factory update",
      "",
      "The research agent found the factory itself at fault for this block, not the change:",
      "",
      `> ${cause || "(no cause was recorded)"}`,
      "",
      "The factory has been updated since then, so this issue is tried once more. If it stops the same way again it stays blocked for the owner.",
    ].join("\n");
    await Promise.resolve(api.commentOnIssue(repoConfig.owner, repoConfig.name, n, body)).catch(() => {});
    await Promise.resolve(api.editIssueLabels(repoConfig.owner, repoConfig.name, n, { add: item.prNumber ? [] : [L.queued], remove: [L.blocked, L.inProgress] })).catch(() => {});
    state.upsertItem(repoFull, n, {
      unblock: { ...item.unblock, build, buildRetries: (item.unblock.buildRetries || 0) + 1, retriedAt: new Date().toISOString() },
      stage: item.prNumber ? "pr_open" : "approved",
      shepherdRetries: 0,
      failures: [],
      fixRejections: [],
      reason: "",
    });
    state.recordEvent?.(repoFull, n, "factory_fault_retry", { build });
    logger?.info?.("factory_fault_retry", { issue: n, build });
    done.push(n);
  }
  return done;
}

/** A parsed, bounded diagnosis; null when the output names no valid action. */
export function normalizeDiagnosis(json) {
  if (!json || typeof json !== "object") return null;
  const action = String(json.action || "").trim();
  if (!UNBLOCK_ACTIONS.includes(action)) return null;
  const gap = json.harness_gap && line(json.harness_gap.detail) ? { kind: line(json.harness_gap.kind, 40) || "other", detail: line(json.harness_gap.detail), suggestion: line(json.harness_gap.suggestion, 300) } : null;
  return {
    rootCause: line(json.root_cause, 700),
    evidence: list(json.evidence, 6, 300),
    action,
    confidence: ["high", "medium", "low"].includes(String(json.confidence)) ? String(json.confidence) : "medium",
    plan: list(json.plan, 12, 500),
    waitFor: (Array.isArray(json.wait_for) ? json.wait_for : []).map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 6),
    question: line(json.question, 400),
    recommendation: line(json.recommendation, 500),
    options: list(json.options, 3, 200),
    harnessGap: gap,
    lesson: line(json.lesson, 400),
  };
}

/**
 * What the factory actually does with a diagnosis. Plain code has the last word: an action that lacks what it needs,
 * that does not fit the issue (re-running CI without a PR), that the block's kind forbids, or that the agent itself
 * is unsure about, becomes a question for the owner.
 */
export function decideUnblock(diagnosis, item, { openIssues = null, evidence = null } = {}) {
  const ask = (why) => ({ action: "needs_owner", downgraded: why });
  if (!diagnosis) return ask("the research run returned no usable diagnosis");
  const reason = String(item?.reason || "");
  if (diagnosis.action === "needs_owner" || diagnosis.action === "factory_problem") return { action: diagnosis.action };
  if (NEVER_AUTO.test(reason)) return ask("this kind of block (gate integrity, secrets, security) is never retried automatically");
  if (item?.stage === "needs_owner_approval" && OWNER_ONLY.test(reason)) return ask("cryptography, new dependencies, secrets and production infrastructure are always the owner's decision");
  if (diagnosis.confidence === "low") return ask("the research agent's confidence was low");
  // The diagnosis rests on files: when it cites several and not one of them exists, it is not acted on.
  if (evidence && evidence.cited >= 2 && evidence.found === 0) return ask("none of the files it cited as evidence exists in the repository or the change");
  if (diagnosis.action === "retry_with_plan") return diagnosis.plan.length > 0 ? { action: "retry_with_plan" } : ask("no plan was given for the retry");
  if (diagnosis.action === "rerun_ci") return item?.prNumber ? { action: "rerun_ci" } : ask("there is no pull request to re-run CI on");
  if (diagnosis.action === "wait_for") {
    const waitFor = diagnosis.waitFor.filter((n) => n !== item?.issueNumber && (!openIssues || openIssues.has(n)));
    return waitFor.length > 0 ? { action: "wait_for", waitFor } : ask("none of the issues it named is open");
  }
  return ask("unknown action");
}

/**
 * Verify the diagnosis's evidence with plain code: each entry that starts with a repository path is checked against
 * the checkout and the issue's own changed files. Returns how many paths were cited and how many exist.
 * @param {string[]} evidence
 * @param {string} checkoutPath
 * @param {string[]} [changedFiles]
 */
export function checkEvidencePaths(evidence = [], checkoutPath = "", changedFiles = []) {
  const changed = new Set(changedFiles.map((f) => String(f).replace(/^\.?\//, "")));
  let cited = 0;
  let found = 0;
  for (const entry of evidence) {
    const m = String(entry).match(/^`?((?:[\w@.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)/);
    if (!m) continue;
    const rel = m[1].replace(/^\.?\//, "");
    if (rel.includes("..")) continue;
    cited += 1;
    if (changed.has(rel) || (checkoutPath && fs.existsSync(path.join(checkoutPath, rel)))) found += 1;
  }
  return { cited, found };
}

/** The evidence section of the prompt: everything the factory knows about the block, bounded. */
export function buildEvidence({ item, cause = "", failures = "", outputs = [] }) {
  const asked = item.stage === "needs_owner_approval";
  const parts = [`### ${asked ? "The question an agent stopped to ask the owner" : `Why the factory stopped (${cause || "unclassified"})`}\n${String(item.reason || "").slice(0, 3000)}`];
  if (asked) {
    parts.push(
      "### What to do with the question\nFirst decide whether the repository already answers it: its code, its conventions, its design documents, how the same choice was made elsewhere. If it does, choose `retry_with_plan`: make the decision in step 1 of the plan, naming the file that settles it, then continue with the work. Choose `needs_owner` only for a real product, security or contract choice the repository does not settle, and give your recommendation and the options."
    );
  }
  parts.push(`### State\n- Stage history: fix retries ${item.fixRetries || 0}, verify cycles ${item.verifyCycles || 0}, earlier automatic moves ${item.unblock?.moves || 0}\n- Pull request: ${item.prNumber ? `#${item.prNumber}` : "none"}\n- Changed so far: ${item.linesChanged || 0} lines in ${(item.changedFiles || []).length} files${(item.changedFiles || []).length ? ` (${(item.changedFiles || []).slice(0, 15).join(", ")})` : ""}\n- Last CLI: ${item.lastDriver || "unknown"}`);
  if (failures) parts.push(`### Earlier failures on this issue\n${String(failures).slice(0, 1500)}`);
  if (Array.isArray(item.fixRejections) && item.fixRejections.length) parts.push(`### Fix attempts that were rejected\n${item.fixRejections.slice(-5).map((r) => `- ${line(typeof r === "string" ? r : r?.reason || JSON.stringify(r), 300)}`).join("\n")}`);
  if (item.gateBLastPlan) parts.push(`### The last rework plan\n${line(typeof item.gateBLastPlan === "string" ? item.gateBLastPlan : JSON.stringify(item.gateBLastPlan), 1500)}`);
  if (item.implSummary) parts.push(`### What the implementer said it did\n${line(item.implSummary, 800)}`);
  if (item.taskBrief?.markdown) parts.push(`### The task brief it was working from\n${String(item.taskBrief.markdown).slice(0, 2500)}`);
  for (const o of outputs.slice(0, 2)) parts.push(`### Tail of an agent run${o.name ? ` (${o.name})` : ""}\n\`\`\`\n${String(o.tail || "").slice(-2500)}\n\`\`\``);
  return parts.join("\n\n").slice(0, 16_000);
}

/** The comment posted on the issue: what was found and what happens next. */
export function formatDiagnosis(diagnosis, decision) {
  const next = {
    retry_with_plan: "The factory is retrying with the plan below.",
    rerun_ci: "The factory is re-running CI on the pull request; nothing in the change needs to be different.",
    wait_for: `The factory is waiting for ${(decision.waitFor || []).map((n) => `#${n}`).join(", ")} and picks this issue up again when they land.`,
    needs_owner: "This needs your decision.",
    factory_problem: "The factory's own setup is at fault. The issue is tried once more, by itself, after the factory has been updated.",
  }[decision.action];
  const out = ["### Why this stopped (research agent)", "", diagnosis?.rootCause || "The research run could not determine the cause.", "", `**Next:** ${next}`];
  if (decision.downgraded) out.push("", `_Not acted on automatically: ${decision.downgraded}._`);
  if (diagnosis?.evidence?.length) out.push("", "**Evidence**", ...diagnosis.evidence.map((e) => `- ${e}`));
  if (decision.action === "retry_with_plan") out.push("", "**Plan for the retry**", ...diagnosis.plan.map((p) => `- ${p.replace(/^\d+[.)]\s*/, "")}`));
  if (decision.action === "needs_owner") {
    if (diagnosis?.question) out.push("", `**Question:** ${diagnosis.question}`);
    if (diagnosis?.recommendation) out.push("", `**Recommendation:** ${diagnosis.recommendation}`);
    if (diagnosis?.options?.length) out.push("", "**Options**", ...diagnosis.options.map((o) => `- ${o}`));
    if (diagnosis?.action === "retry_with_plan" && diagnosis.plan.length) out.push("", "**The plan it proposed** (approve with these as instructions to use it)", ...diagnosis.plan.map((p) => `- ${p.replace(/^\d+[.)]\s*/, "")}`));
  }
  if (diagnosis?.harnessGap) out.push("", `**Factory problem:** ${diagnosis.harnessGap.detail}${diagnosis.harnessGap.suggestion ? ` Fix: ${diagnosis.harnessGap.suggestion}` : ""}`);
  return out.join("\n").slice(0, 6000);
}

/**
 * Research blocked issues (oldest first, `limit` per call) and act on each diagnosis.
 * @param {{ config: any, repoConfig: any, state: any, logger?: any, basePath: string, invoke: Function, extractJson: Function,
 *   api: { editIssueLabels: Function, commentOnIssue: Function, rerunFailedRuns?: Function, fetchIssueStates?: Function },
 *   deferForPrerequisites?: Function, evidenceFor?: (item: any) => { cause?: string, failures?: string, outputs?: any[] },
 *   onLesson?: (repoFull: string, issue: number, lesson: string) => void, onHarnessGap?: (repoFull: string, issue: number, gap: any) => void,
 *   live?: Set<number>, limit?: number, projectKnowledge?: string, takeBudget?: () => boolean, build?: string }} params
 */
export async function researchBlockedIssues({ config, repoConfig, state, logger = null, basePath, invoke, extractJson, api, deferForPrerequisites = null, evidenceFor = () => ({}), planGuard = (plan) => ({ plan, removed: [] }), onLesson = () => {}, onHarnessGap = () => {}, live = new Set(), limit = Number(process.env.FACTORY_UNBLOCK_RESEARCH_BATCH) || 1, projectKnowledge = "", takeBudget = () => true, build = "" }) {
  if (!unblockResearchEnabled()) return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const L = config.labels;
  const done = [];
  for (const item of selectUnblockCandidates({ items: state.listItems?.() || [], repoFull, live }).slice(0, limit)) {
    const n = item.issueNumber;
    const key = blockKey(item.reason);
    // The daily research budget is used up: leave the block for a later pass (or the owner).
    if (!takeBudget()) {
      logger?.info?.("unblock_research_skipped_budget", { issue: n });
      break;
    }
    const prompt = renderPrompt("unblock-research", {
      PROJECT_KNOWLEDGE: knowledgePrefix(projectKnowledge),
      REPO: repoFull,
      BRANCH: repoConfig.defaultBranch || "main",
      RESEARCH_OWNED: (repoConfig.researchOwnedPaths?.paths || []).map((p) => `\`${p}\``).join(", ") || "(none configured)",
      ISSUE_NUMBER: n,
      ISSUE_TITLE: item.title || "",
      ISSUE_BODY: String(item.body || "(the issue text is not stored; read the evidence)").slice(0, 6000),
      EVIDENCE: buildEvidence({ item, ...evidenceFor(item) }),
    });
    logger?.info?.("unblock_research_start", { repo: repoFull, issue: n });
    inFlight.add(n);
    const res = await Promise.resolve(invoke({ config, state, logger, role: "verifier", tier: "high", prompt, worktreePath: basePath, baseRepoPath: basePath, readOnly: true, allowGithubCli: false })).catch((err) => ({ ok: false, stderr: String(err?.message || err) }));
    inFlight.delete(n);
    if (!res?.ok) {
      // The run itself failed (a paused CLI, a crash): the block is not marked as researched, so a later pass tries again.
      logger?.warn?.("unblock_research_failed", { issue: n, error: String(res?.stderr || res?.stdout || "").slice(0, 200) });
      done.push({ issue: n, action: "research_failed" });
      continue;
    }
    const diagnosis = normalizeDiagnosis(extractJson(String(res.stdout || "")));
    if (diagnosis?.plan?.length) {
      const guarded = planGuard(diagnosis.plan, item);
      if (guarded.removed.length > 0) {
        logger?.warn?.("unblock_plan_kept_off_protected_files", { issue: n, files: guarded.removed });
        diagnosis.plan = guarded.plan;
      }
    }
    let openIssues = null;
    if (diagnosis?.action === "wait_for" && diagnosis.waitFor.length && api.fetchIssueStates) {
      const states = await Promise.resolve(api.fetchIssueStates(repoConfig.owner, repoConfig.name, diagnosis.waitFor)).catch(() => null);
      if (states) openIssues = new Set(diagnosis.waitFor.filter((x) => (states.get ? states.get(x) : states[x]) === "OPEN"));
    }
    const evidence = diagnosis ? checkEvidencePaths(diagnosis.evidence, basePath, item.changedFiles || []) : null;
    const decision = decideUnblock(diagnosis, item, { openIssues, evidence });
    const moves = (item.unblock?.moves || 0) + (["retry_with_plan", "rerun_ci", "wait_for"].includes(decision.action) ? 1 : 0);
    const record = { key, at: new Date().toISOString(), action: decision.action, moves, rootCause: diagnosis?.rootCause || "", driver: res.driver || null };
    await Promise.resolve(api.commentOnIssue(repoConfig.owner, repoConfig.name, n, formatDiagnosis(diagnosis, decision))).catch(() => {});
    if (diagnosis?.lesson) onLesson(repoFull, n, diagnosis.lesson);
    if (diagnosis?.harnessGap) onHarnessGap(repoFull, n, diagnosis.harnessGap);

    if (decision.action === "retry_with_plan") {
      const planText = `The research agent diagnosed the last block: ${diagnosis.rootCause}\n\nFollow this plan:\n${diagnosis.plan.map((p, i) => `${i + 1}. ${p.replace(/^\d+[.)]\s*/, "")}`).join("\n")}`;
      await Promise.resolve(api.editIssueLabels(repoConfig.owner, repoConfig.name, n, { add: item.prNumber ? [] : [L.queued], remove: [L.blocked, L.inProgress, L.needsApproval] })).catch(() => {});
      state.upsertItem(repoFull, n, { unblock: record, retryPlan: planText, stage: item.prNumber ? "pr_open" : "approved", shepherdRetries: 0, failures: [], fixRejections: [], reason: "" });
    } else if (decision.action === "rerun_ci") {
      const reran = api.rerunFailedRuns && item.headSha ? await Promise.resolve(api.rerunFailedRuns(repoConfig.owner, repoConfig.name, item.headSha)).catch(() => 0) : 0;
      await Promise.resolve(api.editIssueLabels(repoConfig.owner, repoConfig.name, n, { remove: [L.blocked] })).catch(() => {});
      // Back to PR Pilot, which re-runs a cancelled or failed run itself on its next pass when nothing was re-run here.
      state.upsertItem(repoFull, n, { unblock: { ...record, reran }, stage: "pr_open", shepherdRetries: 0, ciRerunHead: null, ciCancelRerun: null, reason: "" });
    } else if (decision.action === "wait_for" && deferForPrerequisites) {
      state.upsertItem(repoFull, n, { unblock: record });
      await deferForPrerequisites({ config, repoConfig, issue: { number: n, title: item.title || "", labels: item.labels || [] }, state, reason: diagnosis.rootCause, existing: decision.waitFor, log: logger });
    } else {
      if (decision.action === "needs_owner") await Promise.resolve(api.editIssueLabels(repoConfig.owner, repoConfig.name, n, { add: [L.needsApproval] })).catch(() => {});
      // A factory fault remembers which build it was found on: it is retried once after a different build is running.
      state.upsertItem(repoFull, n, { unblock: { ...record, question: diagnosis?.question || "", recommendation: diagnosis?.recommendation || "", ...(decision.action === "factory_problem" ? { build } : {}) } });
    }
    state.recordEvent?.(repoFull, n, "unblock_research", { action: decision.action, proposed: diagnosis?.action || null, confidence: diagnosis?.confidence || null, ...(decision.downgraded ? { downgraded: decision.downgraded } : {}) });
    logger?.info?.("unblock_research_done", { issue: n, action: decision.action, proposed: diagnosis?.action || null, moves });
    done.push({ issue: n, action: decision.action });
  }
  return done;
}
