import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { routeGitHubWebhook, verifyGitHubWebhookSignature } from "../src/webhook.ts";

test("verifyGitHubWebhookSignature validates HMAC-SHA256 and fails closed", () => {
  const secret = "test-webhook-secret";
  const body = JSON.stringify({ action: "labeled" });
  const goodSig =
    "sha256=" + crypto.createHmac("sha256", secret).update(body, "utf8").digest("hex");

  assert.equal(verifyGitHubWebhookSignature(body, goodSig, secret), true);
  assert.equal(verifyGitHubWebhookSignature(body, "sha256=" + "0".repeat(64), secret), false);
  assert.equal(verifyGitHubWebhookSignature(body, "", secret), false);
  assert.equal(verifyGitHubWebhookSignature(body, goodSig, ""), false);
  assert.equal(verifyGitHubWebhookSignature(body, "md5=abcd", secret), false);
});

test("routeGitHubWebhook dispatches queued issues, factory PR reviews, and CI completions", () => {
  const queued = routeGitHubWebhook("issues", {
    action: "labeled",
    label: { name: "factory:queued" },
    issue: { number: 1137, title: "Cut logs" },
    repository: { name: "Sigilen" },
  });
  assert.equal(queued?.signalType, "github.issue.queued");
  assert.equal(queued?.conversationId, "factory-sigilen");

  // Any other label change refreshes "Needs you" / Blocked, without starting a factory run.
  const otherLabel = routeGitHubWebhook("issues", {
    action: "labeled",
    label: { name: "bug" },
    issue: { number: 1137, title: "Cut logs" },
    repository: { name: "Sigilen" },
  });
  assert.equal(otherLabel?.action, "refresh");
  assert.equal(
    routeGitHubWebhook("issue_comment", { action: "created", issue: { number: 1139, labels: [{ name: "needs-owner-approval" }] }, repository: { name: "Sigilen" } })?.action,
    "decisions",
    "the owner's comment on a waiting issue is read as a decision right away"
  );
  assert.equal(routeGitHubWebhook("issue_comment", { action: "created", issue: { number: 1, labels: [] }, repository: { name: "Sigilen" } }), null, "other comments are ignored");

  const review = routeGitHubWebhook("pull_request_review", {
    action: "submitted",
    pull_request: { number: 1205, head: { ref: "factory/issue-1137-cut-logs" } },
    repository: { name: "Sigilen" },
  });
  assert.equal(review?.signalType, "github.pr.review");

  const nonFactoryPr = routeGitHubWebhook("pull_request_review", {
    action: "submitted",
    pull_request: { number: 1206, head: { ref: "feat/manual-branch" } },
    repository: { name: "Sigilen" },
  });
  assert.equal(nonFactoryPr, null);

  const ci = routeGitHubWebhook("check_suite", {
    action: "completed",
    check_suite: { head_branch: "factory/issue-539-invites", conclusion: "success" },
    repository: { name: "Sigilen" },
  });
  assert.equal(ci?.signalType, "github.ci.completed");
});

test("routeGitHubWebhook maps merge, CI, deploy and queue events to deterministic actions", () => {
  const repository = { name: "Sigilen" };
  assert.equal(
    routeGitHubWebhook("issues", { action: "labeled", label: { name: "factory:queued" }, issue: { number: 7 }, repository })?.action,
    "factory_pass"
  );
  const merged = routeGitHubWebhook("pull_request", {
    action: "closed",
    pull_request: { number: 12, merged: true, head: { ref: "factory/issue-7-x" } },
    repository,
  });
  assert.deepEqual([merged?.action, merged?.signalType, merged?.prNumber], ["shepherd", "github.pr.merged", 12]);
  assert.equal(
    routeGitHubWebhook("check_run", { action: "completed", check_run: { name: "Checks", check_suite: { head_branch: "factory/issue-7-x" } }, repository })?.action,
    "shepherd"
  );
  assert.equal(
    routeGitHubWebhook("workflow_run", { action: "completed", workflow_run: { name: "Deploy Workers", head_branch: "main" }, repository })?.signalType,
    "github.workflow_run.completed"
  );
  assert.equal(
    routeGitHubWebhook("workflow_run", { action: "completed", workflow_run: { name: "Lint", head_branch: "main" }, repository }),
    null
  );
  assert.equal(
    routeGitHubWebhook("pull_request", { action: "opened", pull_request: { number: 3, head: { ref: "factory/issue-1-y" } }, repository }),
    null
  );
});
