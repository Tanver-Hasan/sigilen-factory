import { createHook, sleep } from "workflow";

export interface DecisionInput {
  repo: string;
  issue: number;
  title: string;
}

export interface DecisionPayload {
  action: string;
}

/** Hook token a Mission Control action resumes; start token that admits one run per issue. */
export const decisionToken = (repo: string, issue: number) => `decision:${repo}#${issue}`;
export const decisionRunToken = (repo: string, issue: number) => `decision-run:${repo}#${issue}`;

/**
 * Durable wait for the owner's decision on one issue. It survives restarts and deploys: reminders are recorded
 * after 1, 3 and 7 days (the 7-day one also alerts), and the run ends as soon as the owner acts in Mission Control.
 */
export async function ownerDecisionWorkflow(input: DecisionInput) {
  "use workflow";
  const hook = createHook<DecisionPayload>({ token: decisionToken(input.repo, input.issue) });
  for (const wait of ["1d", "3d", "7d"] as const) {
    const winner = await Promise.race([hook, sleep(wait).then(() => "timeout" as const)]);
    if (winner !== "timeout") {
      await recordDecision(input, winner);
      return winner;
    }
    await remindOwner(input, wait);
  }
  const decided = await hook;
  await recordDecision(input, decided);
  return decided;
}

async function remindOwner(input: DecisionInput, after: string) {
  "use step";
  const { recordReminder } = await import("../src/durable-steps.mjs");
  await recordReminder(input, after);
}

async function recordDecision(input: DecisionInput, decided: DecisionPayload) {
  "use step";
  const { recordDecisionEvent } = await import("../src/durable-steps.mjs");
  await recordDecisionEvent(input, decided);
}

// Retries per step: small, safe-to-repeat steps retry more; transient errors back off (RetryableError).
(remindOwner as unknown as { maxRetries: number }).maxRetries = 5;
(recordDecision as unknown as { maxRetries: number }).maxRetries = 5;
