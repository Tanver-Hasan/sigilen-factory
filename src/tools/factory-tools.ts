import { defineTool } from "@flue/runtime";
import * as v from "valibot";
import { getRepoConfig, loadConfig } from "../config.mjs";
import { createLogger } from "../logger.mjs";
import { loadBacklogPlan, runFactoryPass } from "../orchestrator.mjs";
import { selectModelTier } from "../scheduler.mjs";
import { shepherdOpenPrs } from "../shepherd.mjs";
import { openStateStore } from "../state.mjs";

export const planEpicTool = defineTool({
  name: "plan_epic",
  description:
    "Inspect a GitHub Epic's native sub-issues (or repo queued issues) and return the eligible execution queue, skipped items with reasons (dependencies, needs-owner-approval, open PRs), and model tiers. Read-only and zero coding tokens.",
  input: v.object({
    repo: v.optional(v.string(), "VerifyX"),
    epicNumber: v.optional(v.number()),
    requireQueuedLabel: v.optional(v.boolean(), false),
  }),
  async run({ data, log }) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, data.repo);
    log.info(`Planning backlog for ${repoConfig.owner}/${repoConfig.name} (epic=${data.epicNumber ?? "queue"})`);

    const { epic, plan } = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber: data.epicNumber ?? null,
      requireQueuedLabel: data.requireQueuedLabel,
    });

    return {
      output: {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        epic: epic
          ? {
              number: epic.number,
              title: epic.title,
              progress: epic.subIssuesSummary,
            }
          : null,
        mergePolicy: config.mergePolicy.mode,
        executionMode: config.runtime.executionMode,
        eligible: plan.eligible.map((item) => ({
          number: item.issue.number,
          title: item.issue.title,
          tier: selectModelTier(item.issue.labels),
          labels: item.issue.labels,
        })),
        skipped: plan.skipped
          .filter((s) => s.reason !== "already_closed")
          .map((s) => ({
            number: s.issue.number,
            title: s.issue.title,
            reason: s.reason,
            openDeps: s.openDeps ?? [],
          })),
        closedCount: plan.skipped.filter((s) => s.reason === "already_closed").length,
      },
    };
  },
});

export const shepherdPrsTool = defineTool({
  name: "shepherd_prs",
  description:
    "Inspect all open factory PRs for a repo: check CI (Verify / Checks) and unresolved Devin Review / Cursor / human review threads, dispatch targeted fixes in Docker via Claude/Cursor CLI, resolve threads, and auto-merge low-risk PRs or park high-risk PRs at factory:ready-for-review.",
  input: v.object({
    repo: v.optional(v.string(), "VerifyX"),
  }),
  durable: true,
  async run({ data, step, log }) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, data.repo);
    const state = openStateStore(config.runtime.stateFile);
    const logger = createLogger({ service: "verifyx-factory-flue", tool: "shepherd_prs" });

    log.info(`Shepherding open factory PRs in ${repoConfig.owner}/${repoConfig.name}`);
    const outcomes = await step.do(`shepherd:${repoConfig.name}`, () =>
      shepherdOpenPrs({ config, repoConfig, state, logger })
    );

    return {
      output: {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        outcomes,
      },
    };
  },
});

export const runFactoryPassTool = defineTool({
  name: "run_factory_pass",
  description:
    "Execute one bounded closed-loop factory pass: first shepherds open factory PRs, then claims and implements up to maxSubtasks eligible subtasks in isolated Docker/worktree sandboxes using flat-rate Claude Code / Cursor CLI subscriptions, runs Gate A (verify.yml checks) and Gate B (read-only Independent Verifier), opens PRs, and cleans up.",
  input: v.object({
    repo: v.optional(v.string(), "VerifyX"),
    epicNumber: v.optional(v.number()),
    maxSubtasks: v.optional(v.number(), 1),
    requireQueuedLabel: v.optional(v.boolean(), false),
  }),
  durable: true,
  async run({ data, step, log }) {
    const config = loadConfig();
    const repoConfig = getRepoConfig(config, data.repo);
    const state = openStateStore(config.runtime.stateFile);
    const logger = createLogger({ service: "verifyx-factory-flue", tool: "run_factory_pass" });

    log.info(
      `Starting durable factory pass on ${repoConfig.owner}/${repoConfig.name} (epic=${data.epicNumber ?? "queue"}, max=${data.maxSubtasks})`
    );

    const summary = await step.do(
      `pass:${repoConfig.name}:${data.epicNumber ?? "queue"}:${data.maxSubtasks}`,
      () =>
        runFactoryPass({
          config,
          repoConfig,
          epicNumber: data.epicNumber ?? null,
          requireQueuedLabel: data.requireQueuedLabel,
          maxSubtasks: data.maxSubtasks,
          state,
          logger,
        })
    );

    return {
      output: {
        repo: `${repoConfig.owner}/${repoConfig.name}`,
        shepherdOutcomes: summary.shepherdOutcomes,
        subtaskResults: summary.results,
      },
    };
  },
});

export const factoryStatusTool = defineTool({
  name: "factory_status",
  description:
    "Read the current factory execution mode, merge policy, driver failover config, active rate-limit cooldowns, and tracked issue checkpoints.",
  input: v.object({}),
  async run() {
    const config = loadConfig();
    const state = openStateStore(config.runtime.stateFile);
    return {
      output: {
        executionMode: config.runtime.executionMode,
        mergePolicy: config.mergePolicy.mode,
        drivers: {
          implementer: `${config.runtime.implementerDriver} -> ${config.runtime.implementerFailover}`,
          verifier: `${config.runtime.verifierDriver} -> ${config.runtime.verifierFailover}`,
        },
        cooldowns: state.data.driverCooldowns,
        items: state.listItems(),
      },
    };
  },
});
