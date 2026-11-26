#!/usr/bin/env bash
set -euo pipefail

# Sync bundled VerifyX + official Cloudflare skills and MCP configs into /agent-home
# (which may be backed by a persistent Docker/K8s auth volume) before running any worker command.
AGENT_HOME="${HOME:-/agent-home}"
SKILLS_SRC="/opt/factory/skills"
CF_SKILLS_SRC="/opt/factory/vendor/cloudflare-skills/skills"

mkdir -p "${AGENT_HOME}/.claude/skills" "${AGENT_HOME}/.cursor/skills" "${AGENT_HOME}/.cursor" "${AGENT_HOME}/.agents/skills"

link_skills_from() {
  local src_dir="$1"
  if [ -d "${src_dir}" ]; then
    for skill_dir in "${src_dir}"/*; do
      if [ -d "${skill_dir}" ] && [ -f "${skill_dir}/SKILL.md" ]; then
        local name
        name="$(basename "${skill_dir}")"
        ln -sfn "${skill_dir}" "${AGENT_HOME}/.claude/skills/${name}"
        ln -sfn "${skill_dir}" "${AGENT_HOME}/.cursor/skills/${name}"
        ln -sfn "${skill_dir}" "${AGENT_HOME}/.agents/skills/${name}"
      fi
    done
  fi
}

link_skills_from "${SKILLS_SRC}"
link_skills_from "${CF_SKILLS_SRC}"

# Generate MCP configuration for Claude Code CLI & Cursor CLI.
# Always includes Cloudflare public Docs MCP; adds Cloudflare Code-Mode API MCP only
# when CLOUDFLARE_READONLY_API_TOKEN is explicitly provided (never write tokens).
node -e '
  const fs = require("node:fs");
  const home = process.env.HOME || "/agent-home";
  const servers = {
    "cloudflare-docs": {
      type: "http",
      url: "https://docs.mcp.cloudflare.com/mcp"
    },
    "playwright": {
      type: "stdio",
      command: "npx",
      args: ["--no-install", "@playwright/mcp", "--headless", "--no-sandbox"]
    }
  };
  if (process.env.CLOUDFLARE_READONLY_API_TOKEN) {
    servers["cloudflare-api"] = {
      type: "http",
      url: "https://mcp.cloudflare.com/mcp",
      headers: {
        Authorization: "Bearer " + process.env.CLOUDFLARE_READONLY_API_TOKEN
      }
    };
  }
  const payload = JSON.stringify({ mcpServers: servers }, null, 2) + "\n";
  fs.writeFileSync(home + "/.claude-mcp.json", payload, { mode: 0o600 });
  fs.writeFileSync(home + "/.cursor/mcp.json", payload, { mode: 0o600 });
'

exec "$@"
