// Task brief: before an issue is implemented, a read-only research run on the latest main writes what the implementer
// and the independent reviewer both work from: testable acceptance criteria, the tests to write, the files and symbols,
// one exemplar, the check commands, constraints and scope. It is stored with the issue and added to the issue text in
// every later stage (fixers, Gate B, rework), so nothing learned in research is lost between stages.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { knowledgePrefix } from "./project-knowledge.mjs";

export const BRIEF_MARKER = "## Task brief (from the factory's research agent)";
const MAX_BRIEF_CHARS = 7000;

const line = (v, max = 300) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const list = (v, max, each = 300) => (Array.isArray(v) ? v : []).map((x) => line(x, each)).filter(Boolean).slice(0, max);

/** A parsed, bounded brief from the agent's final JSON; null when it has nothing usable. */
export function normalizeBrief(json) {
  if (!json || typeof json !== "object") return null;
  const brief = {
    summary: line(json.summary, 500),
    acceptanceCriteria: list(json.acceptance_criteria, 8),
    tests: (Array.isArray(json.tests) ? json.tests : []).map((t) => ({ file: line(t?.file, 200), case: line(t?.case) })).filter((t) => t.file && t.case).slice(0, 10),
    files: (Array.isArray(json.files) ? json.files : []).map((f) => ({ path: line(f?.path, 200), symbol: line(f?.symbol, 120), why: line(f?.why) })).filter((f) => f.path).slice(0, 12),
    exemplar: json.exemplar && line(json.exemplar.ref, 200) ? { ref: line(json.exemplar.ref, 200), copy: line(json.exemplar.copy) } : null,
    commands: list(json.commands, 6, 200),
    constraints: list(json.constraints, 8),
    inScope: list(json.in_scope, 6),
    splitOff: list(json.split_off, 6, 160),
    decisions: (Array.isArray(json.decisions) ? json.decisions : []).map((d) => ({ question: line(d?.question), answer: line(d?.answer), basis: line(d?.basis, 200) })).filter((d) => d.question && d.answer).slice(0, 6),
    needsDecision: line(json.needs_decision, 600),
  };
  return brief.acceptanceCriteria.length > 0 || brief.files.length > 0 ? brief : null;
}

/**
 * Check the brief against the checkout with plain code: a file it names that does not exist is marked as new, and an
 * exemplar that does not exist is dropped, so the implementer is never sent to a path the model made up.
 */
export function groundBrief(brief, checkoutPath) {
  if (!brief || !checkoutPath) return brief;
  const exists = (p) => {
    const rel = String(p || "").replace(/^\.?\//, "");
    if (!rel || rel.includes("..") || path.isAbsolute(rel)) return false;
    return fs.existsSync(path.join(checkoutPath, rel));
  };
  // A symbol the brief names in an existing file is looked up in that file's text: a function, route or table that is
  // not there is flagged, so the implementer checks before building on a claim the research agent got wrong.
  const hasSymbol = (p, symbol) => {
    const name = String(symbol || "").replace(/\(.*$/, "").split(/[\s.#:]+/).filter(Boolean).pop();
    if (!name || name.length < 3) return null;
    try {
      const file = path.join(checkoutPath, String(p).replace(/^\.?\//, ""));
      if (fs.statSync(file).size > 1_500_000) return null;
      return fs.readFileSync(file, "utf8").includes(name);
    } catch {
      return null;
    }
  };
  const files = brief.files.map((f) => {
    const there = exists(f.path);
    return { ...f, exists: there, ...(there && f.symbol ? { symbolFound: hasSymbol(f.path, f.symbol) } : {}) };
  });
  return {
    ...brief,
    files,
    tests: brief.tests.map((t) => ({ ...t, exists: exists(t.file) })),
    exemplar: brief.exemplar && exists(brief.exemplar.ref) ? brief.exemplar : null,
    // What plain code could and could not confirm, kept with the brief for the evals.
    verified: {
      filesNamed: files.length,
      filesExisting: files.filter((f) => f.exists).length,
      symbolsChecked: files.filter((f) => typeof f.symbolFound === "boolean").length,
      symbolsFound: files.filter((f) => f.symbolFound === true).length,
    },
  };
}

/** Repository paths a brief names (files to change and tests to write), for grading it against what was built. */
export function briefPaths(brief) {
  return [...new Set([...(brief?.files || []).map((f) => f.path), ...(brief?.tests || []).map((t) => t.file)].map((p) => String(p || "").replace(/^\.?\//, "")).filter(Boolean))];
}

/**
 * Grade a brief against the change that was actually built, with plain code: of the paths the brief named, how many
 * the change touched (precision), and of the files the change touched, how many the brief had named (recall).
 * Lock files and generated output are left out. Returns null when there is nothing to compare.
 * @param {string[]} named
 * @param {string[]} changedFiles
 */
export function scoreBrief(named = [], changedFiles = []) {
  const norm = (p) => String(p || "").replace(/^\.?\//, "");
  const changed = [...new Set(changedFiles.map(norm))].filter((f) => f && !/(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.generated\.|(^|\/)dist\//.test(f));
  const names = [...new Set(named.map(norm))].filter(Boolean);
  if (names.length === 0 || changed.length === 0) return null;
  const hit = names.filter((n) => changed.includes(n)).length;
  const round = (x) => Math.round(x * 100) / 100;
  return { named: names.length, changed: changed.length, hit, precision: round(hit / names.length), recall: round(hit / changed.length) };
}

/** The brief as the section added to the issue text. */
export function formatBrief(brief) {
  if (!brief) return "";
  const out = [
    BRIEF_MARKER,
    "",
    "Written from the code on the latest main before work started. Implementer: build to these criteria. Reviewer: judge the change against these criteria and constraints, not against preferences outside them.",
  ];
  if (brief.summary) out.push("", brief.summary);
  if (brief.acceptanceCriteria.length) out.push("", "### Definition of done", ...brief.acceptanceCriteria.map((c) => `- [ ] ${c}`));
  if (brief.tests.length) out.push("", "### Tests to write first (each fails before the change, passes after)", ...brief.tests.map((t) => `- \`${t.file}\`${t.exists === false ? " (new)" : ""}: ${t.case}`));
  if (brief.files.length) out.push("", "### Where the work is", ...brief.files.map((f) => `- \`${f.path}\`${f.exists === false ? " (new file)" : ""}${f.symbol ? ` · \`${f.symbol}\`${f.symbolFound === false ? " (not found in this file: locate it before you build on it)" : ""}` : ""}${f.why ? `: ${f.why}` : ""}`));
  if (brief.exemplar) out.push("", "### Follow this example", `- \`${brief.exemplar.ref}\`${brief.exemplar.copy ? `: ${brief.exemplar.copy}` : ""}`);
  if (brief.commands.length) out.push("", "### Check with", ...brief.commands.map((c) => `- \`${c}\``));
  if (brief.constraints.length) out.push("", "### Constraints", ...brief.constraints.map((c) => `- ${c}`));
  if (brief.inScope.length || brief.splitOff.length) {
    out.push("", "### Scope of this PR");
    if (brief.inScope.length) out.push(...brief.inScope.map((s) => `- In: ${s}`));
    if (brief.splitOff.length) out.push(...brief.splitOff.map((s) => `- Leave out (list it in \`split_off\`): ${s}`));
  }
  if (brief.decisions.length) out.push("", "### Settled from the code", ...brief.decisions.map((d) => `- ${d.question} ${d.answer}${d.basis ? ` (\`${d.basis}\`)` : ""}`));
  return out.join("\n").slice(0, MAX_BRIEF_CHARS);
}

/** The issue with its stored brief added to the body (once), so every stage reads the same definition of done. */
export function withTaskBrief(issue, item) {
  const markdown = item?.taskBrief?.markdown;
  if (!markdown || String(issue?.body || "").includes(BRIEF_MARKER)) return issue;
  return { ...issue, body: `${issue.body || ""}\n\n${markdown}` };
}

export const taskBriefEnabled = (env = process.env) => env.FACTORY_TASK_BRIEF !== "false";

/**
 * True when this issue is in the control group that gets no brief (FACTORY_TASK_BRIEF_HOLDOUT_PCT, default 20; 0 = no
 * control group). The choice depends only on the repository and the issue number, so it is the same on every retry.
 */
export function inBriefHoldout(repoFull, issueNumber, env = process.env) {
  const pct = Math.min(100, Math.max(0, Number(env.FACTORY_TASK_BRIEF_HOLDOUT_PCT ?? 20) || 0));
  if (pct === 0) return false;
  const digest = crypto.createHash("sha256").update(`${repoFull}#${issueNumber}`).digest();
  return digest.readUInt16BE(0) % 100 < pct;
}

/**
 * How the definition of done held up at an independent review, from the reviewer's verdict: how many criteria it
 * judged and passed, how many serious defects it raised, and whether it raised serious defects although every
 * criterion passed (the criteria missed something that mattered). Null when the verdict judged no criteria.
 */
export function briefReviewStats(verdict) {
  const criteria = Array.isArray(verdict?.criteria) ? verdict.criteria : [];
  if (criteria.length === 0) return null;
  const status = (c) => String(c?.status || "").toUpperCase();
  const passed = criteria.filter((c) => ["PASS", "DEFERRED"].includes(status(c))).length;
  const serious = (Array.isArray(verdict?.defects) ? verdict.defects : []).filter((d) => ["blocker", "major"].includes(String(d?.severity || "").toLowerCase())).length;
  return { criteria: criteria.length, passed, failed: criteria.length - passed, seriousDefects: serious, criteriaMissed: passed === criteria.length && serious > 0 };
}

/** The areas an issue spans: the packages its text names that exist in the checkout (sorted, at most `max`). */
export function researchAreas(issue, checkoutPath, max = 3) {
  const named = new Set();
  for (const m of `${issue?.title || ""}\n${issue?.body || ""}`.matchAll(/\b((?:packages|apps|services)\/[a-z0-9_-]+)/gi)) named.add(m[1]);
  return [...named].filter((a) => !checkoutPath || fs.existsSync(path.join(checkoutPath, a))).sort().slice(0, Math.max(0, max));
}

/**
 * Run one read-only sub-agent per area in parallel. Each has a single objective, a fixed output format and a boundary
 * (its own area), and returns a condensed finding. Fewer than two areas means there is nothing to fan out.
 * @returns {Promise<Array<{ area: string, text: string }>>}
 */
export async function gatherAreaFindings({ config, repoConfig, issue, state = null, logger = null, basePath, repoBasePath = basePath, invoke, extractJson, projectKnowledge = "", fanout }) {
  const areas = researchAreas(issue, basePath, Number(fanout?.max) || 3);
  if (areas.length < 2) return [];
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const takeBudget = fanout?.takeBudget || (() => true);
  logger?.info?.("task_brief_fanout", { issue: issue.number, areas });
  const results = await Promise.all(
    areas.map(async (area) => {
      if (!takeBudget()) return null;
      const prompt = [
        `${knowledgePrefix(projectKnowledge)}# Role: Research sub-agent (read-only) for ${repoFull}`,
        "",
        `Objective: for issue #${issue.number}, report what in \`${area}\` matters for implementing it. A lead agent combines your finding with those of other areas.`,
        `Boundary: read only \`${area}\` (and files it imports when you must). Do not design the change and do not edit anything.`,
        "Stop as soon as you can answer. Cite only files you opened; leave a field empty rather than guess.",
        "",
        `## Issue #${issue.number}: ${issue.title || ""}`,
        String(issue.body || "(no description)").slice(0, 6000),
        "",
        "## Output",
        "End with one fenced JSON block, under 200 words in total:",
        "```json",
        '{ "files": [{ "path": "", "symbol": "", "why": "" }], "tests": ["path of an existing test file to extend"], "constraints": ["a rule or invariant of this area that applies"], "notes": "anything the lead must know, one sentence" }',
        "```",
      ].join("\n");
      const res = await Promise.resolve(invoke({ config, state, logger, role: "verifier", tier: "high", prompt, worktreePath: basePath, baseRepoPath: repoBasePath, readOnly: true, allowGithubCli: false })).catch(() => null);
      const json = res?.ok ? extractJson(String(res.stdout || "")) : null;
      if (!json || typeof json !== "object") return null;
      const files = (Array.isArray(json.files) ? json.files : []).map((f) => ({ path: line(f?.path, 200), symbol: line(f?.symbol, 120), why: line(f?.why, 200) })).filter((f) => f.path).slice(0, 6);
      const parts = [
        ...files.map((f) => `- \`${f.path}\`${f.symbol ? ` · \`${f.symbol}\`` : ""}${f.why ? `: ${f.why}` : ""}`),
        ...list(json.tests, 4, 200).map((t) => `- Test: \`${t}\``),
        ...list(json.constraints, 4, 240).map((c) => `- Constraint: ${c}`),
        line(json.notes, 300) ? `- Note: ${line(json.notes, 300)}` : "",
      ].filter(Boolean);
      return parts.length ? { area, text: parts.join("\n").slice(0, 1600) } : null;
    })
  );
  return results.filter(Boolean);
}

/**
 * Run the research agent for one issue. Returns `{ brief, markdown, needsDecision, driver, model }`, or
 * `{ brief: null, error }` when the run failed or returned nothing usable (the issue is then built without a brief).
 * @param {{ config: any, repoConfig: any, issue: any, state?: any, logger?: any, basePath: string, invoke: Function, extractJson: Function, projectKnowledge?: string, fanout?: { max?: number, takeBudget?: () => boolean } | null }} params
 */
export async function buildTaskBrief({ config, repoConfig, issue, state = null, logger = null, basePath, repoBasePath = basePath, invoke, extractJson, projectKnowledge = "", fanout = null, context = "" }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  // Lead and sub-agents (opt-in, for issues that span several packages): one read-only sub-agent per area researches
  // it in parallel and returns a short finding; the lead writes the brief from those instead of reading every area itself.
  const findings = fanout ? await gatherAreaFindings({ config, repoConfig, issue, state, logger, basePath, repoBasePath, invoke, extractJson, projectKnowledge, fanout }) : [];
  const findingsSection = findings.length
    ? `\n\n## Findings from research sub-agents (one per area; open the files they name before relying on them)\n${findings.map((f) => `### ${f.area}\n${f.text}`).join("\n\n")}`
    : "";
  const prompt = renderPrompt("task-brief", {
    PROJECT_KNOWLEDGE: knowledgePrefix(projectKnowledge),
    REPO: repoFull,
    BRANCH: repoConfig.defaultBranch || "main",
    ISSUE_NUMBER: issue.number,
    ISSUE_TITLE: issue.title,
    ISSUE_LABELS: (issue.labels || []).join(", "),
    ISSUE_BODY: `${String(issue.body || "(no description)").slice(0, 12_000)}${context ? `\n\n${context}` : ""}${findingsSection}`,
  });
  logger?.info?.("task_brief_start", { repo: repoFull, issue: issue.number, subAgents: findings.length });
  const res = await invoke({ config, state, logger, role: "verifier", tier: "high", prompt, worktreePath: basePath, baseRepoPath: repoBasePath, readOnly: true, allowGithubCli: false });
  if (!res?.ok) return { brief: null, error: String(res?.stderr || res?.stdout || "research run failed").slice(0, 300) };
  const brief = groundBrief(normalizeBrief(extractJson(String(res.stdout || ""))), basePath);
  if (!brief) return { brief: null, error: "no usable brief in the research output" };
  return { brief, markdown: formatBrief(brief), needsDecision: brief.needsDecision, driver: res.driver || null, model: res.model || null };
}
