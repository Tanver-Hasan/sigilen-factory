#!/usr/bin/env node
import { getRepoConfig, loadConfig } from "./config.mjs";
import { validateDeployedService } from "./deploy-check.mjs";
import { ensureFactoryLabels } from "./github.mjs";
import { createLogger } from "./logger.mjs";
import { loadBacklogPlan, runFactoryPass } from "./orchestrator.mjs";
import { selectModelTier } from "./scheduler.mjs";
import { shepherdOpenPrs } from "./shepherd.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { listRegressionTasks, mineRegressionTasks, regressionReport, runRegressionTask, validateRegressionTask } from "./regression-suite.mjs";
import { StateStore } from "./state.mjs";

function parseArgs(argv) {
  const [command = "help", ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = rest[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return { command, flags };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function printHelp() {
  console.log(`sigilen-factory — Autonomous containerized software factory for Sigilen

Usage:
  node src/cli.mjs plan     --repo Sigilen [--epic 541] [--queued-only]
  node src/cli.mjs run      --repo Sigilen [--epic 541] [--max 5] [--loop] [--queued-only]
  node src/cli.mjs shepherd --repo Sigilen
  node src/cli.mjs validate --service platform-idp | --tenant <slug>
  node src/cli.mjs labels   --repo Sigilen
  node src/cli.mjs status
  node src/cli.mjs reset    --repo Sigilen --issue 1137
`);
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (command === "help" || flags.help) {
    printHelp();
    return;
  }

  const config = loadConfig();
  const state = new StateStore(config.runtime.stateFile);
  const logger = createLogger({ service: "sigilen-factory" });

  if (command.startsWith("evals:")) {
    // Private regression suite from merged PRs: mine -> validate -> run -> report.
    const repoConfig = getRepoConfig(config, flags.repo || process.env.FACTORY_REPO || "Sigilen");
    const repo = `${repoConfig.owner}/${repoConfig.name}`;
    const limit = Number(flags.limit) || 10;
    if (command === "evals:mine") {
      const tasks = await mineRegressionTasks({ repoConfig, state, count: Number(flags.count) || 20 });
      console.log(`Mined ${tasks.length} candidate task(s): ${tasks.map((t) => t.id).join(", ") || "none"}`);
    } else if (command === "evals:validate") {
      for (const task of listRegressionTasks(state, repo, { status: "candidate" }).slice(0, limit)) {
        const res = await validateRegressionTask({ config, repoConfig, state, task });
        console.log(`${task.id}: ${res.valid ? "valid" : `invalid (${res.reason})`}`);
      }
    } else if (command === "evals:run") {
      const driver = String(flags.driver || config.runtime.implementerDriver);
      const trials = Math.max(1, Number(flags.trials) || 1);
      const lessonsBlock = flags["no-lessons"]
        ? ""
        : new LessonsAndEvalsStore(`${config.runtime.stateFile.replace(/[^/\\]+$/, "")}lessons.json`).formatLessonsPromptBlock(repo, {});
      for (const task of listRegressionTasks(state, repo, { status: "valid" }).slice(0, limit)) {
        for (let trial = 1; trial <= trials; trial++) {
          const run = await runRegressionTask({ config, repoConfig, state, task, driver, trial, lessonsBlock });
          console.log(`${task.id} trial ${trial} on ${driver}: ${run.passed ? "PASS" : "FAIL"} (${Math.round(run.durationMs / 1000)}s)`);
        }
      }
    } else if (command === "evals:report") {
      console.log(JSON.stringify(regressionReport(state, repo), null, 2));
    } else {
      console.error(`Unknown command: ${command}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "status") {
    console.log(
      JSON.stringify(
        {
          executionMode: config.runtime.executionMode,
          mergePolicy: config.mergePolicy.mode,
          drivers: {
            implementer: `${config.runtime.implementerDriver} (failover: ${config.runtime.implementerFailover})`,
            verifier: `${config.runtime.verifierDriver} (failover: ${config.runtime.verifierFailover})`,
          },
          cooldowns: state.data.driverCooldowns,
          items: state.listItems(),
        },
        null,
        2
      )
    );
    return;
  }

  if (command === "validate") {
    const report = await validateDeployedService({
      service: flags.service || "platform-idp",
      tenant: flags.tenant || null,
    });
    console.log(JSON.stringify(report, null, 2));
    if (report.verdict !== "PASS") process.exitCode = 1;
    return;
  }

  const repoKey = flags.repo || "Sigilen";
  const repoConfig = getRepoConfig(config, repoKey);
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;

  if (command === "labels") {
    await ensureFactoryLabels(repoConfig.owner, repoConfig.name);
    console.log(`Synced factory labels on ${repoFull}`);
    return;
  }

  if (command === "reset") {
    const issueNum = Number.parseInt(String(flags.issue || ""), 10);
    if (!Number.isInteger(issueNum)) {
      throw new Error("Pass --issue <number> to reset state.");
    }
    state.resetItem(repoFull, issueNum);
    console.log(`Reset local factory state for ${repoFull}#${issueNum}`);
    return;
  }

  if (command === "plan") {
    const epicNumber = flags.epic ? Number.parseInt(String(flags.epic), 10) : null;
    const { epic, plan } = await loadBacklogPlan({
      config,
      repoConfig,
      epicNumber,
      requireQueuedLabel: Boolean(flags["queued-only"]),
    });

    if (epic) {
      const s = epic.subIssuesSummary;
      console.log(
        `\nEpic #${epic.number}: ${epic.title} (${s.completed}/${s.total} done, ${s.percentCompleted}%)`
      );
    } else {
      console.log(`\nRepo queue (${config.labels.queued}) for ${repoFull}`);
    }
    console.log(
      `Execution: ${config.runtime.executionMode} | Merge policy: ${config.mergePolicy.mode}`
    );
    console.log(
      `Drivers: Implementer=${config.runtime.implementerDriver}→${config.runtime.implementerFailover}, Verifier=${config.runtime.verifierDriver}→${config.runtime.verifierFailover}\n`
    );

    console.log(`Eligible subtasks (${plan.eligible.length}):`);
    for (const item of plan.eligible) {
      const tier = selectModelTier(item.issue.labels);
      const labels = item.issue.labels.join(", ");
      console.log(`  - #${item.issue.number} [tier:${tier}] ${item.issue.title}`);
      console.log(`      labels: ${labels || "(none)"}`);
    }

    const openSkipped = plan.skipped.filter((s) => s.reason !== "already_closed");
    console.log(`\nSkipped open subtasks (${openSkipped.length}):`);
    for (const s of openSkipped) {
      const extra = s.openDeps?.length ? ` (waiting on #${s.openDeps.join(", #")})` : "";
      console.log(`  - #${s.issue.number} [${s.reason}${extra}] ${s.issue.title}`);
    }
    console.log(
      `\nAlready closed: ${plan.skipped.filter((s) => s.reason === "already_closed").length}`
    );
    return;
  }

  if (command === "shepherd") {
    const outcomes = await shepherdOpenPrs({ config, repoConfig, state, logger });
    console.log(JSON.stringify(outcomes, null, 2));
    return;
  }

  if (command === "run") {
    const epicNumber = flags.epic ? Number.parseInt(String(flags.epic), 10) : null;
    const maxSubtasks = flags.max
      ? Number.parseInt(String(flags.max), 10)
      : config.budgets.maxSubtasksPerRun;
    const pollSec = Number.parseInt(process.env.FACTORY_POLL_INTERVAL_SEC || "300", 10);

    do {
      const summary = await runFactoryPass({
        config,
        repoConfig,
        epicNumber,
        requireQueuedLabel: Boolean(flags["queued-only"]),
        maxSubtasks,
        state,
        logger,
      });
      logger.info("factory_pass_complete", {
        repo: repoFull,
        shepherdCount: summary.shepherdOutcomes.length,
        processedCount: summary.results.length,
      });

      if (!flags.loop) break;
      await sleep(pollSec * 1000);
    } while (true);
    return;
  }

  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
