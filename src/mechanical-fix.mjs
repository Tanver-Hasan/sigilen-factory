// Mechanical fixes first (after Uber's AutoClean, where cheap deterministic fixers run before agentic ones): a Gate A
// failure that the repo's own fix command handles (formatting, lint autofix) is fixed without an agent, then Gate A
// runs again. Rules come from the repo config:
//   "autoFix": [{ "match": "fmt|format", "cmd": "pnpm exec vp fmt" }, { "match": "lint", "cmd": "pnpm exec vp lint --fix" }]
// The command gets the changed files appended (unless "files": false) and runs in the same sandbox as Gate A.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runInSandbox } from "./drivers/sandbox.mjs";

/**
 * The first autoFix rule whose `match` (a regex) matches the failed check's name, or null. Only the name: a test whose
 * output happens to mention "format" must not trigger the formatter.
 */
export function mechanicalFixFor(repoConfig, failedStep) {
  const rules = Array.isArray(repoConfig?.autoFix) ? repoConfig.autoFix : [];
  const text = String(failedStep?.name || "");
  for (const r of rules) {
    try {
      if (r?.cmd && r?.match && new RegExp(r.match, "i").test(text)) return r;
    } catch {
      // a bad regex in config never breaks Gate A
    }
  }
  return null;
}

const quote = (f) => `'${String(f).replace(/'/g, "'\\''")}'`;

/**
 * Runs the matching fix once per (check, command). Returns { applied, command } where applied means the command
 * succeeded and changed the worktree.
 */
export async function runMechanicalFix({ config, repoConfig, failedStep, worktreePath, baseRepoPath, changedFiles = [], tried = new Set(), sandboxRunner = runInSandbox }) {
  const rule = mechanicalFixFor(repoConfig, failedStep);
  if (!rule) return { applied: false };
  const key = `${failedStep?.name}:${rule.cmd}`;
  if (tried.has(key)) return { applied: false };
  tried.add(key);
  const files = (changedFiles || []).filter((f) => /\.([cm]?[jt]sx?|json|css|md)$/i.test(f));
  if (rule.files !== false && files.length === 0) return { applied: false };
  const command = rule.files === false ? rule.cmd : `${rule.cmd} ${files.map(quote).join(" ")}`;
  // Did the command change anything? Hash the files' contents (works for new, untracked files too).
  const contents = () => {
    const h = crypto.createHash("sha256");
    for (const f of rule.files === false ? changedFiles : files) {
      try {
        h.update(`${f}\0${fs.readFileSync(path.join(worktreePath, f))}\0`);
      } catch {
        h.update(`${f}\0missing\0`);
      }
    }
    return h.digest("hex");
  };
  const before = contents();
  const res = await sandboxRunner({ runtime: config.runtime, worktreePath, baseRepoPath, shellCmd: command, readOnly: false, timeoutMs: 5 * 60 * 1000 }).catch(() => ({ code: 1 }));
  const after = contents();
  return { applied: res.code === 0 && before !== after, command, code: res.code };
}
