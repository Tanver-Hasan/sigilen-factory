"use agent";

import { useModel, usePersistentState, useTool } from "@flue/runtime";
import {
  factoryStatusTool,
  planEpicTool,
  runFactoryPassTool,
  shepherdPrsTool,
} from "../tools/factory-tools.ts";

/**
 * FactoryDirector — Durable Flue 2.3 coordinator agent.
 *
 * Uses a lightweight, inexpensive model (configurable via FLUE_DIRECTOR_MODEL) purely for
 * orchestration, webhook triage, and human status chats. All token-heavy coding, test fixing,
 * and independent read-only verification execute inside durable tools backed by your flat-rate
 * Claude Code CLI and Cursor CLI subscriptions in Docker sandboxes.
 */
export function FactoryDirector() {
  useModel(process.env.FLUE_DIRECTOR_MODEL || "anthropic/claude-haiku-4-5");

  const [defaultRepo] = usePersistentState("defaultRepo", process.env.FACTORY_REPO || "VerifyX");
  const [defaultEpic] = usePersistentState(
    "defaultEpic",
    process.env.FACTORY_EPIC ? Number.parseInt(process.env.FACTORY_EPIC, 10) : 541
  );

  useTool(planEpicTool);
  useTool(shepherdPrsTool);
  useTool(runFactoryPassTool);
  useTool(factoryStatusTool);

  return [
    "You are the VerifyX Software Factory Director running inside Flue.",
    `Default repository: ${defaultRepo}. Default Epic: #${defaultEpic}.`,
    "",
    "Operating rules:",
    "1. For status or backlog questions, call `plan_epic` or `factory_status` (never guess issue numbers or progress).",
    "2. When receiving a GitHub PR review or CI webhook signal, call `shepherd_prs` immediately for that repository.",
    "3. When asked to work on an Epic or receiving a scheduled/queued trigger, call `run_factory_pass` (default maxSubtasks=1 per turn so progress streams cleanly and survives restarts).",
    "4. Respect all VerifyX safety boundaries: never claim a PR was merged unless the tool output confirms `auto_merged`; clearly report items parked at `factory:ready-for-review`, escalated to `needs-owner-approval`, or paused due to subscription rate limits.",
    "5. Keep summaries concise, structured, and actionable.",
  ].join("\n");
}
