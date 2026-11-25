/**
 * Claude Code CLI driver (`claude -p`).
 * Uses the user's existing Claude subscription inside the sandboxed worker container.
 */
export function buildClaudeInvocation({ prompt, model, readOnly = false, maxTurns = 30 }) {
  const args = [
    "-p",
    "--output-format",
    "text",
    "--max-turns",
    String(maxTurns),
  ];

  if (model) {
    args.push("--model", model);
  }

  if (readOnly) {
    // Independent Verifier: strictly read-only tools (plus kernel-enforced :ro mount in Docker)
    args.push("--allowedTools", "Read,Grep,Glob");
  } else {
    // Runs inside an ephemeral sandboxed container mounted ONLY on one git worktree
    args.push("--dangerously-skip-permissions");
  }

  return {
    command: "claude",
    args,
    stdin: prompt,
  };
}
