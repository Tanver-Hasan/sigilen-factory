// App check: the change is exercised as a running application before the independent review (after OpenAI's harness
// engineering, where each worktree boots its own instance so agents can see behaviour, not only read a diff).
// Opt-in per repo, because how an app starts belongs to the repository:
//   "appCheck": { "command": "node scripts/factory-app-check.mjs", "timeoutMin": 10, "paths": ["packages/server/"] }
// The command runs in the same sandbox as Gate A, on the worktree with the change. It should start the app (or the
// affected service) locally, exercise it (a health request, the flow the change touches), print what it observed and
// exit non-zero when the app does not behave. It gets FACTORY_CHANGED_FILES (one path per line) and FACTORY_ISSUE.
// Gate B receives the result as evidence: a failing app check is a blocker unless the reviewer can show it is unrelated.
import { runInSandbox } from "./drivers/sandbox.mjs";

const tail = (text, max) => String(text || "").replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "").trim().slice(-max);

/** True when the repo has an app check and the change touches the paths it is for (all paths when none are listed). */
export function appCheckApplies(repoConfig, changedFiles = []) {
  const cfg = repoConfig?.appCheck;
  if (!cfg?.command || changedFiles.length === 0) return false;
  const paths = Array.isArray(cfg.paths) ? cfg.paths.filter(Boolean) : [];
  return paths.length === 0 || changedFiles.some((f) => paths.some((p) => String(f).startsWith(String(p))));
}

/**
 * Run the repo's app check for this change. Returns `{ ran: false }` when it does not apply.
 * @param {{ config: any, repoConfig: any, worktreePath: string, baseRepoPath: string, changedFiles?: string[], issueNumber?: number | null, sandboxRunner?: Function }} params
 */
export async function runAppCheck({ config, repoConfig, worktreePath, baseRepoPath, changedFiles = [], issueNumber = null, sandboxRunner = runInSandbox }) {
  if (process.env.FACTORY_APP_CHECK === "false" || !worktreePath || !appCheckApplies(repoConfig, changedFiles)) return { ran: false };
  const cfg = repoConfig.appCheck;
  const started = Date.now();
  const res = await Promise.resolve(
    sandboxRunner({
      runtime: config.runtime,
      worktreePath,
      baseRepoPath,
      shellCmd: cfg.command,
      readOnly: false,
      extraEnv: { FACTORY_CHANGED_FILES: changedFiles.join("\n"), FACTORY_ISSUE: String(issueNumber ?? "") },
      timeoutMs: (Number(cfg.timeoutMin) || 10) * 60_000,
    })
  ).catch((err) => ({ code: 1, stderr: String(err?.message || err) }));
  return {
    ran: true,
    ok: res.code === 0,
    code: res.code,
    timedOut: Boolean(res.timedOut),
    command: cfg.command,
    durationMs: Date.now() - started,
    output: tail(`${res.stdout || ""}\n${res.stderr || ""}`, 3000),
  };
}

/** The Gate B prompt section for the app check ("" when it did not run). */
export function appCheckSection(check) {
  if (!check?.ran) return "";
  const head = check.ok
    ? "The factory started the application with this change and exercised it; the check passed. Use what it observed as evidence for the acceptance criteria it covers."
    : `The factory started the application with this change and the check FAILED${check.timedOut ? " (it timed out)" : ` (exit ${check.code})`}. Treat this as a blocker and cite it, unless the output shows the failure is unrelated to the change (say why).`;
  return `## App check (the change running, not only read)\n${head}\n\nCommand: \`${check.command}\`\n\n\`\`\`\n${check.output || "(no output)"}\n\`\`\``;
}
