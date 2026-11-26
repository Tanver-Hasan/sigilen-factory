/**
 * Google Antigravity CLI driver (`agy -p`).
 * Uses the user's Google Antigravity Pro subscription inside the sandboxed worker container,
 * persisted in the `/agent-home` auth volume after one-time `agy` sign-in in `worker-shell`.
 */
export function buildAntigravityInvocation({
  prompt,
  model,
  readOnly = false,
  allowGithubCli = false,
  streamJson = false,
}) {
  const args = ["--output-format", streamJson ? "stream-json" : "text"];

  if (model) {
    args.push("--model", model);
  }

  if (!readOnly || allowGithubCli) {
    // Auto-approve commands strictly inside the isolated worker container.
    // For read-only planner/verifier runs, Docker enforces a kernel-level :ro worktree mount;
    // when allowGithubCli=true, this lets the Research & Plan Agent run `gh` write/update/delete commands.
    args.push("--dangerously-skip-permissions");
  }

  // Place -p last with the prompt value so agy never consumes another flag as the prompt
  args.push("-p", prompt);

  return {
    command: process.env.ANTIGRAVITY_CLI_BIN || "agy",
    args,
    stdin: null,
  };
}

