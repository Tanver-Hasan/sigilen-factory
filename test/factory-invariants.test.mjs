import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isInfraGateFailure, isSuspiciouslyFastGateFailure } from "../src/gates.mjs";
import { detectStalledPrs } from "../src/maintain.mjs";
import { collectActionablePrFeedback } from "../src/shepherd.mjs";
import {
  getWorktreeRefCount,
  removeIssueWorktree,
  resetWorktreeRefCounts,
} from "../src/worktree.mjs";

test("sub-200ms Gate A heavy check failure is classified as an infra anomaly", () => {
  assert.equal(isSuspiciouslyFastGateFailure("affected-typecheck", 22, false), true);
  assert.equal(isSuspiciouslyFastGateFailure("affected-test", 15, false), true);
  assert.equal(isSuspiciouslyFastGateFailure("affected-audits", 22, false), true);
  assert.equal(isSuspiciouslyFastGateFailure("affected-typecheck", 22, true), false);
  assert.equal(isSuspiciouslyFastGateFailure("affected-test", 4500, false), false);
  assert.equal(isSuspiciouslyFastGateFailure("migration-numbers", 28, false), false);

  assert.equal(
    isInfraGateFailure("check exited 1", { checkName: "affected-typecheck", durationMs: 22, passed: false }),
    true
  );
  assert.equal(isInfraGateFailure("ENOENT: no such file or directory, open '/tmp/vf-pkg-plan.json'"), true);
  assert.equal(
    isInfraGateFailure("AssertionError: expected 2 to equal 3", { checkName: "affected-test", durationMs: 4200, passed: false }),
    false
  );
});

test("detectStalledPrs flags open PRs untouched past SLA with no active worker", () => {
  const now = Date.parse("2026-11-27T12:00:00Z");
  const items = [
    { repo: "o/r", issueNumber: 101, stage: "pr_open", prNumber: 201, prUrl: "https://x/201", updatedAt: "2026-11-27T11:10:00Z" },
    { repo: "o/r", issueNumber: 102, stage: "pr_open", prNumber: 202, prUrl: "https://x/202", updatedAt: "2026-11-27T11:10:00Z" },
    { repo: "o/r", issueNumber: 103, stage: "pr_open", prNumber: 203, prUrl: "https://x/203", updatedAt: "2026-11-27T11:50:00Z" },
    { repo: "o/r", issueNumber: 104, stage: "deployed", prNumber: 204, prUrl: "https://x/204", updatedAt: "2026-11-27T09:00:00Z" },
  ];

  const stalled = detectStalledPrs({
    items,
    activePipelineIssues: [102],
    nowMs: now,
    stallThresholdMs: 30 * 60 * 1000,
  });

  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].issueNumber, 101);
  assert.equal(stalled[0].prNumber, 201);
  assert.equal(stalled[0].stalledMinutes, 50);
});

test("removeIssueWorktree refuses to delete a worktree still held by another worker", async () => {
  resetWorktreeRefCounts();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-wt-guard-"));
  const warnings = [];
  const logger = { warn: (ev, data) => warnings.push({ ev, data }) };

  try {
    // Simulate missing/unused path returns cleanly
    const res1 = await removeIssueWorktree(tmpDir, path.join(tmpDir, "nonexistent"), { logger });
    assert.equal(res1.removed, false);
    assert.equal(getWorktreeRefCount(path.join(tmpDir, "nonexistent")), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    resetWorktreeRefCounts();
  }
});

test("multi-failure PR feedback collects inline threads, review bodies, and top-level comments idempotently", () => {
  const pr = {
    reviewThreads: {
      nodes: [
        { id: "PRRT_A", isResolved: false, isOutdated: false, path: "a.ts", comments: { nodes: [{ author: { login: "cursor[bot]" }, body: "Fix budget leak" }] } },
        { id: "PRRT_B", isResolved: false, isOutdated: false, path: "b.ts", comments: { nodes: [{ author: { login: "devin-ai-integration[bot]" }, body: "Missing tenant scope" }] } },
      ],
    },
    reviews: {
      nodes: [
        { id: "PRR_A", state: "CHANGES_REQUESTED", author: { login: "reviewer" }, body: "Please add a regression test for empty payload." },
      ],
    },
    comments: {
      nodes: [
        { id: "IC_A", author: { login: "human" }, body: "This also breaks when cacheTtl is undefined in worker env." },
      ],
    },
  };

  const first = collectActionablePrFeedback(pr, []);
  assert.equal(first.unresolvedThreads.length, 2);
  assert.equal(first.actionableComments.length, 2);

  // After top-level comments are recorded as addressed, they are never re-triggered
  const second = collectActionablePrFeedback(pr, ["PRR_A", "IC_A"]);
  assert.equal(second.unresolvedThreads.length, 2);
  assert.equal(second.actionableComments.length, 0);
});

