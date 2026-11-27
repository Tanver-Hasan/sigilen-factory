import fs from "node:fs";
import path from "node:path";
import { runCmd } from "./exec.mjs";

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

export async function buildContextPack({ worktreePath, issueBody = "", epicBody = "" }) {
  const { packages, files } = extractReferencedTargets(`${issueBody}\n${epicBody}`);
  const sections = [];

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

  return {
    packages,
    files,
    markdown: sections.length > 0 ? sections.join("\n\n") : "(No package-specific AGENTS.md or recent area commits pre-loaded.)",
  };
}

