import assert from "node:assert/strict";
import test from "node:test";
import { archiveBranchName } from "../src/github.mjs";
import { linkCheckpointOnIssue, previousWorkNote } from "../src/orchestrator.mjs";

const REPO = { owner: "o", name: "r", defaultBranch: "main" };
const store = (initial = {}) => {
  const items = new Map(Object.entries(initial).map(([k, v]) => [Number(k), v]));
  return { items, getItem: (_repo, n) => items.get(n), upsertItem: (_repo, n, patch) => items.set(n, { ...(items.get(n) || {}), ...patch }) };
};

test("the issue is told once where its unfinished work is saved, and only when it reached GitHub", async () => {
  const state = store({ 7: {} });
  const comments = [];
  const comment = async (_o, _r, n, body) => comments.push({ n, body });
  const input = { state, repoConfig: REPO, repoFull: "o/r", issueNumber: 7, comment };

  assert.equal(await linkCheckpointOnIssue({ ...input, result: { saved: false, reason: "no changes" } }), false);
  const warnings = [];
  assert.equal(await linkCheckpointOnIssue({ ...input, result: { saved: true, pushed: false, local: true, blocked: "security scan" }, log: { warn: (e, f) => warnings.push([e, f.reason]) } }), false);
  assert.deepEqual(warnings, [["checkpoint_not_on_github", "security scan"]], "a checkpoint that stayed on this machine is reported");
  assert.equal(comments.length, 0);

  assert.equal(await linkCheckpointOnIssue({ ...input, result: { saved: true, pushed: true, sha: "a".repeat(40) } }), true);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /Work in progress is saved[\s\S]*factory-checkpoint\/issue-7[\s\S]*compare\/main\.\.\.factory-checkpoint\/issue-7/);
  assert.equal(await linkCheckpointOnIssue({ ...input, result: { saved: true, pushed: true, sha: "b".repeat(40) } }), false, "said once");
  assert.equal(comments.length, 1);
});

test("a rebuild is handed the closed pull request's work instead of starting from nothing", async () => {
  const sha = "c".repeat(40);
  const fetches = [];
  const run = async (_cmd, args) => {
    fetches.push(args.join(" "));
    return { code: 0, stdout: "", stderr: "" };
  };

  // Recorded when the pull request was closed.
  const state = store({ 12: { previousWork: { branch: archiveBranchName(12, 345), sha, pr: 345 } } });
  const note = await previousWorkNote({ state, repoConfig: REPO, repoFull: "o/r", issueNumber: 12, worktreePath: "/wt", run });
  assert.match(fetches[0], /fetch --quiet origin \+refs\/heads\/factory-archive\/issue-12-pr-345:refs\/remotes\/origin\/factory-archive\/issue-12-pr-345/);
  assert.match(note, /PR #345 implemented this issue and passed the checks and the review/);
  assert.match(note, /git apply --3way/);

  // Rebuilt before the work was kept: only the pull request's number is known. Its commit is still on GitHub.
  const older = store({ 13: { rebuiltFromPr: 400 } });
  const kept = [];
  const recovered = await previousWorkNote({
    state: older,
    repoConfig: REPO,
    repoFull: "o/r",
    issueNumber: 13,
    worktreePath: "/wt",
    run,
    prHead: async () => sha,
    keep: async (_o, _r, branch, s) => (kept.push([branch, s]), { branch, sha: s, url: "u" }),
  });
  assert.deepEqual(kept, [["factory-archive/issue-13-pr-400", sha]]);
  assert.deepEqual(older.getItem("o/r", 13).previousWork, { branch: "factory-archive/issue-13-pr-400", sha, pr: 400 });
  assert.match(recovered, /PR #400/);

  // Nothing to hand over, or the fetch failed: no note, the attempt proceeds as before.
  assert.equal(await previousWorkNote({ state: store({ 14: {} }), repoConfig: REPO, repoFull: "o/r", issueNumber: 14, worktreePath: "/wt", run }), "");
  assert.equal(await previousWorkNote({ state, repoConfig: REPO, repoFull: "o/r", issueNumber: 12, worktreePath: "/wt", run: async () => ({ code: 128 }) }), "");
});
