import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";
import { listReplayCandidates } from "./replay-candidates.mjs";

const MAX_PACKAGE_GUIDES = 3;
const MAX_GUIDE_CHARS = 1400;

/**
 * 0-Token Pre-Run ContextOps Compiler.
 * Extracts mentioned packages & file paths from the issue/epic text, loads matching
 * `packages/<pkg>/AGENTS.md` rules, and gathers recent git history on those paths
 * so implementer workers start warm without spending 10+ turns grepping.
 */
export function extractReferencedTargets(text = "") {
  const raw = String(text || "");
  const packages = new Set();
  const files = new Set();

  for (const m of raw.matchAll(/\bpackages\/([a-z0-9_-]+)/gi)) {
    packages.add(m[1]);
  }
  for (const m of raw.matchAll(/\b((?:packages|scripts|migrations|infra|architecture|src|web)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g)) {
    files.add(m[1]);
  }

  return {
    packages: [...packages].slice(0, MAX_PACKAGE_GUIDES),
    files: [...files].slice(0, 12),
  };
}

/**
 * Identifiers worth searching for: `backticked` terms first, then camelCase / snake_case / kebab-case words of 6+
 * characters (most issues describe a feature instead of naming files).
 */
export function extractSearchTerms(text = "", limit = 8) {
  const raw = String(text || "");
  const terms = [];
  const add = (t) => {
    const term = String(t || "").trim();
    if (term.length >= 4 && term.length <= 60 && /^[A-Za-z_][\w-]*$/.test(term) && !terms.includes(term)) terms.push(term);
  };
  for (const m of raw.matchAll(/`([^`\n]{4,60})`/g)) add(m[1].replace(/\(.*$/, ""));
  for (const m of raw.matchAll(/\b([a-z]+(?:[A-Z][a-z0-9]+)+|[a-z0-9]+(?:_[a-z0-9]+)+|[A-Z0-9]+(?:_[A-Z0-9]+)+|[a-z0-9]+(?:-[a-z0-9]+){2,})\b/g)) if (m[1].length >= 6) add(m[1]);
  return terms.slice(0, limit);
}

/**
 * Files that mention the issue's terms (git grep, ranked by how many terms they contain), their tests, and the packages
 * they belong to. Plain code, bounded by timeouts: it never blocks the run.
 */
export async function findLikelyFiles(worktreePath, terms, { run = runCmd, limit = 8 } = {}) {
  const hits = new Map();
  for (const term of terms) {
    const res = await run("git", ["grep", "-l", "-w", "--untracked", "-e", term, "--", "packages", "scripts", "migrations", "src"], { cwd: worktreePath, timeoutMs: 10_000 }).catch(() => ({ code: 2, stdout: "" }));
    if (res.code !== 0) continue;
    for (const f of String(res.stdout || "").split("\n").map((x) => x.trim()).filter(Boolean)) {
      if (/node_modules|(^|\/)dist\/|\.bundle\.|content\/docs\/|\.mdx?$/.test(f)) continue;
      hits.set(f, (hits.get(f) || 0) + 1);
    }
  }
  const isTest = (f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f);
  // More matching terms first; then source code before migrations and config, then the shorter path.
  const weight = (f, n) => n * 10 + (/\.([cm]?[jt]sx?)$/.test(f) ? 5 : 0) - (/(^|\/)migrations\//.test(f) ? 3 : 0);
  const ranked = [...hits.entries()].sort((a, b) => weight(b[0], b[1]) - weight(a[0], a[1]) || a[0].length - b[0].length);
  const files = ranked.filter(([f]) => !isTest(f)).slice(0, limit).map(([f]) => f);
  const tests = new Set(ranked.filter(([f]) => isTest(f)).slice(0, limit).map(([f]) => f));
  for (const f of files) {
    const t = f.replace(/\.([cm]?[jt]sx?)$/, ".test.$1");
    if (t !== f && fs.existsSync(path.join(worktreePath, t))) tests.add(t);
  }
  const packages = [...new Set(files.map((f) => (/^packages\/([^/]+)\//.exec(f) || [])[1]).filter(Boolean))];
  return { files, tests: [...tests].slice(0, limit), packages };
}

export async function buildContextPack({ worktreePath, issueBody = "", epicBody = "", issueTitle = "", stateFile = null, repoFull = null, run = runCmd }) {
  const referenced = extractReferencedTargets(`${issueBody}\n${epicBody}`);
  const { files } = referenced;
  const sections = [];
  // Likely files from the issue's own terms (most issues name behaviour, not paths).
  const terms = worktreePath ? extractSearchTerms(`${issueTitle}\n${issueBody}`) : [];
  const likely = terms.length ? await findLikelyFiles(worktreePath, terms, { run }).catch(() => ({ files: [], tests: [], packages: [] })) : { files: [], tests: [], packages: [] };
  const packages = [...new Set([...referenced.packages, ...likely.packages])].slice(0, MAX_PACKAGE_GUIDES);

  if (worktreePath && packages.length > 0) {
    const loadedGuides = [];
    for (const pkg of packages) {
      const agentsPath = path.join(worktreePath, "packages", pkg, "AGENTS.md");
      try {
        if (fs.existsSync(agentsPath)) {
          const content = fs.readFileSync(agentsPath, "utf8").trim().slice(0, MAX_GUIDE_CHARS);
          loadedGuides.push(`### \`packages/${pkg}/AGENTS.md\`\n${content}`);
        }
      } catch {
        // Ignore unreadable guide
      }
    }
    if (loadedGuides.length > 0) {
      sections.push(loadedGuides.join("\n\n"));
    }
  }

  if (worktreePath && (files.length > 0 || packages.length > 0)) {
    const existingTargets = [
      ...files.filter((f) => fs.existsSync(path.join(worktreePath, f))),
      ...packages.map((p) => `packages/${p}`).filter((p) => fs.existsSync(path.join(worktreePath, p))),
    ].slice(0, 6);

    if (existingTargets.length > 0) {
      const logRes = await runCmd(
        "git",
        ["log", "-n", "5", "--oneline", "--", ...existingTargets],
        { cwd: worktreePath, timeoutMs: 10_000 }
      ).catch(() => ({ code: 1, stdout: "" }));
      if (logRes.code === 0 && logRes.stdout.trim()) {
        sections.push(`### Recent Commits on Referenced Areas\n\`\`\`\n${logRes.stdout.trim()}\n\`\`\``);
      }
    }
  }

  if (likely.files.length > 0) {
    sections.push(`### Likely files (they mention ${terms.slice(0, 5).map((t) => `\`${t}\``).join(", ")})\n${likely.files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (likely.tests.length > 0) sections.push(`### Their tests\n${likely.tests.map((f) => `- ${f}`).join("\n")}`);
  // Past blocks on similar work: what tripped earlier runs in the same packages.
  if (stateFile && repoFull) {
    const similar = listReplayCandidates(stateFile, { repo: repoFull })
      .filter((c) => packages.some((p) => String(c.reason || "").includes(`packages/${p}`)) || terms.some((t) => String(c.reason || "").includes(t)))
      .slice(0, 3);
    if (similar.length > 0) sections.push(`### Past blocks on similar work (avoid repeating them)\n${similar.map((c) => `- #${c.issue} (${c.blockKind}): ${String(c.reason || "").replace(/\s+/g, " ").slice(0, 160)}`).join("\n")}`);
  }

  return {
    packages,
    files: [...new Set([...files, ...likely.files])],
    markdown: sections.length > 0 ? sections.join("\n\n") : "(No package-specific AGENTS.md or recent area commits pre-loaded.)",
  };
}

