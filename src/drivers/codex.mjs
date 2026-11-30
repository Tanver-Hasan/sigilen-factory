/**
 * OpenAI Codex CLI driver (`codex exec`), signed in with ChatGPT (`codex login`) in the factory auth volume, not an
 * API key. More capacity when other providers are paused. `codex exec -` reads the prompt from stdin and prints the
 * final message to stdout (activity goes to stderr). The worker container is the sandbox: write runs bypass Codex's
 * own sandbox and approvals; read-only runs use `--sandbox read-only` (the repo is also mounted read-only).
 */
export function buildCodexInvocation({ prompt, model, readOnly = false }) {
  const args = ["exec", "--skip-git-repo-check", "--color", "never"];
  if (readOnly) args.push("--sandbox", "read-only");
  else args.push("--dangerously-bypass-approvals-and-sandbox");
  if (model && model !== "default") args.push("--model", model);
  args.push("-");
  return { command: process.env.CODEX_CLI_BIN || "codex", args, stdin: prompt };
}
