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
 * Durable issue pipeline (phase 1): the whole existing pipeline (claim → implement → Gate A → fixes → Gate B → PR)
 * runs as one step. If the process dies mid-run, the engine runs the step again once, and the pipeline resumes from
 * its recorded stage and saved checkpoint. Later phases split it into one step per stage.
 */
export async function issuePipelineWorkflow(input: IssueRunInput) {
  "use workflow";
  return await runPipeline(input);
}

async function runPipeline(input: IssueRunInput): Promise<Record<string, unknown>> {
  "use step";
  const { runIssuePipelineStep } = await import("../src/durable-steps.mjs");
  return runIssuePipelineStep(input);
}
// One automatic re-run after a crash; the pipeline's own retries and escalation handle everything else.
(runPipeline as unknown as { maxRetries: number }).maxRetries = 1;
