// Delegated decisions: with FACTORY_DELEGATE_DECISIONS=true the factory answers what used to wait in "Needs you"
// (questions, blocked work, issues ready to queue) itself, records every answer on the issue with how to undo it,
// and keeps only steps that need the owner's own hands (accounts, credentials, money, production changes no agent
// can run) as owner tasks under the `owner-task` label.
import fs from "node:fs";
import path from "node:path";

export const OWNER_TASK_LABEL = "owner-task";
const DECISIONS = new Set(["approve", "close", "defer", "owner_task"]);

/** The delegate's answer, cleaned; null when it gave none we can act on. */
export function parseDelegateDecision(json) {
  const decision = String(json?.decision || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!DECISIONS.has(decision)) return null;
  return { decision, instructions: String(json?.instructions || "").trim().slice(0, 4000), reason: String(json?.reason || "").trim().slice(0, 600) };
}

const fileFor = (stateFile) => path.join(path.dirname(stateFile), "delegated-decisions.json");
function read(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(fileFor(stateFile), "utf8"));
  } catch {
    return { issues: {} };
  }
}

/**
 * May the delegate decide this issue now? Not twice within `cooldownHours`. An issue that came back after
 * `maxRounds` delegated decisions is left to the owner as an owner task: deciding it again would only loop.
 * @returns {"decide" | "wait" | "owner_task"}
 */
export function delegateGuard(stateFile, repo, issue, { now = Date.now(), cooldownHours = 12, maxRounds = 3 } = {}) {
  const rec = read(stateFile).issues?.[`${repo}#${issue}`];
  if (!rec) return "decide";
  if (now - Date.parse(rec.at || "") < cooldownHours * 3_600_000) return "wait";
  return (rec.rounds || 0) >= maxRounds ? "owner_task" : "decide";
}

export function recordDelegated(stateFile, repo, issue, { decision, reason, now = Date.now() }) {
  const data = read(stateFile);
  const key = `${repo}#${issue}`;
  const prev = data.issues?.[key] || {};
  data.issues = { ...(data.issues || {}), [key]: { decision, reason, at: new Date(now).toISOString(), rounds: (prev.rounds || 0) + 1 } };
  fs.mkdirSync(path.dirname(fileFor(stateFile)), { recursive: true });
  fs.writeFileSync(fileFor(stateFile), JSON.stringify(data, null, 2));
}

/** The comment that records a delegated decision on the issue. */
export function delegateComment({ decision, instructions, reason }) {
  const head = { approve: "Approved", close: "Closed", defer: "Deferred", owner_task: "Owner task" }[decision];
  const undo = {
    approve: "To change it, reply on this issue with your decision.",
    close: "To undo, reopen the issue.",
    defer: "To bring it back, remove the `deferred` label.",
    owner_task: `When it is done, remove the \`${OWNER_TASK_LABEL}\` label (or close the issue).`,
  }[decision];
  return [`### Decided by the factory: ${head}`, "", "The owner delegated decisions to the factory; this one was taken on their behalf.", "", instructions ? `**${decision === "owner_task" ? "What you need to do" : "Decision"}:** ${instructions}` : "", reason ? `**Why:** ${reason}` : "", "", undo].filter((l, i, a) => l || a[i - 1]).join("\n");
}

/**
 * Open factory pull requests that duplicate another one for the same issue. One issue keeps one open pull request:
 * the one the factory's record names, or else the most recently updated. An implementer race left a draft on its
 * losing "-alt" branch (#474: #1496 next to #1359). Branches are kept when these are closed.
 * @param {Array<{ number: number, headRefName?: string, updatedAt?: string }>} prs
 * @param {(issue: number) => number | null | undefined} recordedPr
 * @returns {Array<{ number: number, issue: number, keep: number }>}
 */
export function duplicateFactoryPrs(prs, recordedPr = () => null) {
  const byIssue = new Map();
  for (const pr of prs || []) {
    const m = String(pr?.headRefName || "").match(/^factory\/issue-(\d+)-/);
    if (!m) continue;
    const n = Number(m[1]);
    byIssue.set(n, [...(byIssue.get(n) || []), pr]);
  }
  const out = [];
  for (const [issue, list] of byIssue) {
    if (list.length < 2) continue;
    const rec = recordedPr(issue);
    const keep = list.find((p) => p.number === rec) || [...list].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    for (const p of list) if (p.number !== keep.number) out.push({ number: p.number, issue, keep: keep.number });
  }
  return out;
}
