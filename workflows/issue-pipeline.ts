export interface IssueRunInput {
  repo: string;
  issue: number;
  epic: number | null;
  /** The CLI choice the scheduler made for this issue (implementer/verifier driver and failover). */
  runtime?: Record<string, string>;
}

/** Start token that admits one pipeline run per issue. */
export const issueRunToken = (repo: string, issue: number) => `issue-run:${repo}#${issue}`;

/**
 * Durable issue pipeline (phase 2): two steps.
 *  1. implement: claim, worktree, implementer run; ends once the implementation is recorded (worktree kept,
 *     checkpoint saved). A crash mid-run re-runs it once, resuming from the latest checkpoint.
 *  2. verify and publish: resumes at Gate A from the kept worktree, then fixes, Gate B and the PR. A crash re-runs
 *     only this step; the finished implementation is never repeated.
 */
export async function issuePipelineWorkflow(input: IssueRunInput) {
  "use workflow";
  const implemented = await implementStep(input);
  if (implemented.status !== "implemented") return implemented;
  return await verifyAndPublishStep(input);
}

async function implementStep(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "implemented" });
}

async function verifyAndPublishStep(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input);
}
// One automatic re-run after a crash per step; the pipeline's own retries and escalation handle everything else.
(implementStep as unknown as { maxRetries: number }).maxRetries = 1;
(verifyAndPublishStep as unknown as { maxRetries: number }).maxRetries = 1;
