import { createHook, sleep } from "workflow";

export interface PrPilotInput {
  repo: string;
  issue: number;
  pr: number;
}

/** Start token that admits one PR Pilot run per PR. */
export const prPilotRunToken = (repo: string, pr: number) => `pr-run:${repo}#${pr}`;
/** Hook the GitHub webhook resumes (CI finished, review, push) so the run reacts at once instead of after 5 minutes. */
export const prWakeToken = (repo: string, pr: number) => `pr-wake:${repo}#${pr}`;

/**
 * Durable PR Pilot for one PR: a pass every 5 minutes (PR Pilot's existing logic for this PR only: CI fixes, review
 * threads, rebuilds, auto-merge) until the PR is merged or closed. Survives restarts; once merged, the after-merge
 * workflow takes over. Gives up after ~7 days of no change (the regular pass then picks the PR up again).
 */
export async function prPilotWorkflow(input: PrPilotInput) {
  "use workflow";
  const wakes = createHook<{ event: string }>({ token: prWakeToken(input.repo, input.pr) })[Symbol.asyncIterator]();
  let nextWake = wakes.next();
  for (let i = 0; i < 2016; i++) {
    const state = await pilotOnce(input);
    if (state !== "open") {
      await release(input);
      return { state };
    }
    const woke = await Promise.race([nextWake.then(() => true), sleep("5m").then(() => false)]);
    if (woke) nextWake = wakes.next();
  }
  // Hand the PR back to the regular pass (otherwise it would stay marked as owned by a durable run).
  await release(input);
  return { state: "open", gaveUp: true };
}

async function release(input: PrPilotInput) {
  "use step";
  const { releasePrPilot } = await import("../src/durable-steps.mjs");
  await releasePrPilot(input);
}

async function pilotOnce(input: PrPilotInput): Promise<string> {
  "use step";
  const { pilotPrOnce } = await import("../src/durable-steps.mjs");
  return pilotPrOnce(input);
}

// Retries per step: small, safe-to-repeat steps retry more; transient errors back off (RetryableError).
(pilotOnce as unknown as { maxRetries: number }).maxRetries = 5;
(release as unknown as { maxRetries: number }).maxRetries = 5;
