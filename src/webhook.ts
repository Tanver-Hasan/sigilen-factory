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
  conversationId: string;
  signalType: string;
  body: string;
  repoName: string;
}

/**
 * Translate an authenticated GitHub webhook event into a Flue dispatch signal
 * (or ignore irrelevant events to save tokens).
 */
export function routeGitHubWebhook(
  eventName: string,
  payload: Record<string, unknown>,
  queuedLabel = "factory:queued"
): WebhookDirective | null {
  const repoObj = payload.repository as { name?: string } | undefined;
  const repoName = repoObj?.name || "VerifyX";

  if (eventName === "issues" && payload.action === "labeled") {
    const label = (payload.label as { name?: string } | undefined)?.name;
    const issue = payload.issue as { number?: number; title?: string } | undefined;
    if (label === queuedLabel && issue?.number) {
      return {
        shouldDispatch: true,
        conversationId: `factory-${repoName.toLowerCase()}`,
        signalType: "github.issue.queued",
        repoName,
        body: `Issue #${issue.number} ("${issue.title ?? ""}") in ${repoName} was labeled ${queuedLabel}. Plan the queue and process eligible subtasks.`,
      };
    }
  }

  if (
    (eventName === "pull_request_review" && payload.action === "submitted") ||
    (eventName === "pull_request_review_comment" && payload.action === "created")
  ) {
    const pr = payload.pull_request as
      | { number?: number; head?: { ref?: string } }
      | undefined;
    if (pr?.number && pr.head?.ref?.startsWith("factory/issue-")) {
      return {
        shouldDispatch: true,
        conversationId: `factory-${repoName.toLowerCase()}`,
        signalType: "github.pr.review",
        repoName,
        body: `New review feedback arrived on factory PR #${pr.number} in ${repoName}. Run shepherd_prs for ${repoName} to address unresolved threads and check merge readiness.`,
      };
    }
  }

  if (eventName === "check_suite" && payload.action === "completed") {
    const suite = payload.check_suite as
      | { head_branch?: string; conclusion?: string }
      | undefined;
    if (suite?.head_branch?.startsWith("factory/issue-")) {
      return {
        shouldDispatch: true,
        conversationId: `factory-${repoName.toLowerCase()}`,
        signalType: "github.ci.completed",
        repoName,
        body: `CI check suite completed (${suite.conclusion ?? "unknown"}) for branch ${suite.head_branch} in ${repoName}. Run shepherd_prs for ${repoName} to fix failures or merge/park if green.`,
      };
    }
  }

  return null;
}
