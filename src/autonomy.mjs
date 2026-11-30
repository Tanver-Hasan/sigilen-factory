// Autonomy policy: which decisions the factory takes on its own and which always wait for the owner (after AWS's
// agentic scoping matrix: autonomy is an explicit, per-action setting with matching controls; and OpenAI's harness
// engineering: escalate to a human only when judgment is required). Per repo, in config/repos.json "autonomy":
//   { "learnFromDecisions": true, "learnMinAgreeing": 3, "decisionTimeoutHours": 72, "timeoutAction": "defer",
//     "alwaysAsk": ["crypto", "dependency", "infrastructure", "secrets", "scope"] }
// - Learned decisions: when the owner has answered the same kind of question the same way N times in a row (and never
//   the other way), the next one is answered that way automatically, with an audit comment that says how to undo it.
// - Timeout: a question nobody answered for decisionTimeoutHours gets the safe, reversible default (defer: it leaves
//   Needs you and waits under the `deferred` label; removing the label brings it back). Never for alwaysAsk kinds.
// Every automatic decision is recorded and listed in the daily digest.
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_AUTONOMY = {
  learnFromDecisions: true,
  learnMinAgreeing: 3,
  decisionTimeoutHours: 72,
  timeoutAction: "defer",
  alwaysAsk: ["crypto", "dependency", "infrastructure", "secrets", "scope"],
};

export function autonomyPolicy(repoConfig) {
  return { ...DEFAULT_AUTONOMY, ...(repoConfig?.autonomy || {}) };
}

/** The kind of question, from its words: decisions about these kinds always need the owner by default. */
export function classifyQuestion(text = "") {
  const t = String(text).toLowerCase();
  if (/\b(crypto|cipher|signing|signature algorithm|hash(ing)? algorithm|fips|tls|aead|key exchange|password hash)/.test(t)) return "crypto";
  if (/\b(new dependency|add(ing)? (a )?(package|dependency|library)|lockfile|pnpm add|npm install|go\.mod)/.test(t)) return "dependency";
  if (/\b(production|wrangler deploy|dns|terraform|iam|kms|remote migration|--remote|infrastructure|rotate)/.test(t)) return "infrastructure";
  if (/\b(secret|credential|api key|token value)/.test(t)) return "secrets";
  if (/\b(scope|product decision|pricing|naming|ux|user experience|which option|should we|out of scope|roadmap)/.test(t)) return "scope";
  return "technical";
}

const fileFor = (stateFile) => path.join(path.dirname(stateFile), "owner-decisions.json");
function read(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(stateFile), "utf8"));
  } catch {
    return { decisions: [], automatic: [] };
  }
}
function write(stateFile, data) {
  fs.mkdirSync(path.dirname(fileFor(stateFile)), { recursive: true });
  fs.writeFileSync(fileFor(stateFile), JSON.stringify(data, null, 2));
}

/** An owner decision (approve, defer, close) on a question of a kind: what the factory learns from. */
export function recordOwnerDecision(stateFile, { repo, issue, category, decision, at = new Date().toISOString() }) {
  if (!stateFile || !decision) return;
  const data = read(stateFile);
  data.decisions = [...(data.decisions || []), { repo, issue, category, decision, at }].slice(-500);
  write(stateFile, data);
}

/** The decision the owner made the last N times for this kind of question, when all N agree and none disagree. */
export function learnedDecision(stateFile, { repo, category, minAgreeing = DEFAULT_AUTONOMY.learnMinAgreeing }) {
  const mine = (read(stateFile).decisions || []).filter((d) => d.repo === repo && d.category === category);
  if (mine.length < minAgreeing) return null;
  const recent = mine.slice(-10);
  const last = recent.at(-1).decision;
  return recent.every((d) => d.decision === last) && recent.length >= minAgreeing ? last : null;
}

/** What to do with one waiting decision now: { action: "approve" | "defer" | null, why }. */
export function decideAutomatically({ entry, policy, stateFile, repo, now = Date.now() }) {
  const category = classifyQuestion(`${entry.title || ""}\n${entry.detail || ""}`);
  if ((policy.alwaysAsk || []).includes(category)) return { action: null, category, why: `${category} questions always wait for you` };
  if (policy.learnFromDecisions) {
    const learned = learnedDecision(stateFile, { repo, category, minAgreeing: policy.learnMinAgreeing });
    if (learned === "approve" || learned === "defer") return { action: learned, category, why: `you answered the last ${policy.learnMinAgreeing}+ ${category} questions with "${learned}"` };
  }
  const ageHours = typeof entry.ageDays === "number" ? entry.ageDays * 24 : null;
  if (policy.timeoutAction === "defer" && ageHours !== null && ageHours >= policy.decisionTimeoutHours) {
    return { action: "defer", category, why: `no answer for ${Math.round(ageHours)} hours; deferred (reversible: remove the deferred label)` };
  }
  return { action: null, category, why: "" };
}

/**
 * One pass over the decisions waiting in Needs you: applies learned and timed-out decisions and records each one.
 * @param {{ config: any, repoConfig: any, entries: any[], api: { editIssueLabels: Function, commentOnIssue: Function }, logger?: any, now?: number }} input
 */
export async function runAutonomyPass({ config, repoConfig, entries = [], api, logger = null, now = Date.now() }) {
  const policy = autonomyPolicy(repoConfig);
  const repo = `${repoConfig.owner}/${repoConfig.name}`;
  const stateFile = config.runtime.stateFile;
  const labels = config.labels;
  const applied = [];
  for (const entry of entries.filter((e) => e.kind === "decision" && e.issue).slice(0, 10)) {
    const d = decideAutomatically({ entry, policy, stateFile, repo, now });
    if (!d.action) continue;
    if (d.action === "approve") {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, entry.issue, { add: [labels.queued], remove: [labels.needsApproval] }).catch(() => {});
    } else {
      await api.editIssueLabels(repoConfig.owner, repoConfig.name, entry.issue, { add: ["deferred"], remove: [labels.needsApproval, labels.queued] }).catch(() => {});
    }
    await api.commentOnIssue(repoConfig.owner, repoConfig.name, entry.issue, `### Decided automatically: ${d.action}\n\nThe factory's autonomy policy applied "${d.action}" because ${d.why}. To undo: ${d.action === "approve" ? "add `needs-owner-approval` back" : "remove the `deferred` label"}, or reply with your decision.`).catch(() => {});
    const data = read(stateFile);
    data.automatic = [...(data.automatic || []), { repo, issue: entry.issue, action: d.action, category: d.category, why: d.why, at: new Date(now).toISOString() }].slice(-200);
    write(stateFile, data);
    applied.push({ issue: entry.issue, action: d.action, category: d.category });
  }
  if (applied.length) logger?.info?.("autonomy_decisions_applied", { repo, applied });
  return applied;
}

/** Automatic decisions in the last day, for the daily digest. */
export function recentAutomaticDecisions(stateFile, { now = Date.now(), hours = 24 } = {}) {
  return (read(stateFile).automatic || []).filter((a) => now - Date.parse(a.at) < hours * 3_600_000);
}
