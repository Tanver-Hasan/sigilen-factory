import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getDiffSummary } from "../src/worktree.mjs";

function setupRepos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-diff-"));
  const run = (cwd, ...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "pipe" })
      .toString()
      .trim();
  const write = (dir, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  run(root, "init", "--bare", "-q", "-b", "main", "origin.git");
  const upstream = path.join(root, "upstream");
  run(root, "clone", "-q", path.join(root, "origin.git"), upstream);
  run(upstream, "checkout", "-q", "-b", "main");
  write(upstream, "shared.txt", "v1\n");
  run(upstream, "add", "-A");
  run(upstream, "commit", "-q", "-m", "base");
  run(upstream, "push", "-q", "origin", "main");

  const base = path.join(root, "base");
  run(root, "clone", "-q", path.join(root, "origin.git"), base);
  const wt = path.join(root, "wt");
  run(base, "worktree", "add", "-q", "-B", "factory/issue-1-x", wt, "origin/main");
  return { root, run, write, upstream, base, wt, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("getDiffSummary ignores upstream commits that landed on main after the branch was cut", async () => {
  const r = setupRepos();
  try {
    r.write(r.wt, "feature.txt", "new feature\n");

    r.write(r.upstream, ".github/workflows/ci.yml", "name: ci\n");
    r.write(r.upstream, "shared.txt", "v2\n");
    r.run(r.upstream, "add", "-A");
    r.run(r.upstream, "commit", "-q", "-m", "upstream change");
    r.run(r.upstream, "push", "-q", "origin", "main");
    r.run(r.base, "fetch", "-q", "origin");

    const summary = await getDiffSummary(r.wt, "main");
    assert.deepEqual(summary.changedFiles, ["feature.txt"]);
    assert.equal(summary.linesChanged, 1);
    assert.doesNotMatch(summary.diff, /shared\.txt|ci\.yml/);
  } finally {
    r.cleanup();
  }
});

test("getDiffSummary keeps freshly merged upstream changes out while a merge is in progress", async () => {
  const r = setupRepos();
  try {
    r.write(r.wt, "feature.txt", "new feature\n");
    r.run(r.wt, "add", "-A");
    r.run(r.wt, "commit", "-q", "-m", "feature");

    r.write(r.upstream, "shared.txt", "v2\n");
    r.run(r.upstream, "commit", "-q", "-am", "upstream change");
    r.run(r.upstream, "push", "-q", "origin", "main");
    r.run(r.base, "fetch", "-q", "origin");
    r.run(r.wt, "merge", "--no-commit", "--no-ff", "origin/main");

    const summary = await getDiffSummary(r.wt, "main");
    assert.deepEqual(summary.changedFiles, ["feature.txt"]);
  } finally {
    r.cleanup();
  }
});
