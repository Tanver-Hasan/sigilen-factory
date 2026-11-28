// Project knowledge for the research agents, built with plain code (no model, no tokens) and cached.
//
// Every research run used to rediscover the repository's layout before it could start on the question. The project
// map gives it that up front: the repository's own rules, every package with its purpose and check commands, the
// scripts, the design documents and migrations, and any facts the repository curates for the factory
// (`.factory/project-knowledge.md`). It is rebuilt only when the default branch moves, kept on the state volume, and
// placed first in every research prompt, byte-for-byte the same until the repository's structure changes, so the
// CLIs' prompt caches can reuse it across runs. Research runs are also counted against a daily budget.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeJsonAtomic } from "./atomic-file.mjs";
import { runCmd } from "./exec.mjs";
import { recordPapercuts } from "./papercuts.mjs";

const MAX_MAP_CHARS = 16_000;
const read = (file, max) => {
  try {
    return fs.readFileSync(file, "utf8").slice(0, max);
  } catch {
    return "";
  }
};
const ls = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const oneLine = (v, max = 160) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** The first paragraph of a markdown file that is not a heading, badge or blank line. */
function firstParagraph(text, max = 220) {
  for (const block of String(text).split(/\n\s*\n/)) {
    const t = block.trim();
    if (!t || /^(#|!\[|<|---|\|)/.test(t)) continue;
    return oneLine(t, max);
  }
  return "";
}

/**
 * The project map as markdown: deterministic for a given checkout (sorted, no dates, no commit ids), so the same
 * repository structure always gives the same text.
 * @param {{ checkoutPath: string, repoConfig?: any }} params
 */
export function buildProjectMap({ checkoutPath, repoConfig = {} }) {
  const out = [`# Project map: ${repoConfig.owner || ""}${repoConfig.owner ? "/" : ""}${repoConfig.name || path.basename(checkoutPath)}`, "", "Built by the factory from the repository itself. Start from this map instead of exploring the layout again; open the files it names for detail."];

  const curated = read(path.join(checkoutPath, ".factory", "project-knowledge.md"), 4000).trim();
  if (curated) out.push("", "## Facts the repository keeps for the factory", curated);

  const rootGuide = read(path.join(checkoutPath, "AGENTS.md"), 2200).trim();
  if (rootGuide) out.push("", "## Repository rules (`AGENTS.md`, start)", rootGuide);

  const top = ls(checkoutPath).filter((e) => !e.name.startsWith(".") && e.name !== "node_modules");
  const dirs = top.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  if (dirs.length) out.push("", "## Top-level directories", dirs.map((d) => `\`${d}/\``).join(" "));

  const packages = [];
  for (const group of ["packages", "apps", "services"]) {
    for (const e of ls(path.join(checkoutPath, group)).filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const dir = path.join(checkoutPath, group, e.name);
      const pkg = readJsonFile(path.join(dir, "package.json"), null);
      const guide = read(path.join(dir, "AGENTS.md"), 1500);
      const purpose = oneLine(pkg?.description, 110) || firstParagraph(guide, 110) || firstParagraph(read(path.join(dir, "README.md"), 1500), 110);
      const scripts = Object.keys(pkg?.scripts || {}).filter((s) => /^(test|typecheck|lint|build|dev|check)/.test(s)).sort().slice(0, 4);
      packages.push(`- \`${group}/${e.name}\`${purpose ? `: ${purpose}` : ""}${scripts.length ? ` · scripts: ${scripts.join(", ")}` : ""}${guide ? " · has AGENTS.md" : ""}`);
    }
  }
  if (packages.length) out.push("", `## Packages (${packages.length})`, ...packages.slice(0, 60));

  const scripts = ls(path.join(checkoutPath, "scripts")).filter((e) => e.isFile()).map((e) => e.name).sort();
  if (scripts.length) out.push("", `## scripts/ (${scripts.length})`, scripts.slice(0, 60).map((s) => `\`${s}\``).join(" "));

  for (const docsDir of ["architecture", "docs"]) {
    const docs = ls(path.join(checkoutPath, docsDir)).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).filter((n) => /\.md$|\/$/.test(n)).sort();
    if (docs.length) out.push("", `## ${docsDir}/ (${docs.length})`, docs.slice(0, 50).map((d) => `\`${d}\``).join(" "));
  }

  const migrations = ls(path.join(checkoutPath, "migrations")).filter((e) => e.isFile()).map((e) => e.name).sort();
  if (migrations.length) out.push("", "## Migrations", `${migrations.length} files in \`migrations/\`; the latest is \`${migrations.at(-1)}\`.`);

  // Last, so it is the part that is cut when a repository is very large.
  const rootPkg = readJsonFile(path.join(checkoutPath, "package.json"), null);
  const rootScripts = Object.entries(rootPkg?.scripts || {}).sort(([a], [b]) => a.localeCompare(b)).slice(0, 18).map(([k, v]) => `- \`${k}\`: \`${oneLine(v, 110)}\``);
  if (rootScripts.length) out.push("", "## Root commands (`package.json` scripts)", ...rootScripts);

  return out.join("\n").slice(0, MAX_MAP_CHARS);
}

/**
 * Paths the agent guides (`AGENTS.md` at the root and in each package) tell agents to use that are not in the
 * checkout. Only plain, backticked repository paths are checked: patterns, placeholders and commands are skipped.
 * @param {string} checkoutPath
 * @returns {Array<{ doc: string, ref: string }>}
 */
export function findStaleDocReferences(checkoutPath) {
  const docs = ["AGENTS.md"];
  for (const group of ["packages", "apps", "services"]) {
    for (const e of ls(path.join(checkoutPath, group)).filter((x) => x.isDirectory())) docs.push(`${group}/${e.name}/AGENTS.md`);
  }
  const roots = new Set(ls(checkoutPath).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name));
  const stale = [];
  for (const doc of docs.sort()) {
    const text = read(path.join(checkoutPath, doc), 200_000);
    if (!text) continue;
    const seen = new Set();
    for (const m of text.matchAll(/`([^`\s]+)`/g)) {
      const ref = m[1].replace(/^\.\//, "").replace(/[:#]\d.*$/, "");
      // A path under a real top-level directory, with a file extension, and no pattern or placeholder characters.
      if (seen.has(ref) || !/^[\w@.-]+\/[\w@./-]*\.[A-Za-z0-9]{1,5}$/.test(ref) || /[*<>{}$]|\.\./.test(ref)) continue;
      seen.add(ref);
      // Build output, local-only files and dependencies are not expected in a checkout.
      if (/(^|\/)(dist|build|out|coverage|node_modules)\/|(^|\/)\.[^/]+$|\.(bundle|generated|min)\./.test(ref)) continue;
      // A package's guide may write paths relative to the package or to the repository root.
      const fromDoc = path.posix.join(path.posix.dirname(doc), ref);
      if (!roots.has(ref.split("/")[0]) && !fs.existsSync(path.join(checkoutPath, path.posix.dirname(doc), ref.split("/")[0]))) continue;
      if (fs.existsSync(path.join(checkoutPath, ref)) || fs.existsSync(path.join(checkoutPath, fromDoc))) continue;
      stale.push({ doc, ref });
    }
  }
  // Files git ignores (generated or machine-local) are not stale references either.
  return stale.filter((s) => !isGitIgnored(checkoutPath, s.ref) && !isGitIgnored(checkoutPath, path.posix.join(path.posix.dirname(s.doc), s.ref))).slice(0, 30);
}

function isGitIgnored(checkoutPath, rel) {
  try {
    execFileSync("git", ["-c", "safe.directory=*", "-C", checkoutPath, "check-ignore", "-q", "--", rel], { stdio: "ignore", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

const memory = new Map();
const cacheFile = (stateFile, repoConfig) => path.join(path.dirname(stateFile), "project-knowledge", `${repoConfig.owner}-${repoConfig.name}.json`);

/**
 * The project map for a repository's default branch, from the cache when the branch has not moved.
 * Returns "" when there is no checkout to read (research then runs without the map).
 * @param {{ config: any, repoConfig: any, basePath: string, run?: Function }} params
 */
export async function getProjectKnowledge({ config, repoConfig, basePath, run = runCmd }) {
  if (process.env.FACTORY_PROJECT_KNOWLEDGE === "false" || !basePath || !fs.existsSync(basePath)) return "";
  const ref = `origin/${repoConfig.defaultBranch || "main"}`;
  const rev = await run("git", ["-C", basePath, "rev-parse", "--verify", "-q", ref], { timeoutMs: 15_000 }).catch(() => null);
  const sha = rev?.code === 0 ? String(rev.stdout || "").trim() : "";
  const key = `${path.resolve(basePath)}`;
  const hit = memory.get(key);
  if (hit && sha && hit.sha === sha) return hit.markdown;
  const file = config?.runtime?.stateFile ? cacheFile(config.runtime.stateFile, repoConfig) : null;
  const stored = file ? readJsonFile(file, null) : null;
  if (stored && sha && stored.sha === sha && typeof stored.markdown === "string") {
    memory.set(key, stored);
    return stored.markdown;
  }
  const markdown = buildProjectMap({ checkoutPath: basePath, repoConfig });
  // Doc gardening, without a model: each rebuild also checks the agent guides for paths that no longer exist. A stale
  // reference is reported as a papercut, so it reaches Needs you once it has been seen on two versions of the branch.
  const staleDocs = findStaleDocReferences(basePath);
  const entry = { sha, builtAt: new Date().toISOString(), chars: markdown.length, staleDocs, markdown };
  if (staleDocs.length && config?.runtime?.stateFile && sha) {
    try {
      recordPapercuts(config.runtime.stateFile, {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        role: "docs",
        papercuts: staleDocs.slice(0, 5).map((s) => ({ kind: "wrong_instruction", detail: `${s.doc} points agents at ${s.ref}, which does not exist`, suggestion: `Update or remove the reference in ${s.doc}` })),
      });
    } catch {
      // reporting is best effort
    }
  }
  memory.set(key, entry);
  if (file && sha) {
    try {
      writeJsonAtomic(file, entry);
    } catch {
      // the cache is an optimisation; research still gets the map
    }
  }
  return markdown;
}

/** The map as the first section of a research prompt (empty when there is none). */
export function knowledgePrefix(markdown) {
  return markdown ? `${markdown}\n\n---\n\n` : "";
}

// ---- research runs: the most capable model, and a daily budget ----

/**
 * Runtime for research runs (task briefs, unblock research): the most capable model, by default Claude Fable 5.2
 * (FACTORY_RESEARCH_MODEL, else FACTORY_PLANNER_MODEL), failing over only to CLIs listed in FACTORY_RESEARCH_FAILOVER
 * (default: cursor on its strongest model). A research run never falls back to a weaker default model: when no
 * listed CLI is available, there is no research run and the factory carries on without it.
 */
export function buildResearchRuntimeConfig(config, env = process.env) {
  const driver = String(env.FACTORY_RESEARCH_DRIVER || "claude").toLowerCase();
  const model = env.FACTORY_RESEARCH_MODEL || env.FACTORY_PLANNER_MODEL || (driver === "claude" ? "claude-fable-5-2" : null);
  const failover = String(env.FACTORY_RESEARCH_FAILOVER ?? "cursor").split(",").map((d) => d.trim().toLowerCase()).filter((d, i, arr) => d && d !== driver && arr.indexOf(d) === i);
  const models = { ...(config.runtime?.models || {}) };
  if (driver !== "cursor" && failover.includes("cursor")) models.cursor = { ...(models.cursor || {}), high: env.FACTORY_PLANNER_CURSOR_MODEL || "grok-4.7-xhigh" };
  if (model) models[driver] = { ...(models[driver] || {}), high: model };
  return { ...config, runtime: { ...config.runtime, models, verifierDriver: driver, verifierFailover: failover.join(",") } };
}

const budgetFile = (stateFile) => path.join(path.dirname(stateFile), "research-budget.json");
export const researchDailyLimit = (env = process.env) => Math.max(0, Number(env.FACTORY_RESEARCH_MAX_PER_DAY ?? 40) || 0);

/**
 * Count one research run against today's budget (FACTORY_RESEARCH_MAX_PER_DAY, 40; 0 = no limit). Returns false, and
 * counts nothing, when the budget is used up: the caller then skips the research run.
 */
export function takeResearchBudget(stateFile, kind = "research", { now = new Date(), limit = researchDailyLimit() } = {}) {
  if (!stateFile) return true;
  const day = now.toISOString().slice(0, 10);
  const stored = readJsonFile(budgetFile(stateFile), null);
  const data = stored && stored.day === day ? stored : { day, total: 0, byKind: {} };
  if (limit > 0 && data.total >= limit) return false;
  data.total += 1;
  data.byKind[kind] = (data.byKind[kind] || 0) + 1;
  try {
    writeJsonAtomic(budgetFile(stateFile), data);
  } catch {
    // counting is best effort
  }
  return true;
}

/** Today's research runs: `{ day, total, byKind, limit }`. */
export function researchBudgetStatus(stateFile, { now = new Date(), limit = researchDailyLimit() } = {}) {
  const day = now.toISOString().slice(0, 10);
  const stored = stateFile ? readJsonFile(budgetFile(stateFile), null) : null;
  return { ...(stored && stored.day === day ? stored : { day, total: 0, byKind: {} }), limit };
}
