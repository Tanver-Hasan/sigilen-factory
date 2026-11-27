import { projectRules } from "./project-rules.mjs";
import fs from "node:fs";
import path from "node:path";
import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { evalDb, wilson } from "./evals.mjs";
import { runCmd, runCmdOrThrow } from "./exec.mjs";
import { sanitizeUntrustedText } from "./untrusted-text.mjs";
import { ensureBaseRepo } from "./worktree.mjs";

/**
 * Private regression suite built from the repo's own merged PRs (SWE-bench style): each task is
 * the code before a PR, the PR's description as the instruction, and the PR's own tests as a
 * hidden verifier that must fail before the change and pass after it. Runs locally through the
 * factory's CLI drivers, so prompts, models and gate changes can be checked before rollout.
 */

const TEST_FILE = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$/;

/** Merged PRs that change both source and tests (and are not reverts) become candidate tasks. */
export function selectTaskCandidates(mergedPrs, { maxFiles = 30 } = {}) {
  return mergedPrs
    .filter((pr) => pr?.mergeCommit?.oid && !/^Revert\b/i.test(pr.title || ""))
    .map((pr) => {
      const files = (pr.files || []).map((f) => (typeof f === "string" ? f : f.path)).filter(Boolean);
      return { pr, testFiles: files.filter((f) => TEST_FILE.test(f)), sourceFiles: files.filter((f) => !TEST_FILE.test(f)) };
    })
    .filter((c) => c.testFiles.length > 0 && c.sourceFiles.length > 0 && c.testFiles.length + c.sourceFiles.length <= maxFiles)
    .map(({ pr, testFiles, sourceFiles }) => ({
      id: `pr-${pr.number}`,
      pr: pr.number,
      title: String(pr.title || ""),
      instruction: sanitizeUntrustedText(`${pr.title || ""}\n\n${pr.body || ""}`).slice(0, 6000),
      mergeSha: pr.mergeCommit.oid,
      testFiles,
      sourceFiles,
    }));
}

function saveTask(state, repo, task, status, extra = {}) {
  evalDb(state)
    .prepare("INSERT INTO regression_tasks (id, repo, status, data) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET status = excluded.status, data = excluded.data")
    .run(`${repo}#${task.id}`, repo, status, JSON.stringify({ ...task, ...extra, status }));
}

export function listRegressionTasks(state, repo, { status = null } = {}) {
  const rows = status
    ? evalDb(state).prepare("SELECT data FROM regression_tasks WHERE repo = ? AND status = ? ORDER BY id").all(repo, status)
    : evalDb(state).prepare("SELECT data FROM regression_tasks WHERE repo = ? ORDER BY id").all(repo);
  return rows.map((r) => JSON.parse(String(r.data)));
}

/** Mine merged PRs into candidate tasks (validated ones are kept as they are). */
export async function mineRegressionTasks({ repoConfig, state, count = 20, mergedPrs = null }) {
  const repo = `${repoConfig.owner}/${repoConfig.name}`;
  const prs =
    mergedPrs ||
    JSON.parse(
      (
        await runCmdOrThrow("gh", ["pr", "list", "-R", repo, "--state", "merged", "--limit", "200", "--json", "number,title,body,mergeCommit,files"], {
          timeoutMs: 120_000,
        })
      ).stdout || "[]"
    );
  const existing = new Set(listRegressionTasks(state, repo).map((t) => t.id));
  const fresh = selectTaskCandidates(prs).filter((t) => !existing.has(t.id)).slice(0, count);
  for (const task of fresh) saveTask(state, repo, task, "candidate");
  return fresh;
}

function verifyScript(repoConfig, files) {
  const quoted = files.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(" ");
  const verify = String(repoConfig.evalVerifyCmd || "vp test {files}").replaceAll("{files}", quoted);
  return [repoConfig.installCmd ? `(${repoConfig.installCmd})` : "", verify].filter(Boolean).join(" && ");
}

/** A detached worktree at the commit before the PR (first parent of its merge commit). */
async function taskWorktree(config, repoConfig, task, label) {
  const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
  await runCmd("git", ["-C", basePath, "fetch", "-q", "origin", task.mergeSha], { timeoutMs: 120_000 });
  const dir = path.join(config.runtime.worktreesDir, `_regression-${task.id}-${label}`);
  await runCmd("git", ["-C", basePath, "worktree", "remove", "--force", dir], { timeoutMs: 60_000 });
  fs.rmSync(dir, { recursive: true, force: true });
  await runCmdOrThrow("git", ["-C", basePath, "worktree", "add", "-q", "--detach", dir, `${task.mergeSha}^1`], { timeoutMs: 120_000 });
  const cleanup = () => runCmd("git", ["-C", basePath, "worktree", "remove", "--force", dir], { timeoutMs: 60_000 }).then(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { basePath, dir, cleanup };
}

const checkoutFrom = (dir, sha, files) => runCmd("git", ["-C", dir, "checkout", sha, "--", ...files], { timeoutMs: 60_000 });

async function runVerify({ config, repoConfig, task, wt }) {
  const res = await runInSandbox({
    runtime: config.runtime,
    worktreePath: wt.dir,
    baseRepoPath: wt.basePath,
    shellCmd: verifyScript(repoConfig, task.testFiles),
    timeoutMs: (Number(repoConfig.evalTimeoutMin) || 20) * 60_000,
  });
  return { passed: res.code === 0, tail: String(res.stdout || res.stderr || "").slice(-1500) };
}

/** Keep a task only if its hidden tests fail before the change and pass with the PR's own code. */
export async function validateRegressionTask({ config, repoConfig, state, task }) {
  const repo = `${repoConfig.owner}/${repoConfig.name}`;
  const wt = await taskWorktree(config, repoConfig, task, "validate");
  try {
    await checkoutFrom(wt.dir, task.mergeSha, task.testFiles);
    const before = await runVerify({ config, repoConfig, task, wt });
    if (before.passed) {
      saveTask(state, repo, task, "invalid", { reason: "hidden tests already pass before the change" });
      return { valid: false, reason: "passes_before" };
    }
    await checkoutFrom(wt.dir, task.mergeSha, task.sourceFiles);
    const after = await runVerify({ config, repoConfig, task, wt });
    if (!after.passed) {
      saveTask(state, repo, task, "invalid", { reason: "hidden tests fail even with the PR's code", tail: after.tail });
      return { valid: false, reason: "fails_after" };
    }
    saveTask(state, repo, task, "valid", { validatedAt: new Date().toISOString() });
    return { valid: true };
  } finally {
    await wt.cleanup();
  }
}

/** One trial: the driver implements the task without seeing the tests; the hidden tests decide. */
export async function runRegressionTask({ config, repoConfig, state, task, driver, trial = 1, lessonsBlock = "" }) {
  const wt = await taskWorktree(config, repoConfig, task, `${driver}-${trial}`);
  const started = Date.now();
  try {
    const prompt = renderPrompt("implementer", {
      PROJECT_RULES: projectRules({ repoConfig, worktreePath: wt.dir }),
      REPO_LESSONS: lessonsBlock,
      CONTEXT_PACK: "",
      EPIC_CONTEXT: "",
      ISSUE_NUMBER: task.pr,
      ISSUE_TITLE: task.title,
      ISSUE_LABELS: "regression-eval",
      ISSUE_BODY: task.instruction,
    });
    const res = await invokeAgent({
      config: { ...config, runtime: { ...config.runtime, implementerDriver: driver, implementerFailover: "" } },
      state: null,
      logger: null,
      role: "implementer",
      tier: "standard",
      prompt,
      worktreePath: wt.dir,
      baseRepoPath: wt.basePath,
      readOnly: false,
    });
    await checkoutFrom(wt.dir, task.mergeSha, task.testFiles);
    const verdict = res.ok ? await runVerify({ config, repoConfig, task, wt }) : { passed: false, tail: String(res.stderr || "").slice(-1500) };
    const run = {
      task: task.id,
      repo: `${repoConfig.owner}/${repoConfig.name}`,
      driver,
      model: res.model || null,
      trial,
      lessons: Boolean(lessonsBlock),
      passed: verdict.passed,
      durationMs: Date.now() - started,
      usage: res.usage || null,
      at: new Date().toISOString(),
    };
    evalDb(state)
      .prepare("INSERT INTO regression_runs (id, task, started_at, data) VALUES (?, ?, ?, ?)")
      .run(`${run.repo}#${task.id}#${driver}#${trial}#${started}`, task.id, run.at, JSON.stringify(run));
    return run;
  } finally {
    await wt.cleanup();
  }
}

/** pass@1 (first trial) and pass^k (every trial passed) per driver, with Wilson intervals. */
export function regressionReport(state, repo) {
  const tasks = listRegressionTasks(state, repo);
  const runs = evalDb(state)
    .prepare("SELECT data FROM regression_runs ORDER BY started_at")
    .all()
    .map((r) => JSON.parse(String(r.data)))
    .filter((r) => r.repo === repo);
  const byDriver = new Map();
  for (const r of runs) {
    const key = `${r.driver}${r.lessons ? "" : " (no lessons)"}`;
    if (!byDriver.has(key)) byDriver.set(key, new Map());
    const perTask = byDriver.get(key);
    if (!perTask.has(r.task)) perTask.set(r.task, []);
    perTask.get(r.task).push(r);
  }
  return {
    tasks: {
      candidate: tasks.filter((t) => t.status === "candidate").length,
      valid: tasks.filter((t) => t.status === "valid").length,
      invalid: tasks.filter((t) => t.status === "invalid").length,
    },
    drivers: [...byDriver.entries()].map(([driver, perTask]) => {
      const trials = [...perTask.values()];
      const multi = trials.filter((list) => list.length > 1);
      const all = trials.flat();
      return {
        driver,
        tasks: trials.length,
        passAt1: wilson(trials.filter((list) => list[0].passed).length, trials.length),
        passAllK: multi.length ? wilson(multi.filter((list) => list.every((r) => r.passed)).length, multi.length) : null,
        avgDurationSec: Math.round(all.reduce((s, r) => s + r.durationMs, 0) / all.length / 1000),
        costUsd: Math.round(all.reduce((s, r) => s + (r.usage?.costUsd || 0), 0) * 100) / 100,
      };
    }),
  };
}
