import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lateSignals, bottleneckReport } from "../src/bottlenecks.mjs";
import { semgrepRuleSummary } from "../src/gates.mjs";
import { reviewerKind, reviewLesson } from "../src/shepherd.mjs";
import { blockKey, factoryBuildId, retryFactoryFaults, selectFactoryFaultRetries } from "../src/unblock-research.mjs";
import { analyzeWatch, buildSnapshot } from "../src/watch.mjs";

test("the implementer is told the blocking rule checks in words: baseline rules plus the repository's own", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-rules-"));
  try {
    fs.mkdirSync(path.join(dir, ".factory", "semgrep"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".factory", "semgrep", "repo.yml"),
      ["rules:", "  - id: repo-no-raw-sql", "    severity: ERROR", "    message: >", "      Build SQL with the query helper, not string concatenation.", "    pattern: db.exec($X + ...)", "  - id: repo-note-only", "    severity: INFO", '    message: "Only a note."', "    pattern: foo()", ""].join("\n")
    );
    const text = semgrepRuleSummary({ owner: "o", name: "no-such-repo" }, { worktreePath: dir });
    assert.match(text, /- `vf-no-eval`: eval\(\) runs arbitrary code/);
    assert.match(text, /- `repo-no-raw-sql`: Build SQL with the query helper/, "a folded message is read from the next line");
    assert.doesNotMatch(text, /repo-note-only/, "a rule that does not block is left out");
    assert.equal(semgrepRuleSummary({ name: "x", semgrep: false }), "");
    assert.equal(semgrepRuleSummary({ name: "x" }, { max: 2 }).split("\n").length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a review finding keeps who raised it, as a lesson and as a count", () => {
  assert.equal(reviewerKind("cursor[bot]"), "bugbot");
  assert.equal(reviewerKind("devin-ai-integration[bot]"), "devin");
  assert.equal(reviewerKind("copilot-pull-request-reviewer"), "copilot");
  assert.equal(reviewerKind("some-linter[bot]"), "other_bot");
  assert.equal(reviewerKind("Tanver-Hasan"), "human");
  assert.equal(reviewerKind(""), "unknown");
  assert.equal(
    reviewLesson({ login: "cursor[bot]", path: "packages/server/src/a.ts", body: "### Bug: tenant id is not checked before the delete\n\n<!-- hidden -->\nDetails follow." }),
    "Cursor Bugbot finding in packages/server/src/a.ts: Bug: tenant id is not checked before the delete"
  );
  assert.equal(reviewLesson({ login: "someone", body: "ok" }), "", "nothing worth keeping");

  const late = lateSignals([
    { outcome: "merged", reviewFindingRounds: 2, reviewRoundsBy: { bugbot: 2, devin: 1 }, ciFailuresAfterGateB: 1 },
    { outcome: "pr_open", reviewFindingRounds: 1, reviewRoundsBy: { bugbot: 1 } },
    { outcome: "pr_open", ciFailuresAfterGateB: 2 },
    { outcome: "blocked" },
  ]);
  assert.deepEqual(late, { attempts: 4, reachedPr: 3, ciFailuresAfterReview: 3, attemptsWithCiFailureAfterReview: 2, reviewRounds: 3, attemptsWithReviewRounds: 2, reviewRoundsBy: { bugbot: 3, devin: 1 } });
  const report = bottleneckReport({ attempts: [{ outcome: "pr_open", ciFailuresAfterGateB: 1, reviewRoundsBy: { bugbot: 3 }, reviewFindingRounds: 3 }] });
  assert.match(report.findings.join("\n"), /1 of 1 pull requests failed CI after the factory's reviewer passed them/);
  assert.match(report.findings.join("\n"), /3 review-fix rounds came from bugbot/);
  assert.equal(report.late.reviewRounds, 3);
});

test("a block the research agent put down to the factory is retried once, after a different factory build is running", async () => {
  const repoFull = "o/r";
  const reason = "Gate A failed (affected-typecheck) after 3 fix retries";
  const fault = (extra = {}) => ({ key: blockKey(reason), action: "factory_problem", rootCause: "the install was stale", ...extra });
  const items = [
    { repo: repoFull, issueNumber: 1, stage: "blocked", reason, unblock: fault({ build: "old" }) },
    { repo: repoFull, issueNumber: 2, stage: "blocked", reason, unblock: fault() }, // diagnosed before builds were recorded
    { repo: repoFull, issueNumber: 3, stage: "blocked", reason, unblock: fault({ build: "new" }) }, // same build: nothing changed
    { repo: repoFull, issueNumber: 4, stage: "blocked", reason, unblock: fault({ build: "old", buildRetries: 1 }) }, // already retried
    { repo: repoFull, issueNumber: 5, stage: "blocked", reason: "a different block now", unblock: fault({ build: "old" }) },
    { repo: repoFull, issueNumber: 6, stage: "blocked", reason, unblock: { ...fault({ build: "old" }), action: "needs_owner" } },
    { repo: repoFull, issueNumber: 7, stage: "blocked", reason, prNumber: 70, unblock: fault({ build: "old" }) },
    { repo: repoFull, issueNumber: 8, stage: "blocked", reason, deferred: true, unblock: fault({ build: "old" }) },
  ];
  assert.deepEqual(selectFactoryFaultRetries({ items, repoFull, build: "new" }).map((i) => i.issueNumber), [1, 2, 7]);
  assert.deepEqual(selectFactoryFaultRetries({ items, repoFull, build: "new", live: new Set([1]) }).map((i) => i.issueNumber), [2, 7]);
  assert.deepEqual(selectFactoryFaultRetries({ items, repoFull, build: "" }), [], "an unknown build never retries");

  const comments = [];
  const labels = [];
  const saved = new Map();
  const state = { listItems: () => items, upsertItem: (_repo, n, patch) => saved.set(n, patch), recordEvent: () => {} };
  const api = { commentOnIssue: async (_o, _r, n, body) => comments.push({ n, body }), editIssueLabels: async (_o, _r, n, change) => labels.push({ n, ...change }) };
  const config = { labels: { queued: "factory:queued", blocked: "factory:blocked", inProgress: "factory:in-progress" } };
  const done = await retryFactoryFaults({ config, repoConfig: { owner: "o", name: "r" }, state, api, build: "new" });
  assert.deepEqual(done, [1, 2, 7]);
  assert.match(comments[0].body, /trying again after a factory update[\s\S]*> the install was stale/);
  assert.deepEqual(labels[0], { n: 1, add: ["factory:queued"], remove: ["factory:blocked", "factory:in-progress"] });
  assert.deepEqual(labels[2].add, [], "an issue with a pull request goes back to PR Pilot, not the queue");
  assert.equal(saved.get(1).stage, "approved");
  assert.equal(saved.get(7).stage, "pr_open");
  assert.deepEqual({ build: saved.get(1).unblock.build, retries: saved.get(1).unblock.buildRetries, reason: saved.get(1).reason }, { build: "new", retries: 1, reason: "" });
  // The same block coming back is not retried again, on this build or a later one.
  const again = [{ repo: repoFull, issueNumber: 1, stage: "blocked", reason, unblock: saved.get(1).unblock }];
  assert.deepEqual(selectFactoryFaultRetries({ items: again, repoFull, build: "newer" }), []);

  assert.equal(factoryBuildId({ FACTORY_BUILD_ID: "abc" }), "abc");
  assert.match(factoryBuildId({}), /^[0-9a-f]{12}$/);
});

test("work on an open pull request does not count against the build slots", () => {
  const snap = buildSnapshot({
    now: Date.parse("2026-11-28T18:00:00Z"),
    slots: 3,
    pipelines: [
      { issueNumber: 1, phase: "implementing", activeDriver: "claude" },
      { issueNumber: 2, phase: "gate_a", activeDriver: "claude" },
      { issueNumber: 3, phase: "pr_review", activeDriver: "claude" },
      { issueNumber: 4, phase: "monitoring_deploy" },
    ],
  });
  assert.deepEqual(snap.slots, { max: 3, used: 2 });
  // A snapshot written before this change counted all four: the analysis recounts from what was running.
  const r = analyzeWatch([{ ...snap, slots: { max: 3, used: 4 } }]);
  assert.equal(r.slots.averageUsed, 2);
  assert.equal(r.slots.utilisationPct, 67);
});

test("a resumed branch that is behind the default branch gets its fixes before the checks run", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mergeDefaultBranchIfBehind } = await import("../src/worktree.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-behind-"));
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
  try {
    const origin = path.join(root, "origin");
    const work = path.join(root, "work");
    fs.mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(origin, "tsconfig.json"), "{}\n");
    fs.writeFileSync(path.join(origin, "a.txt"), "one\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    git(root, "clone", "-q", origin, work);
    git(work, "checkout", "-q", "-b", "factory/issue-1");
    fs.writeFileSync(path.join(work, "feature.txt"), "work\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "feature");
    assert.deepEqual(await mergeDefaultBranchIfBehind({ worktreePath: work }), { merged: false, behind: 0 });

    fs.writeFileSync(path.join(origin, "tsconfig.json"), '{ "preserveSymlinks": true }\n');
    git(origin, "commit", "-q", "-am", "fix on main");
    assert.deepEqual(await mergeDefaultBranchIfBehind({ worktreePath: work }), { merged: true, behind: 1 });
    assert.match(fs.readFileSync(path.join(work, "tsconfig.json"), "utf8"), /preserveSymlinks/);
    assert.equal(fs.readFileSync(path.join(work, "feature.txt"), "utf8"), "work\n");

    // Uncommitted work that does not collide is carried over the merge.
    fs.writeFileSync(path.join(origin, "b.txt"), "from main\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "main adds b");
    fs.writeFileSync(path.join(work, "feature.txt"), "work in progress\n");
    fs.writeFileSync(path.join(work, "draft.txt"), "untracked\n");
    git(work, "add", "-N", "draft.txt"); // agents do this; a plain stash refuses it
    assert.deepEqual(await mergeDefaultBranchIfBehind({ worktreePath: work }), { merged: true, behind: 1, carriedUncommitted: true });
    assert.equal(git(work, "stash", "list").trim(), "", "the shared stash list is not used");
    assert.equal(fs.readFileSync(path.join(work, "b.txt"), "utf8"), "from main\n");
    assert.equal(fs.readFileSync(path.join(work, "feature.txt"), "utf8"), "work in progress\n");
    assert.equal(fs.readFileSync(path.join(work, "draft.txt"), "utf8"), "untracked\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "wip");

    // A conflict, with uncommitted or committed work, is undone.
    fs.writeFileSync(path.join(origin, "a.txt"), "main side\n");
    git(origin, "commit", "-q", "-am", "main edits a");
    fs.writeFileSync(path.join(work, "a.txt"), "local edit\n");
    fs.writeFileSync(path.join(work, "new-untracked.txt"), "kept\n");
    assert.equal((await mergeDefaultBranchIfBehind({ worktreePath: work })).reason, "conflict with uncommitted work");
    assert.equal(fs.readFileSync(path.join(work, "a.txt"), "utf8"), "local edit\n", "the uncommitted edit is back as it was");
    assert.equal(fs.readFileSync(path.join(work, "new-untracked.txt"), "utf8"), "kept\n");
    assert.equal(git(work, "stash", "list").trim(), "");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "branch edits a");
    assert.deepEqual(await mergeDefaultBranchIfBehind({ worktreePath: work }), { merged: false, behind: 1, reason: "conflict", conflictedFiles: ["a.txt"] });
    assert.equal(git(work, "status", "--porcelain").trim(), "");
    assert.equal(fs.readFileSync(path.join(work, "a.txt"), "utf8"), "local edit\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
