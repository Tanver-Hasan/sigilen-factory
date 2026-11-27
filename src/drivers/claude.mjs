import fs from "node:fs";

/**
 * Claude Code CLI driver (`claude -p`).
 * Uses the user's existing Claude subscription inside the sandboxed worker container.
 */
export function buildClaudeInvocation({
  prompt,
  model,
  readOnly = false,
  streamJson = false,
  maxTurns = Number.parseInt(process.env.FACTORY_MAX_TURNS || "60", 10) || 60,
  mcpConfigPath = process.env.FACTORY_CLAUDE_MCP_CONFIG || "/agent-home/.claude-mcp.json",
  resumeSessionId = null,
}) {
  const args = [
    "-p",
    "--output-format",
    streamJson ? "stream-json" : "text",
    ...(streamJson ? ["--verbose"] : []),
    "--max-turns",
    String(maxTurns),
  ];

  if (model) {
    args.push("--model", model);
  }

  // Continue an earlier session (sessions live on the persistent /agent-home volume) so a fixer
  // starts with the implementer's full context instead of re-reading the repository.
  if (resumeSessionId) {
    args.push("--resume", String(resumeSessionId));
  }

  if (mcpConfigPath && fs.existsSync(mcpConfigPath)) {
    args.push("--mcp-config", mcpConfigPath);
  }

  if (readOnly) {
    // Independent Verifier & Agent Shell: read-only tools + Bash + Docs/Playwright MCP (repo is kernel-enforced :ro in Docker)
    args.push(
      "--allowedTools",
      "Read,Grep,Glob,Bash,mcp__cloudflare-docs__*,mcp__cloudflare-api__search,mcp__cloudflare-api__execute,mcp__aws-mcp__*,mcp__playwright__*",
    );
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
