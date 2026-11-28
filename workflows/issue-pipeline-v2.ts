import type { IssueRunInput } from "./issue-pipeline.ts";

/**
 * Durable issue pipeline, version 2 (phase 3): three steps, each a restart boundary.
 *  1. implement: claim, worktree, implementer; ends once the implementation is recorded (worktree kept, checkpoint).
 *  2. Gate A: the repo's checks, scoped tests + flake check, Semgrep, and the fix loop until Gate A passes; the draft PR
 *     opens so CI starts. Ends there (worktree kept, checkpoint saved).
 *  3. verify and publish: resumes at Gate B (Gate A results reused by diff hash), rework cycles, then the ready PR.
 * A crash re-runs only the current step, once. Version 1 (issue-pipeline.ts) stays for runs started before this.
 */
export async function issuePipelineWorkflowV2(input: IssueRunInput) {
  "use workflow";
  const implemented = await implementStepV2(input);
  if (implemented.status !== "implemented") return implemented;
  const gateA = await gateAStepV2(input);
  if (gateA.status !== "gate_a_passed") return gateA;
  return await verifyAndPublishStepV2(input);
}

async function implementStepV2(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "implemented" });
}

async function gateAStepV2(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "gate_a_passed" });
}

async function verifyAndPublishStepV2(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input);
}
// One automatic re-run after a crash per step; the pipeline's own retries and escalation handle everything else.
(implementStepV2 as unknown as { maxRetries: number }).maxRetries = 1;
(gateAStepV2 as unknown as { maxRetries: number }).maxRetries = 1;
(verifyAndPublishStepV2 as unknown as { maxRetries: number }).maxRetries = 1;
