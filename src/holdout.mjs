// Holdout scenarios (after StrongDM's software factory, where scenarios are kept outside the codebase so agents cannot
// write to the test): behaviour checks the owner keeps on the factory's state volume, which coding agents never see.
//   <state>/holdout/<repo name>/<scenario>.sh      (FACTORY_HOLDOUT_DIR overrides <state>/holdout)
// Each file is a shell script run on the worktree with the change, in its own sandbox, before the independent review.
// It exits 0 when the behaviour holds. The state volume is not mounted into agent containers and the script's text is
// never put in a prompt: the reviewer and the fixer are told only which scenario failed and what it printed.
import fs from "node:fs";
import path from "node:path";
import { runInSandbox } from "./drivers/sandbox.mjs";

const tail = (text, max) => String(text || "").replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").trim().slice(-max);

export function holdoutDir(config, repoConfig, env = process.env) {
  const root = env.FACTORY_HOLDOUT_DIR || (config?.runtime?.stateFile ? path.join(path.dirname(config.runtime.stateFile), "holdout") : "");
  return root ? path.join(root, String(repoConfig?.name || "")) : "";
}

/** The repo's scenarios: `[{ name, script }]`, sorted by name, at most `max`. */
export function listScenarios(config, repoConfig, { max = Number(process.env.FACTORY_HOLDOUT_MAX) || 10 } = {}) {
  const dir = holdoutDir(config, repoConfig);
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /\.sh$/.test(f)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const f of files.slice(0, max)) {
    try {
      const script = fs.readFileSync(path.join(dir, f), "utf8");
      if (script.trim() && script.length <= 20_000) out.push({ name: f.replace(/\.sh$/, ""), script });
    } catch {
      // unreadable scenario: skipped
    }
  }
  return out;
}

/**
 * Run every holdout scenario on the worktree. Returns `{ ran: false }` when the repo has none.
 * @param {{ config: any, repoConfig: any, worktreePath: string, baseRepoPath: string, sandboxRunner?: Function }} params
 */
export async function runHoldoutScenarios({ config, repoConfig, worktreePath, baseRepoPath, sandboxRunner = runInSandbox }) {
  if (process.env.FACTORY_HOLDOUT === "false" || !worktreePath) return { ran: false };
  const scenarios = listScenarios(config, repoConfig);
  if (scenarios.length === 0) return { ran: false };
  const timeoutMs = (Number(process.env.FACTORY_HOLDOUT_TIMEOUT_MIN) || 5) * 60_000;
  const results = [];
  for (const s of scenarios) {
    const res = await Promise.resolve(sandboxRunner({ runtime: config.runtime, worktreePath, baseRepoPath, shellCmd: s.script, readOnly: false, timeoutMs })).catch((err) => ({ code: 1, stderr: String(err?.message || err) }));
    results.push({ name: s.name, ok: res.code === 0, code: res.code, timedOut: Boolean(res.timedOut), output: tail(`${res.stdout || ""}\n${res.stderr || ""}`, 800) });
  }
  const passed = results.filter((r) => r.ok).length;
  return { ran: true, total: results.length, passed, satisfaction: Math.round((passed / results.length) * 100) / 100, failed: results.filter((r) => !r.ok) };
}

/** The Gate B section: which scenarios failed and what they printed, never the scenario scripts ("" when none ran). */
export function holdoutSection(result) {
  if (!result?.ran) return "";
  if (result.failed.length === 0) return `## Holdout scenarios (behaviour checks kept outside the repository)\nAll ${result.total} passed on this change.`;
  return [
    "## Holdout scenarios (behaviour checks kept outside the repository)",
    `${result.passed} of ${result.total} passed on this change. Each failure below is behaviour the owner requires: treat it as a blocker and describe the behaviour that is wrong, unless the output shows the scenario could not run for a reason unrelated to the change.`,
    ...result.failed.map((f) => `### Failed: ${f.name}${f.timedOut ? " (timed out)" : ` (exit ${f.code})`}\n\`\`\`\n${f.output || "(no output)"}\n\`\`\``),
  ].join("\n\n");
}
