export interface SelfTestInput {
  id: string;
  seconds: number;
}

/**
 * Crash-recovery self-test (used by `npm run chaos`): a slow step, then a finishing step. Kill and restart the factory
 * during the slow step: the run must finish, with the slow step started at most twice and the finish recorded once.
 */
export async function durableSelfTestWorkflow(input: SelfTestInput) {
  "use workflow";
  await slowStep(input);
  await finishStep(input);
  return { id: input.id, done: true };
}

async function slowStep(input: SelfTestInput) {
  "use step";
  const { selfTestSlowStep } = await import("../src/durable-steps.mjs");
  await selfTestSlowStep(input);
}

async function finishStep(input: SelfTestInput) {
  "use step";
  const { selfTestFinish } = await import("../src/durable-steps.mjs");
  await selfTestFinish(input);
}
