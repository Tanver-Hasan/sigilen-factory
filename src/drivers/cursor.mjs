/**
 * Cursor CLI driver (`agent -p`).
 * Uses the user's existing Cursor subscription for cross-agent verification and
 * automatic failover when Claude Code hits a subscription rate-limit window.
 */
export function buildCursorInvocation({ prompt, model, readOnly = false }) {
  const args = ["-p", "--output-format", "text"];

  if (model) {
    args.push("--model", model);
  }

  if (!readOnly) {
    // Auto-approve edits/commands strictly inside the isolated worker container
    args.push("--force");
  }

  return {
    command: process.env.CURSOR_CLI_BIN || "agent",
    args,
    stdin: prompt,
  };
}
