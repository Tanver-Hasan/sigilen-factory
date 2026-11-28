import type { IssueRunInput } from "./issue-pipeline.ts";

export interface ReviewCycleInput extends IssueRunInput {
  cycle: number;
}

/**
 * Durable issue pipeline, version 3: every stage is its own durable step (a restart boundary), and every Gate B
 * result is sealed to the exact content it reviewed (content hash), so no stage is ever repeated for the same code.
 *  1. implement  - claim, worktree, implementer; ends once the implementation is recorded (checkpoint first).
 *  2. gate A     - checks, scoped tests + flake check, Semgrep, fix loop; ends once Gate A passes (draft PR open).
 *  3. review     - pre-checks (wiring, UI coverage) and the independent Gate B review of that exact content.
 *  4. rework     - planned fix (read-only high-tier plan, high-tier fixer), then Gate A again; back to review.
 *  5. publish    - reuses the sealed Gate B pass and opens the ready PR.
 * A crash re-runs only the current step, once. Versions 1 and 2 stay bundled for runs started before this.
 */
export async function issuePipelineWorkflowV3(input: IssueRunInput) {
  "use workflow";
  const implemented = await implementStepV3(input);
  if (implemented.status !== "implemented") return implemented;
  const gateA = await gateAStepV3(input);
  if (gateA.status !== "gate_a_passed") return gateA;
  let cycle = 1;
  for (let i = 0; i < 8; i++) {
    const review = await reviewStepV3({ ...input, cycle });
    if (review.status === "gate_b_passed") return await publishStepV3({ ...input, cycle });
    if (review.status !== "gate_b_rework") return review;
    const rework = await reworkStepV3({ ...input, cycle });
    if (rework.status !== "gate_a_passed") return rework;
    cycle = Number(rework.cycle) || cycle + 1;
  }
  return { status: "blocked", issue: input.issue, reason: "review_cycles_exhausted" };
}

async function implementStepV3(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "implemented" });
}

async function gateAStepV3(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "gate_a_passed" });
}

async function reviewStepV3(input: ReviewCycleInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "gate_b_reviewed", startCycle: input.cycle });
}

async function reworkStepV3(input: ReviewCycleInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { stopAfter: "rework_done", startCycle: input.cycle });
}

async function publishStepV3(input: ReviewCycleInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input, { startCycle: input.cycle, stepName: "publish" });
}
// Agent and review steps: one automatic re-run after a crash (they resume from saved work and sealed results);
// publishing is cheap and safe to repeat (PR creation reuses an open PR), so it retries more.
(implementStepV3 as unknown as { maxRetries: number }).maxRetries = 1;
(gateAStepV3 as unknown as { maxRetries: number }).maxRetries = 1;
(reviewStepV3 as unknown as { maxRetries: number }).maxRetries = 1;
(reworkStepV3 as unknown as { maxRetries: number }).maxRetries = 1;
(publishStepV3 as unknown as { maxRetries: number }).maxRetries = 3;
