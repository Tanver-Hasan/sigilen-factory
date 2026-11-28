import { createHook, sleep } from "workflow";

export interface AfterMergeInput {
  repo: string;
  issue: number;
  pr: number;
}

/** Start token that admits one after-merge run per issue. */
export const afterMergeRunToken = (repo: string, issue: number) => `after-merge-run:${repo}#${issue}`;
/** Hook the GitHub webhook resumes when a deploy workflow run finishes, so the run checks at once. */
export const deployWakeToken = (repo: string, issue: number) => `deploy-wake:${repo}#${issue}`;

// Where PR Pilot leaves a merged issue once its deploy is decided (deployed, failed, skipped or never finished).
const SETTLED = ["deployed", "deploy_failed", "deploy_skipped", "deploy_unverified", "completed", "pr_closed", "closed"];

/**
 * Durable follow-up of a merged PR: checks the deploy every 2 minutes (reruns, remediation issue, canary probes,
 * rollback and the verification comment are PR Pilot's existing logic, run for this issue only), then waits until the
 * after-deploy checks are due and runs them. Survives restarts and deploys; gives up with an alert after ~12 hours.
 */
export async function afterMergeWorkflow(input: AfterMergeInput) {
  "use workflow";
  const wakes = createHook<{ event: string }>({ token: deployWakeToken(input.repo, input.issue) })[Symbol.asyncIterator]();
  let nextWake = wakes.next();
  let stage = "merged";
  for (let i = 0; i < 360 && !SETTLED.includes(stage); i++) {
    stage = await followUpOnce(input);
    if (!SETTLED.includes(stage)) {
      const woke = await Promise.race([nextWake.then(() => true), sleep("2m").then(() => false)]);
      if (woke) nextWake = wakes.next();
    }
  }
  if (!SETTLED.includes(stage)) {
    await reportStuck(input, stage);
    return { stage };
  }
  const dueAt = await afterDeployDueAt(input);
  if (dueAt) {
    await sleep(new Date(dueAt));
    await runAfterDeployChecks(input);
  }
  return { stage };
}

async function followUpOnce(input: AfterMergeInput): Promise<string> {
  "use step";
  const { followUpMergedIssue } = await import("../src/durable-steps.mjs");
  return followUpMergedIssue(input);
}

async function afterDeployDueAt(input: AfterMergeInput): Promise<string | null> {
  "use step";
  const { afterDeployDue } = await import("../src/durable-steps.mjs");
  return afterDeployDue(input);
}

async function runAfterDeployChecks(input: AfterMergeInput) {
  "use step";
  const { runAfterDeploy } = await import("../src/durable-steps.mjs");
  await runAfterDeploy(input);
}

async function reportStuck(input: AfterMergeInput, stage: string) {
  "use step";
  const { reportAfterMergeStuck } = await import("../src/durable-steps.mjs");
  await reportAfterMergeStuck(input, stage);
}

// Retries per step: small, safe-to-repeat steps retry more; transient errors back off (RetryableError).
(followUpOnce as unknown as { maxRetries: number }).maxRetries = 5;
(afterDeployDueAt as unknown as { maxRetries: number }).maxRetries = 5;
(runAfterDeployChecks as unknown as { maxRetries: number }).maxRetries = 3;
(reportStuck as unknown as { maxRetries: number }).maxRetries = 5;
