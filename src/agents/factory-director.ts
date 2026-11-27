"use agent";

import fs from "node:fs";
import path from "node:path";
import {
  defineSkill,
  useMcpConnection,
  useModel,
  usePersistentState,
  useTool,
  useSkill,
} from "@flue/runtime";
import { FACTORY_ROOT } from "../config.mjs";
import { awsApiMcp, cloudflareApiMcp, cloudflareDocsMcp } from "../connections/mcp.ts";
import { validateDeploymentTool } from "../tools/deploy-validator.ts";
import {
  factoryStatusTool,
  planEpicTool,
  runFactoryPassTool,
  shepherdPrsTool,
} from "../tools/factory-tools.ts";

function loadBundledSkill(name: string, description: string) {
  const skillPath = path.join(FACTORY_ROOT, "skills", name, "SKILL.md");
  const raw = fs.readFileSync(skillPath, "utf8");
  // Strip YAML frontmatter since defineSkill generates canonical frontmatter automatically.
  const body = raw.replace(/^---[\s\S]*?---\s*/, "").trim();
  return defineSkill({ name, description, instructions: body });
}

const cloudflarePlatformSkill = loadBundledSkill(
  "cloudflare-platform",
  "Cloudflare cf CLI, wrangler, VerifyX Worker fleet, two-vault rules, and read-only safety boundaries."
);

const typescriptCodexSkill = loadBundledSkill(
  "typescript-codex",
  "Strict TypeScript Codex rules for VerifyX (Zod 3, zero any/!, boundary parsing, typed D1 rows, Vite+ checks)."
);

const verifyDeployedTaskSkill = loadBundledSkill(
  "verify-deployed-task",
  "Post-deploy validation procedure for VerifyX Workers via live HTTPS/OIDC/JWKS probes, read-only cf CLI, and Cloudflare MCP."
);

/**
 * FactoryDirector — Durable Flue 2.3 coordinator agent.
 *
 * Uses a lightweight, inexpensive model (configurable via FLUE_DIRECTOR_MODEL) purely for
 * orchestration, webhook triage, post-deploy validation, and human status chats. All token-heavy
 * coding, test fixing, and independent read-only verification execute inside durable tools backed
 * by your flat-rate Claude Code CLI and Cursor CLI subscriptions in Docker sandboxes.
 */
export function FactoryDirector() {
  // Default: the factory CLIs with their OAuth logins (src/flue/cli-provider.ts); no API key.
  useModel(process.env.FLUE_DIRECTOR_MODEL || "factory-cli/auto");

  const [defaultRepo] = usePersistentState("defaultRepo", process.env.FACTORY_REPO || "VerifyX");
  const [defaultEpic] = usePersistentState(
    "defaultEpic",
    process.env.FACTORY_EPIC ? Number.parseInt(process.env.FACTORY_EPIC, 10) : 541
  );

  // Skills (progressive disclosure — loaded on demand via Flue's activate_skill)
  useSkill(cloudflarePlatformSkill);
  useSkill(typescriptCodexSkill);
  useSkill(verifyDeployedTaskSkill);

  // MCP Servers: always connect Cloudflare Docs MCP. The API connection is the
  // official code-mode server (search and execute) and is attached when a token is saved.
  useMcpConnection(cloudflareDocsMcp);
  if (process.env.CLOUDFLARE_READONLY_API_TOKEN) {
    useMcpConnection(cloudflareApiMcp);
  }
  if (process.env.AWS_MCP_ACCESS_TOKEN) {
    useMcpConnection(awsApiMcp);
  }

  // Durable & inspection tools
  useTool(planEpicTool);
  useTool(shepherdPrsTool);
  useTool(runFactoryPassTool);
  useTool(validateDeploymentTool);
  useTool(factoryStatusTool);

  return [
    "You are the VerifyX Software Factory Director running inside Flue.",
    `Default repository: ${defaultRepo}. Default Epic: #${defaultEpic}.`,
    "",
    "Operating rules:",
    "1. For status or backlog questions, call `plan_epic` or `factory_status` (never guess issue numbers or progress).",
    "2. When receiving a GitHub PR review or CI webhook signal, call `shepherd_prs` immediately for that repository.",
    "3. When asked to work on an Epic or receiving a scheduled/queued trigger, call `run_factory_pass` (default maxSubtasks=1 per turn so progress streams cleanly and survives restarts).",
    "4. After a PR merges and deploys — or whenever asked to check a live service — activate the `verify-deployed-task` skill and call `validate_deployment` (plus read-only Cloudflare MCP if connected). For AWS troubleshooting, use the AWS MCP code-mode tool `aws___run_script` when that server is connected.",
    "5. Respect all VerifyX safety boundaries: never mutate production Cloudflare resources, never claim a PR was merged unless tool output confirms `auto_merged`, and clearly report parked/escalated/rate-limited items.",
    "6. Keep summaries concise, structured, and actionable.",
  ].join("\n");
}
