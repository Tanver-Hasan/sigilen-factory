import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { runCmdOrThrow } from "./exec.mjs";
import { extractFinalJson } from "./gates.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { projectRules } from "./project-rules.mjs";
import { ruleStoreFor } from "./rule-store.mjs";

/** Lessons recorded or seen again since the last learning run (newest last). */
export function collectNewFindings({ lessonsStore, ruleStore, repoFull, limit = 60 }) {
  const since = ruleStore.cursor(repoFull);
  return lessonsStore
    .listLessons(repoFull)
    .filter((l) => String(l.lastSeenAt || l.createdAt || "") > since)
    .sort((a, b) => String(a.lastSeenAt || a.createdAt).localeCompare(String(b.lastSeenAt || b.createdAt)))
    .slice(-limit);
}

/**
 * Learn rules from recent findings: a model on your CLIs distils them into general rules (and Semgrep
 * rules where the mistake is a code pattern, validated before they are proposed). Proposals wait for the
 * owner's approval in Mission Control; approved rules go to every implementer, fixer and Gate B.
 */
/** @param {{ config: any, repoConfig: any, state?: any, logger?: any, agent?: Function, semgrepRunner?: Function }} params */
export async function learnRules({ config, repoConfig, state, logger = null, agent = invokeAgent, semgrepRunner = runInSandbox }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const stateFile = config.runtime.stateFile;
  const lessonsStore = new LessonsAndEvalsStore(path.join(path.dirname(stateFile), "lessons.json"));
  const ruleStore = ruleStoreFor(stateFile);
  const findings = collectNewFindings({ lessonsStore, ruleStore, repoFull });
  const minFindings = Number(process.env.FACTORY_RULE_LEARNING_MIN_FINDINGS) || 3;
  if (findings.length < minFindings) return { skipped: true, reason: `${findings.length} new finding(s); waiting for ${minFindings}`, findings: findings.length };

  const basePath = path.join(config.runtime.reposDir, repoConfig.name);
  const cwd = fs.existsSync(basePath) ? basePath : os.tmpdir();
  const pending = ruleStore.list(repoFull).filter((p) => p.status !== "rejected").map((p) => `- ${p.title}`);
  const prompt = renderPrompt("rule-distiller", {
    REPO: repoFull,
    EXISTING_RULES: projectRules({ repoConfig, stateFile, worktreePath: cwd }),
    PENDING: pending.join("\n") || "(none)",
    FINDINGS: findings
      .map((f, i) => `${i + 1}. [${f.source}] seen ${f.count || 1}×${f.issues?.length ? ` (issues ${f.issues.map((n) => `#${n}`).join(", ")})` : ""}: ${String(f.rule).slice(0, 400)}`)
      .join("\n"),
  });
  const res = await agent({ config, state, logger, role: "verifier", tier: "high", prompt, worktreePath: cwd, baseRepoPath: cwd, readOnly: true });
  if (!res.ok) return { skipped: true, reason: res.rateLimited ? "all CLIs are rate-limited" : "the distiller run failed", findings: findings.length };
  const parsed = extractFinalJson(res.stdout) || {};
  const drafts = (parsed.rules || []).filter((d) => d?.title && d?.rule).slice(0, 8);
  // Findings an existing rule should have prevented: measures whether rules work.
  for (const m of Array.isArray(parsed.matches) ? parsed.matches : []) {
    const f = findings[Number(m?.finding) - 1];
    if (f && m?.rule) ruleStore.recordRecurrence(repoFull, String(m.rule).slice(0, 140), f.lastSeenAt || f.createdAt);
  }
  // Proposed edits, merges and retirements of existing rules (starting files included), for approval.
  const updates = (Array.isArray(parsed.updates) ? parsed.updates : [])
    .filter((u) => u?.target && ["edit", "merge", "retire"].includes(u.kind))
    .slice(0, 5)
    .map((u) => ({
      title: `${u.kind === "retire" ? "Retire" : u.kind === "merge" ? "Merge" : "Edit"}: ${String(u.target).slice(0, 100)}`,
      rule: String(u.new_rule || u.why || ""),
      why: String(u.why || ""),
      kind: u.kind,
      target: String(u.target),
      mergeWith: String(u.merge_with || ""),
      severity: "minor",
      sources: [],
    }));
  for (const d of drafts) {
    if (String(d.semgrep || "").trim()) d.semgrepCheck = await validateSemgrepRule({ config, cwd, yaml: d.semgrep, bad: d.bad, good: d.good, runner: semgrepRunner });
  }
  const added = ruleStore.addProposals(repoFull, [...drafts, ...updates]);
  const autoRetired = ruleStore.autoRetire(repoFull);
  if (autoRetired.length) logger?.warn?.("rules_auto_retired", { repo: repoFull, retired: autoRetired });
  ruleStore.setCursor(repoFull, findings.at(-1).lastSeenAt || findings.at(-1).createdAt);
  logger?.info?.("rule_learning_done", { repo: repoFull, findings: findings.length, proposed: added.length, driver: res.driver });
  return { proposed: added.length, findings: findings.length, driver: res.driver, autoRetired: autoRetired.length };
}

/**
 * A drafted Semgrep rule is kept only if it flags the bad example, passes the good one, and stays quiet on
 * today's code (at most FACTORY_RULE_SEMGREP_MAX_REPO_HITS findings, default 3).
 */
export async function validateSemgrepRule({ config, cwd, yaml, bad = "", good = "", runner = runInSandbox }) {
  const ext = /languages:\s*\[?[^\]\n]*\bgo\b/.test(yaml) ? "go" : "ts";
  const b64 = (s) => Buffer.from(String(s || ""), "utf8").toString("base64");
  const maxRepoHits = Number(process.env.FACTORY_RULE_SEMGREP_MAX_REPO_HITS ?? 3);
  const script = [
    "set -u",
    `if ! command -v semgrep >/dev/null 2>&1; then echo '{"error":"semgrep is not installed"}'; exit 0; fi`,
    `T=$(mktemp -d)`,
    `printf '%s' '${b64(yaml)}' | base64 -d > "$T/rule.yml"`,
    `printf '%s' '${b64(bad)}' | base64 -d > "$T/bad.${ext}"`,
    `printf '%s' '${b64(good)}' | base64 -d > "$T/good.${ext}"`,
    `count() { semgrep scan --config "$T/rule.yml" --json --quiet --metrics=off --disable-version-check "$@" 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).results.length)}catch{console.log(-1)}})'; }`,
    `echo "{\\"bad\\":$(count "$T/bad.${ext}"),\\"good\\":$(count "$T/good.${ext}"),\\"repo\\":$(count --exclude node_modules --exclude dist --exclude vendor .)}"`,
  ].join("\n");
  const res = await runner({ runtime: config.runtime, worktreePath: cwd, baseRepoPath: cwd, shellCmd: script, timeoutMs: 10 * 60_000 }).catch((err) => ({ code: 1, stdout: "", stderr: String(err) }));
  let report;
  try {
    report = JSON.parse(String(res.stdout || "").trim().split("\n").pop());
  } catch {
    report = { error: (res.stderr || "validation did not run").slice(0, 300) };
  }
  const validated = !report.error && report.bad >= 1 && report.good === 0 && report.repo >= 0 && report.repo <= maxRepoHits;
  return { validated, report };
}

const ruleMarkdown = (r) =>
  [
    `### ${r.title} (${r.severity})`,
    r.rule,
    r.why ? `- Why: ${r.why}` : "",
    r.paths.length ? `- Applies to: ${r.paths.map((p) => `\`${p}\``).join(", ")}` : "",
    r.bad ? `- Bad: \`${r.bad.replace(/\s+/g, " ").slice(0, 240)}\`` : "",
    r.good ? `- Good: \`${r.good.replace(/\s+/g, " ").slice(0, 240)}\`` : "",
    r.sources.length ? `- Learned from: ${r.sources.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");

/**
 * Commit approved rules to the repo through a PR, so they are reviewed and versioned with the code:
 * `.factory/review-rules.md` (all approved rules) and `.factory/semgrep/learned.yml` (validated Semgrep rules).
 */
/** @param {{ config: any, repoConfig: any, gh?: (args: string[]) => Promise<{ stdout: string }> }} params */
export async function openRulesPr({ config, repoConfig, gh = (args) => runCmdOrThrow("gh", args, { timeoutMs: 60_000 }) }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const store = ruleStoreFor(config.runtime.stateFile);
  const rules = store.approved(repoFull).filter((r) => !r.committedPr);
  if (rules.length === 0) return { opened: false, reason: "no approved rules waiting to be committed" };
  const base = repoConfig.defaultBranch || "main";
  const api = `repos/${repoFull}`;
  const sha = (await gh(["api", `${api}/git/ref/heads/${base}`, "--jq", ".object.sha"])).stdout.trim();
  const branch = `factory/rules-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
  await gh(["api", "-X", "POST", `${api}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${sha}`]);
  const readFile = async (file) => {
    try {
      const r = JSON.parse((await gh(["api", `${api}/contents/${file}?ref=${base}`])).stdout);
      return { sha: r.sha, text: Buffer.from(r.content || "", "base64").toString("utf8") };
    } catch {
      return null;
    }
  };
  const writeFile = async (file, text, current, message) => {
    const args = ["api", "-X", "PUT", `${api}/contents/${file}`, "-f", `message=${message}`, "-f", `content=${Buffer.from(text).toString("base64")}`, "-f", `branch=${branch}`];
    if (current?.sha) args.push("-f", `sha=${current.sha}`);
    await gh(args);
  };
  const mdFile = ".factory/review-rules.md";
  const md = await readFile(mdFile);
  const header = "# Project rules\n\nRules the factory learned from this repo's reviews and failures. Agents follow them; Gate B enforces them.\n";
  await writeFile(mdFile, `${(md?.text || header).trimEnd()}\n\n${rules.map(ruleMarkdown).join("\n\n")}\n`, md, `Add ${rules.length} learned project rule(s)`);
  const semgrepRules = rules.filter((r) => r.semgrep?.validated && r.semgrep.yaml);
  if (semgrepRules.length > 0) {
    const sgFile = ".factory/semgrep/learned.yml";
    const sg = await readFile(sgFile);
    const entries = semgrepRules.map((r) => r.semgrep.yaml.replace(/^[\s\S]*?^rules:[ \t]*\n/m, "").replace(/^\n+/, "").trimEnd()).join("\n");
    await writeFile(sgFile, `${(sg?.text || "rules:").trimEnd()}\n${entries}\n`, sg, `Add ${semgrepRules.length} learned Semgrep rule(s)`);
  }
  const body = [
    "Rules the factory learned from recent review findings, CI failures and Gate B, approved in Mission Control.",
    "",
    ...rules.map((r) => `- **${r.title}** (${r.severity})${r.semgrep?.validated ? " + Semgrep rule" : ""}`),
    "",
    "Merging keeps them versioned with the code; agents already apply approved rules.",
  ].join("\n");
  const url = (await gh(["pr", "create", "-R", repoFull, "--base", base, "--head", branch, "--title", `Factory: ${rules.length} learned project rule(s)`, "--body", body])).stdout.trim();
  store.markCommitted(rules.map((r) => r.id), url);
  return { opened: true, url, rules: rules.length, semgrep: semgrepRules.length };
}
