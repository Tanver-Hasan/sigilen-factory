/**
 * Cursor CLI driver (`agent -p`).
 * Uses the user's existing Cursor subscription for cross-agent verification and
 * automatic failover when Claude Code hits a subscription rate-limit window.
 */
export function buildCursorInvocation({
  prompt,
  model,
  readOnly = false,
  allowGithubCli = false,
  streamJson = false,
}) {
  const args = ["-p", "--trust", "--output-format", streamJson ? "stream-json" : "text"];

  if (streamJson) {
    args.push("--stream-partial-output");
  }

  if (model) {
    args.push("--model", model);
  }

  if (!readOnly || allowGithubCli) {
    // Auto-approve commands inside the isolated worker container (repo remains kernel-enforced :ro when readOnly=true)
    args.push("--force");
  }

  return {
    command: process.env.CURSOR_CLI_BIN || "agent",
    args,
    stdin: prompt,
  };
}
