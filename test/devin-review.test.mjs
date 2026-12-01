import assert from "node:assert/strict";
import test from "node:test";
import { assessDevinReview, normalizeDevinReviewComments } from "../src/devin-review.mjs";
import { pipelineStepForTrackedItem } from "../src/drivers/stream-tracker.mjs";
import { collectActionablePrFeedback } from "../src/shepherd.mjs";

const head = "abc123";

test("a PR with no Devin review is still pending", () => {
  const result = assessDevinReview({
    pr: { headRefOid: head, reviewThreads: { nodes: [] }, reviews: { nodes: [] } },
  });
  assert.equal(result.status, "pending");
});

test("an approval from Devin with no comments clears the PR", () => {
  const result = assessDevinReview({
    pr: {
      headRefOid: head,
      reviewThreads: { nodes: [] },
      reviews: {
        nodes: [{ author: { login: "devin-ai-integration[bot]" }, state: "APPROVED", body: "", commit: { oid: head } }],
      },
    },
  });
  assert.equal(result.status, "clear");
});

test("unresolved Devin review comments block the PR", () => {
  const result = assessDevinReview({
    pr: {
      headRefOid: head,
      reviews: { nodes: [] },
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            isOutdated: false,
            comments: { nodes: [{ author: { login: "devin-review[bot]" }, body: "This leaks a token" }] },
          },
        ],
      },
    },
  });
  assert.equal(result.status, "comments");
  assert.equal(result.commentCount, 1);
});

test("a stored Devin review only clears the commit it reviewed", () => {
  const same = assessDevinReview({
    pr: { headRefOid: head, reviewThreads: { nodes: [] }, reviews: { nodes: [] } },
    saved: { devinReview: { headOid: head, cleared: true, commentCount: 0 } },
  });
  const next = assessDevinReview({
    pr: { headRefOid: "def456", reviewThreads: { nodes: [] }, reviews: { nodes: [] } },
    saved: { devinReview: { headOid: head, cleared: true, commentCount: 0 } },
  });
  assert.equal(same.status, "clear");
  assert.equal(next.status, "pending");
});

test("a passing Devin Review check run with no comments clears the PR; a bare commit status does not", () => {
  const withContexts = (nodes) => ({
    headRefOid: head,
    reviewThreads: { nodes: [] },
    reviews: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
  });
  const clear = assessDevinReview({
    pr: withContexts([
      { name: "Devin Review", status: "COMPLETED", conclusion: "SUCCESS", app: "devin-ai-integration" },
    ]),
  });
  assert.equal(clear.status, "clear");

  const clearStatus = assessDevinReview({
    pr: withContexts([
      {
        context: "Devin Review",
        state: "SUCCESS",
        targetUrl: "https://app.devin.ai/review/tanver-hasan/verifyx/pull/1318",
      },
    ]),
  });
  assert.equal(clearStatus.status, "clear", "Devin's real StatusContext links to app.devin.ai");

  const spoofedStatus = assessDevinReview({ pr: withContexts([{ context: "Devin Review", state: "SUCCESS" }]) });
  assert.equal(spoofedStatus.status, "pending", "a bare commit status with no Devin URL must not clear");

  const spoofedOtherHost = assessDevinReview({
    pr: withContexts([{ context: "Devin Review", state: "SUCCESS", targetUrl: "https://example.com/devin" }]),
  });
  assert.equal(spoofedOtherHost.status, "pending", "non-Devin target URLs must not clear");

  const otherApp = assessDevinReview({
    pr: withContexts([{ name: "Devin Review", status: "COMPLETED", conclusion: "SUCCESS", app: "random-ci" }]),
  });
  assert.equal(otherApp.status, "pending");

  const pending = assessDevinReview({
    pr: {
      headRefOid: head,
      reviewThreads: { nodes: [] },
      reviews: { nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: [{ context: "Devin Review", state: "PENDING" }],
                },
              },
            },
          },
        ],
      },
    },
  });
  assert.equal(pending.status, "pending");

  const blockedByComment = assessDevinReview({
    pr: {
      headRefOid: head,
      reviews: { nodes: [] },
      reviewThreads: {
        nodes: [
          {
            isResolved: false,
            isOutdated: false,
            comments: { nodes: [{ author: { login: "devin-ai-integration[bot]" }, body: "Fix null deref" }] },
          },
        ],
      },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                contexts: {
                  nodes: [{ context: "Devin Review", state: "SUCCESS" }],
                },
              },
            },
          },
        ],
      },
    },
  });
  assert.equal(blockedByComment.status, "comments");
});

test("normalizeDevinReviewComments keeps path and body and prefixes the reviewer", () => {
  const comments = normalizeDevinReviewComments([
    { path: "src/app.ts", line: "12", body: "Null check is missing" },
    { path: "", body: "ignored" },
  ]);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].path, "src/app.ts");
  assert.equal(comments[0].line, 12);
  assert.match(comments[0].body, /^Devin review: Null check/);
});

test("pipeline step stays on Devin review until that review has no comments", () => {
  const waiting = pipelineStepForTrackedItem({ stage: "pr_open", prNumber: 7 });
  const blocked = pipelineStepForTrackedItem({
    stage: "pr_open",
    prNumber: 7,
    devinReview: { cleared: false, commentCount: 2 },
  });
  const clear = pipelineStepForTrackedItem({
    stage: "pr_open",
    prNumber: 7,
    devinReview: { cleared: true, commentCount: 0 },
  });
  assert.match(waiting, /waiting for a Devin review/);
  assert.match(blocked, /comments must be resolved/);
  assert.match(clear, /no comments/);
});

test("collectActionablePrFeedback collects threads, CHANGES_REQUESTED bodies, and top-level PR bug comments from any provider", () => {
  const pr = {
    reviewThreads: {
      nodes: [
        { id: "PRRT_1", isResolved: false, isOutdated: false, path: "a.ts", comments: { nodes: [{ author: { login: "cursor[bot]" }, body: "Race condition" }] } },
        { id: "PRRT_2", isResolved: true, isOutdated: false, path: "b.ts", comments: { nodes: [{ author: { login: "devin[bot]" }, body: "Resolved" }] } },
      ],
    },
    reviews: {
      nodes: [
        { id: "PRR_1", state: "CHANGES_REQUESTED", author: { login: "alice" }, body: "Please handle null tenant id in handler." },
        { id: "PRR_2", state: "COMMENTED", author: { login: "cursor[bot]" }, body: "<!-- BUGBOT_REVIEW --> Cursor Bugbot summary" },
        { id: "PRR_3", state: "CHANGES_REQUESTED", author: { login: "bob" }, body: "Already fixed earlier in previous cycle." },
      ],
    },
    comments: {
      nodes: [
        { id: "IC_1", author: { login: "coderabbitai[bot]" }, body: "Found an unhandled promise rejection in log-sinks.ts line 44." },
        { id: "IC_2", author: { login: "cloudflare-workers-and-pages[bot]" }, body: "Deploying with Cloudflare Workers preview URL..." },
        { id: "IC_3", author: { login: "Tanver-Hasan" }, body: "<!-- factory-shepherd:addressed -->\nAddressed 1 PR review comment(s)." },
        { id: "IC_4", author: { login: "devin-ai-integration[bot]" }, body: "Already handled comment from earlier pass." },
        // Cursor's rollout status notice (PR #1347): a deployment status, not review feedback.
        {
          id: "IC_5",
          author: { login: "cursor[bot]" },
          body: "**Rollout plan could not be created** · [Rollout details](https://cursor.com/automations/rollouts)\n\nRollout plan could not be created because the team reached its usage limit.\n<!-- cursor:planning-failed -->\n<!-- cursor:sticky:change-monitor-plan -->",
        },
      ],
    },
  };

  const { unresolvedThreads, actionableComments } = collectActionablePrFeedback(pr, ["PRR_3", "IC_4"]);
  assert.equal(unresolvedThreads.length, 1);
  assert.equal(unresolvedThreads[0].id, "PRRT_1");
  assert.deepEqual(
    actionableComments.map((c) => ({ id: c.id, kind: c.kind })),
    [
      { id: "PRR_1", kind: "review_body" },
      { id: "IC_1", kind: "pr_comment" },
    ]
  );
});
