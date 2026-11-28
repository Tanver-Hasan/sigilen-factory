// Two narrow lookups for the research agent, instead of a general knowledge graph (plain code, no model):
//
//  1. Past work on the same code: recent commits (with their PR numbers) on the packages and files an issue names, and
//     earlier factory issues that touched them and were blocked, rejected or reworked, with why.
//  2. What depends on that code: for each package the issue names, the workspace packages that depend on it and how
//     many test files it has. Most VerifyX changes cross package boundaries; a change to a shared package must be
//     checked against its dependents.
//
// Both go to the task brief's research run as context, next to the issue.
import fs from "node:fs";
import path from "node:path";
import { readJsonFile } from "./atomic-file.mjs";
import { runCmd } from "./exec.mjs";

const GROUPS = ["packages", "apps", "services"];
const oneLine = (v, max = 200) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const dirs = (root) => {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
};

/** Package directories and file paths an issue's text names (packages first, then files), each existing in the checkout. */
export function namedTargets(issue, checkoutPath, { maxPackages = 6, maxFiles = 8 } = {}) {
  const text = `${issue?.title || ""}\n${issue?.body || ""}`;
  const packages = new Set();
  const files = new Set();
  for (const m of text.matchAll(/\b((?:packages|apps|services)\/[a-z0-9_-]+)/gi)) packages.add(m[1]);
  for (const m of text.matchAll(/\b((?:packages|apps|services|scripts|migrations|architecture|src)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g)) files.add(m[1]);
  const exists = (p) => !checkoutPath || fs.existsSync(path.join(checkoutPath, p));
  return { packages: [...packages].filter(exists).sort().slice(0, maxPackages), files: [...files].filter(exists).sort().slice(0, maxFiles) };
}

/**
 * The workspace dependency table: for every package directory, its package name, the workspace packages it depends on
 * and the ones that depend on it.
 * @returns {Map<string, { dir: string, name: string, dependsOn: string[], dependents: string[] }>} keyed by directory
 */
export function workspaceDependencies(checkoutPath) {
  const byDir = new Map();
  const byName = new Map();
  for (const group of GROUPS) {
    for (const name of dirs(path.join(checkoutPath, group))) {
      const pkg = readJsonFile(path.join(checkoutPath, group, name, "package.json"), null);
      if (!pkg?.name) continue;
      const entry = { dir: `${group}/${name}`, name: String(pkg.name), deps: Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}) }), dependsOn: [], dependents: [] };
      byDir.set(entry.dir, entry);
      byName.set(entry.name, entry);
    }
  }
  for (const entry of byDir.values()) {
    for (const dep of entry.deps) {
      const target = byName.get(dep);
      if (!target || target === entry) continue;
      entry.dependsOn.push(target.dir);
      target.dependents.push(entry.dir);
    }
  }
  for (const entry of byDir.values()) {
    entry.dependsOn.sort();
    entry.dependents.sort();
    delete entry.deps;
  }
  return byDir;
}

function countTests(dir) {
  let count = 0;
  const walk = (d, depth) => {
    if (depth > 8) return;
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
      else if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name)) count += 1;
    }
  };
  walk(dir, 0);
  return count;
}

/** "What depends on this code" for the packages an issue names ("" when it names none). */
export function dependencySection(checkoutPath, packages = []) {
  if (!checkoutPath || packages.length === 0) return "";
  const table = workspaceDependencies(checkoutPath);
  const lines = [];
  for (const dir of packages) {
    const entry = table.get(dir);
    if (!entry) continue;
    const used = entry.dependents;
    const shown = used.slice(0, 12).map((d) => `\`${d}\``).join(", ");
    lines.push(
      `- \`${dir}\` (\`${entry.name}\`): ${used.length === 0 ? "no other workspace package depends on it" : `${used.length} package${used.length === 1 ? "" : "s"} depend on it: ${shown}${used.length > 12 ? `, and ${used.length - 12} more` : ""}`}. It depends on ${entry.dependsOn.length} workspace package${entry.dependsOn.length === 1 ? "" : "s"}. ${countTests(path.join(checkoutPath, dir))} test files.`
    );
  }
  if (lines.length === 0) return "";
  return `## What depends on the code this issue names (from the workspace manifests)\nA change to a package's exports or behaviour must hold for the packages that depend on it: name the dependents that need checking, and their tests, in the brief.\n${lines.join("\n")}`;
}

/** Recent commits on the named code: `[{ sha, subject, pr }]`, newest first. */
export async function recentCommits({ checkoutPath, targets, branch = "main", limit = 8, days = 180, run = runCmd }) {
  const paths = [...(targets?.files || []), ...(targets?.packages || [])];
  if (!checkoutPath || paths.length === 0) return [];
  const res = await Promise.resolve(run("git", ["-C", checkoutPath, "log", `-n${limit}`, `--since=${days}.days`, "--format=%h%x09%s", `origin/${branch}`, "--", ...paths], { timeoutMs: 20_000 })).catch(() => null);
  if (!res || res.code !== 0) return [];
  return String(res.stdout || "")
    .split("\n")
    .map((l) => l.split("\t"))
    .filter((p) => p.length >= 2 && p[0])
    .map(([sha, ...rest]) => {
      const subject = oneLine(rest.join(" "), 140);
      return { sha, subject, pr: Number((subject.match(/\(#(\d+)\)\s*$/) || [])[1]) || null };
    });
}

/**
 * Earlier factory issues on the same code that did not go straight through: blocked, rejected by review, or reworked.
 * Ranked by how much of the named code they touched.
 */
export function troubledIssues({ items = [], repoFull, targets, exceptIssue = null, limit = 5 }) {
  const packages = targets?.packages || [];
  const files = new Set(targets?.files || []);
  if (packages.length === 0 && files.size === 0) return [];
  const scored = [];
  for (const it of items) {
    if (it.repo !== repoFull || it.issueNumber === exceptIssue) continue;
    const changed = Array.isArray(it.changedFiles) ? it.changedFiles : [];
    if (changed.length === 0) continue;
    const overlap = changed.filter((f) => files.has(f) || packages.some((p) => String(f).startsWith(`${p}/`))).length;
    if (overlap === 0) continue;
    const rejections = Array.isArray(it.fixRejections) ? it.fixRejections.length : 0;
    const why = oneLine(it.unblock?.rootCause || it.reason || (rejections ? `${rejections} fix attempt(s) rejected` : ""), 220);
    const troubled = it.stage === "blocked" || rejections > 0 || (it.verifyCycles || 0) > 1 || Boolean(it.unblock) || Boolean(it.gateBLastPlan);
    if (!troubled || !why) continue;
    scored.push({ issue: it.issueNumber, title: oneLine(it.title, 80), stage: it.stage, pr: it.prNumber || null, overlap, why });
  }
  return scored.sort((a, b) => b.overlap - a.overlap || b.issue - a.issue).slice(0, limit);
}

/**
 * The context the research agent gets next to the issue: past work on the same code and what depends on it.
 * Returns "" when the issue names no code that exists.
 * @param {{ checkoutPath: string, issue: any, state?: any, repoConfig: any, run?: Function }} params
 */
export async function researchContextFor({ checkoutPath, issue, state = null, repoConfig, run = runCmd }) {
  if (process.env.FACTORY_PAST_WORK === "false" || !checkoutPath || !fs.existsSync(checkoutPath)) return "";
  const targets = namedTargets(issue, checkoutPath);
  if (targets.packages.length === 0 && targets.files.length === 0) return "";
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const sections = [];
  const commits = await recentCommits({ checkoutPath, targets, branch: repoConfig.defaultBranch || "main", run });
  const troubled = troubledIssues({ items: state?.listItems?.() || [], repoFull, targets, exceptIssue: issue?.number ?? null });
  if (commits.length || troubled.length) {
    const lines = ["## Past work on the same code (from git history and the factory's own records)"];
    if (commits.length) lines.push("Recent changes there. Read the one closest to this issue as an example of how such a change is made here:", ...commits.map((c) => `- \`${c.sha}\` ${c.subject}`));
    if (troubled.length) lines.push("Earlier factory issues on this code that did not go straight through. Do not repeat what stopped them:", ...troubled.map((t) => `- #${t.issue} ${t.title} (${t.stage}${t.pr ? `, PR #${t.pr}` : ""}): ${t.why}`));
    sections.push(lines.join("\n"));
  }
  const deps = dependencySection(checkoutPath, targets.packages);
  if (deps) sections.push(deps);
  return sections.join("\n\n").slice(0, 5000);
}
