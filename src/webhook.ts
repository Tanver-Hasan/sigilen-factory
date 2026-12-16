import crypto from "node:crypto";

/**
 * Verify GitHub HMAC-SHA256 webhook signature (`X-Hub-Signature-256`) using constant-time comparison.
 * Fails closed when secret or signature is missing or malformed.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string | null | undefined
): boolean {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const providedHex = signatureHeader.slice("sha256=".length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return false;
  }
  const expectedHex = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return crypto.timingSafeEqual(Buffer.from(providedHex, "hex"), Buffer.from(expectedHex, "hex"));
}

export interface WebhookDirective {
  shouldDispatch: boolean;
  /** "shepherd": re-inspect PRs/deploys now; "factory_pass": claim newly queued work. */
  action: "shepherd" | "factory_pass" | "refresh" | "decisions";
  conversationId: string;
  signalType: string;
  body: string;
  repoName: string;
  prNumber?: number;
}

const isFactoryBranch = (ref: unknown) => typeof ref === "string" && ref.startsWith("factory/issue-");

/**
 * Translate an authenticated GitHub webhook event into a deterministic factory action (no LLM in
 * the loop), or ignore events that cannot move a factory PR or deploy forward.
 */
export function routeGitHubWebhook(
  eventName: string,
  payload: Record<string, unknown>,
  queuedLabel = "factory:queued"
): WebhookDirective | null {
  const repoObj = payload.repository as { name?: string } | undefined;
  const repoName = repoObj?.name || "Sigilen";
  const conversationId = `factory-${repoName.toLowerCase()}`;
  const directive = (
    action: WebhookDirective["action"],
    signalType: string,
    body: string,
    prNumber?: number
  ): WebhookDirective => ({ shouldDispatch: true, action, conversationId, signalType, body, repoName, prNumber });

  if (eventName === "issues" && payload.action === "labeled") {
    const label = (payload.label as { name?: string } | undefined)?.name;
    const issue = payload.issue as { number?: number; title?: string } | undefined;
    if (label === queuedLabel && issue?.number) {
      return directive(
        "factory_pass",
        "github.issue.queued",
        `Issue #${issue.number} ("${issue.title ?? ""}") in ${repoName} was labeled ${queuedLabel}. Plan the queue and process eligible subtasks.`
      );
    }
  }

  // The owner's own actions: closing or relabelling issues refreshes "Needs you" and Blocked; a comment on a
  // waiting issue is read as a decision right away (instead of on the next coordinator run).
  if (eventName === "issues" && ["closed", "reopened", "labeled", "unlabeled"].includes(String(payload.action))) {
    const issue = payload.issue as { number?: number } | undefined;
    if (issue?.number) return directive("refresh", `github.issue.${payload.action}`, `Issue #${issue.number} in ${repoName} was ${payload.action}.`);
  }
  if (eventName === "issue_comment" && payload.action === "created") {
    const issue = payload.issue as { number?: number; labels?: Array<{ name?: string }>; pull_request?: unknown } | undefined;
    if (issue?.number && !issue.pull_request && (issue.labels || []).some((l) => l?.name === "needs-owner-approval")) {
      return directive("decisions", "github.issue.owner_comment", `New comment on waiting issue #${issue.number} in ${repoName}.`);
    }
  }

  const pr = payload.pull_request as { number?: number; merged?: boolean; head?: { ref?: string } } | undefined;
  if (
    (eventName === "pull_request_review" && payload.action === "submitted") ||
    (eventName === "pull_request_review_comment" && payload.action === "created")
  ) {
    if (pr?.number && isFactoryBranch(pr.head?.ref)) {
      return directive(
        "shepherd",
        "github.pr.review",
        `New review feedback arrived on factory PR #${pr.number} in ${repoName}.`,
        pr.number
      );
    }
  }

  if (
    eventName === "pull_request" &&
    ["closed", "synchronize", "ready_for_review", "reopened"].includes(String(payload.action)) &&
    pr?.number &&
    isFactoryBranch(pr.head?.ref)
  ) {
    return directive(
      "shepherd",
      pr.merged ? "github.pr.merged" : `github.pr.${payload.action}`,
      `Factory PR #${pr.number} in ${repoName} was ${pr.merged ? "merged" : payload.action}.`,
      pr.number
    );
  }

  // A push to the default branch is the moment open branches start to conflict: check them now, not at the next poll.
  if (eventName === "push") {
    const ref = String(payload.ref || "");
    const defaultBranch = String((payload.repository as { default_branch?: string } | undefined)?.default_branch || "main");
    if (ref === `refs/heads/${defaultBranch}` && !payload.deleted) {
      return directive("shepherd", "github.push.default_branch", `${defaultBranch} moved in ${repoName}: open factory pull requests are checked for conflicts.`);
    }
    return null;
  }

  // A plain comment on a pull request (not a review). Comments by apps are left to the review events and the poll,
  // so the factory's own comments do not wake it.
  if (eventName === "issue_comment" && payload.action === "created") {
    const issue = payload.issue as { number?: number; pull_request?: unknown } | undefined;
    const sender = payload.sender as { type?: string } | undefined;
    if (issue?.number && issue.pull_request && sender?.type !== "Bot") {
      return directive("shepherd", "github.pr.comment", `New comment on pull request #${issue.number} in ${repoName}.`, issue.number);
    }
  }

  if (eventName === "check_suite" && payload.action === "completed") {
    const suite = payload.check_suite as { head_branch?: string; conclusion?: string } | undefined;
    if (isFactoryBranch(suite?.head_branch)) {
      return directive(
        "shepherd",
        "github.ci.completed",
        `CI check suite completed (${suite?.conclusion ?? "unknown"}) for branch ${suite?.head_branch} in ${repoName}.`
      );
    }
  }

  if (eventName === "check_run" && payload.action === "completed") {
    const run = payload.check_run as
      | { name?: string; conclusion?: string; check_suite?: { head_branch?: string } }
      | undefined;
    if (isFactoryBranch(run?.check_suite?.head_branch)) {
      return directive(
        "shepherd",
        "github.check_run.completed",
        `Check "${run?.name ?? ""}" completed (${run?.conclusion ?? "unknown"}) on ${run?.check_suite?.head_branch} in ${repoName}.`
      );
    }
  }

  if (eventName === "workflow_run" && payload.action === "completed") {
    const run = payload.workflow_run as { name?: string; path?: string; head_branch?: string; conclusion?: string } | undefined;
    if (/deploy/i.test(`${run?.name ?? ""} ${run?.path ?? ""}`) || isFactoryBranch(run?.head_branch)) {
      return directive(
        "shepherd",
        "github.workflow_run.completed",
        `Workflow "${run?.name ?? ""}" completed (${run?.conclusion ?? "unknown"}) on ${run?.head_branch ?? "?"} in ${repoName}.`
      );
    }
  }

  if (eventName === "deployment_status") {
    const status = payload.deployment_status as { state?: string } | undefined;
    return directive("shepherd", "github.deployment_status", `Deployment status ${status?.state ?? "unknown"} in ${repoName}.`);
  }

  return null;
}

/**
 * Who may hand an issue to the factory by label (Foreman's trust check): GitHub sends "labeled" even for labels an issue
 * template adds for any reporter, so the sender must hold triage permission or more on the repository. GitHub Apps
 * (bots) are trusted except Dependabot.
 */
export async function senderMayQueue(
  repoFull: string,
  sender: { login?: string; type?: string } | undefined,
  run: (cmd: string, args: string[], opts: { timeoutMs: number }) => Promise<{ code: number; stdout: string }>
): Promise<boolean> {
  const login = String(sender?.login || "");
  if (!login) return false;
  if (sender?.type === "Bot" || login.endsWith("[bot]")) return login !== "dependabot[bot]";
  const res = await run("gh", ["api", `repos/${repoFull}/collaborators/${encodeURIComponent(login)}/permission`, "--jq", ".permission"], { timeoutMs: 15_000 }).catch(() => ({ code: 1, stdout: "" }));
  return res.code === 0 && ["admin", "maintain", "write", "triage"].includes(String(res.stdout || "").trim());
}

/** Has GitHub delivered a signed event recently (30 minutes)? */
export function webhooksAlive(lastDeliveryAt: number, now = Date.now(), windowMs = 30 * 60_000): boolean {
  return lastDeliveryAt > 0 && now - lastDeliveryAt < windowMs;
}

/** The in-flight poll runs every tick without webhooks, and every `slowEvery`-th tick while they arrive. */
export function shouldPoll(tick: number, lastDeliveryAt: number, now = Date.now(), slowEvery = Number(process.env.FACTORY_INFLIGHT_POLL_SLOW_EVERY) || 5): boolean {
  return !webhooksAlive(lastDeliveryAt, now) || tick % slowEvery === 0;
}
