#!/usr/bin/env bash
set -euo pipefail

# Sync bundled Sigilen + official Cloudflare skills and MCP configs into /agent-home
# (which may be backed by a persistent Docker/K8s auth volume) before running any worker command.
AGENT_HOME="${HOME:-/agent-home}"
SKILLS_SRC="/opt/factory/skills"
CF_SKILLS_SRC="/opt/factory/vendor/cloudflare-skills/skills"

# Ensure persistent shared build-cache directories exist (fast no-op once initialized)
if [ -d "/cache" ] && [ ! -f "/cache/.dirs-init-v1" ]; then
  mkdir -p \
    /cache/node-compile \
    /cache/xdg \
    /cache/npm \
    /cache/corepack \
    /cache/turbo \
    /cache/vite \
    /cache/go-build \
    /cache/go-mod \
    /cache/uv \
    /cache/pip 2>/dev/null || true
  touch /cache/.dirs-init-v1 2>/dev/null || true
fi

# Only sync skill symlinks when the set of bundled/Cloudflare skills changes
# (avoids 30+ symlink syscalls on every container boot while auto-picking up newly added skills)
SKILLS_HASH="$(ls -1 "${SKILLS_SRC}" "${CF_SKILLS_SRC}" 2>/dev/null | sha256sum | cut -d' ' -f1)"
SKILLS_HASH_FILE="${AGENT_HOME}/.skills-synced-hash"
if [ "$(cat "${SKILLS_HASH_FILE}" 2>/dev/null || true)" != "${SKILLS_HASH}" ]; then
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
  printf '%s' "${SKILLS_HASH}" > "${SKILLS_HASH_FILE}" 2>/dev/null || true
fi

# Generate MCP configuration for Claude Code CLI & Cursor CLI only when env tokens change
# (skips spawning a Node process on every fast Gate A / probe container boot).
MCP_HASH="$(printf '%s|%s|%s' "${CLOUDFLARE_READONLY_API_TOKEN:-}" "${AWS_MCP_ACCESS_TOKEN:-}" "${AWS_MCP_URL:-}" | sha256sum | cut -d' ' -f1)"
MCP_HASH_FILE="${AGENT_HOME}/.mcp-config-hash"
if [ ! -f "${AGENT_HOME}/.claude-mcp.json" ] || [ ! -f "${AGENT_HOME}/.cursor/mcp.json" ] || [ "$(cat "${MCP_HASH_FILE}" 2>/dev/null || true)" != "${MCP_HASH}" ]; then
  mkdir -p "${AGENT_HOME}/.cursor"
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
    if (process.env.AWS_MCP_ACCESS_TOKEN) {
      servers["aws-mcp"] = {
        type: "http",
        url: process.env.AWS_MCP_URL || "https://aws-mcp.us-east-1.api.aws/mcp",
        headers: {
          Authorization: "Bearer " + process.env.AWS_MCP_ACCESS_TOKEN
        }
      };
    }
    const payload = JSON.stringify({ mcpServers: servers }, null, 2) + "\n";
    fs.writeFileSync(home + "/.claude-mcp.json", payload, { mode: 0o600 });
    fs.writeFileSync(home + "/.cursor/mcp.json", payload, { mode: 0o600 });
  '
  printf '%s' "${MCP_HASH}" > "${MCP_HASH_FILE}" 2>/dev/null || true
fi

exec "$@"
