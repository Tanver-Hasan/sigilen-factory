import fs from "node:fs";
import path from "node:path";
import { FACTORY_ROOT } from "./config.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { applyRuleOverrides, approvedRulesMarkdown, ruleStoreFor } from "./rule-store.mjs";

const clean = (text) =>
  String(text || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^#+\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

/**
 * Project rules every implementer, fixer and verifier follows, like Bugbot/Devin repo rules:
 * curated rules learned from the repo's review history (rules/review/<repo>.md), the repo's own
 * .factory/review-rules.md, and findings that keep recurring (learned automatically from lessons).
 */
/** @param {{ repoConfig?: any, stateFile?: string | null, worktreePath?: string | null, maxChars?: number }} [params] */
export function projectRules({ repoConfig, stateFile = null, worktreePath = null, maxChars = 12_000 } = {}) {
  // Ablation (eval:ablate): replay with the project rules left out to measure whether they help.
  if (process.env.FACTORY_DISABLE_PROJECT_RULES === "true") return "";
  const parts = [];
  const curated = repoConfig?.name ? path.join(FACTORY_ROOT, "rules", "review", `${repoConfig.name}.md`) : null;
  if (curated && fs.existsSync(curated)) {
    let text = fs.readFileSync(curated, "utf8").trim();
    try {
      if (stateFile && repoConfig?.owner) text = applyRuleOverrides(text, ruleStoreFor(stateFile).overridesFor(`${repoConfig.owner}/${repoConfig.name}`));
    } catch {
      // no overrides
    }
    parts.push(text);
  }
  const inRepo = worktreePath ? path.join(worktreePath, ".factory", "review-rules.md") : null;
  const repoText = inRepo && fs.existsSync(inRepo) ? fs.readFileSync(inRepo, "utf8").trim() : "";
  if (repoText) parts.push(repoText);
  if (stateFile && repoConfig?.owner) {
    try {
      const approved = approvedRulesMarkdown(ruleStoreFor(stateFile), `${repoConfig.owner}/${repoConfig.name}`)
        .split("\n")
        .filter((line) => !repoText || !line.startsWith("- **") || !repoText.includes(line.slice(4, line.indexOf("**", 4))))
        .join("\n");
      if (approved.includes("- **")) parts.push(approved);
    } catch {
      // no learned rules yet
    }
  }
  const learned = learnedRules(repoConfig, stateFile);
  if (learned) parts.push(learned);
  const text = parts.join("\n\n").trim();
  if (!text) return "(no project rules yet)";
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…(truncated)` : text;
}

/** Lessons seen at least twice (PR review findings, CI failures, Gate B defects) become rules. */
export function learnedRules(repoConfig, stateFile, { minCount = 2, limit = 15 } = {}) {
  if (!stateFile || !repoConfig?.owner) return "";
  try {
    const store = new LessonsAndEvalsStore(path.join(path.dirname(stateFile), "lessons.json"));
    const recurring = store
      .getGraduationCandidates(`${repoConfig.owner}/${repoConfig.name}`, { minCount })
      .sort((a, b) => (b.count || 1) - (a.count || 1))
      .slice(0, limit);
    if (recurring.length === 0) return "";
    return [
      "## Learned automatically (findings that keep recurring in this repo)",
      ...recurring.map((l) => `- ${clean(l.rule)} (seen ${l.count || l.issues?.length || minCount}×, from ${l.source || "review"})`),
    ].join("\n");
  } catch {
    return "";
  }
}

/** Rule-like lines in a rules document: bullets and rule headings. */
export function countRules(text) {
  return String(text || "").split("\n").filter((l) => /^\s*(?:- |### )/.test(l)).length;
}

/** Semgrep rules Gate A applies to this repo (factory baseline + this repo's factory rules). */
export function semgrepRuleCount(repoConfig) {
  const root = path.join(FACTORY_ROOT, "rules", "semgrep");
  const count = (dir) =>
    fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).reduce((n, f) => n + (fs.readFileSync(path.join(dir, f), "utf8").match(/^\s*- id:/gm) || []).length, 0)
      : 0;
  return count(root) + (repoConfig?.name ? count(path.join(root, "repos", repoConfig.name)) : 0);
}

/** Totals for the SDLC diagram's rules strip. */
/** @param {{ repoConfig: any, stateFile?: string | null }} params */
export function rulesSummary({ repoConfig, stateFile = null }) {
  let pending = 0;
  let approved = 0;
  try {
    const store = ruleStoreFor(stateFile);
    const list = store.list(`${repoConfig.owner}/${repoConfig.name}`);
    pending = list.filter((p) => p.status === "pending").length;
    approved = list.filter((p) => p.status === "approved").length;
  } catch {
    // no learned rules yet
  }
  return { projectRules: countRules(projectRules({ repoConfig, stateFile })), semgrepRules: semgrepRuleCount(repoConfig), pending, approved };
}

/**
 * Report the Factory Bugbot's result on the PR head as a "Factory Bugbot" status: its Semgrep rules ran in
 * Gate A and Gate B checked the project rules, both passing, or this would not be pushed. Never throws.
 */
export async function postBugbotStatus({ repoConfig, worktreePath, stateFile = null, setStatus, runGit }) {
  try {
    const sha = String((await runGit(["-C", worktreePath, "rev-parse", "HEAD"])).stdout || "").trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return false;
    const project = countRules(projectRules({ repoConfig, stateFile, worktreePath }));
    await setStatus(repoConfig.owner, repoConfig.name, sha, {
      state: "success",
      context: "Factory Bugbot",
      description: `${semgrepRuleCount(repoConfig)} Semgrep rules: no new findings · ${project} project rules: none broken`,
    });
    return true;
  } catch {
    return false;
  }
}
