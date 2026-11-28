import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createPullRequest, setActionSink } from "../src/github.mjs";
import { createIssueWorktree } from "../src/worktree.mjs";

function fakeGh(dir, script) {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\necho "$@" >> ${dir}/gh.log\n${script}\n`);
  fs.chmodSync(path.join(dir, "bin", "gh"), 0o755);
  return { bin: path.join(dir, "bin"), log: () => fs.readFileSync(path.join(dir, "gh.log"), "utf8") };
}

test("a retry reopens the closed draft instead of opening another PR; new PRs log pr_created", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-reopen-"));
  const events = [];
  setActionSink((e) => events.push(e));
  const prevPath = process.env.PATH;
  try {
    const gh = fakeGh(dir, `case "$*" in
  *"--state open"*) echo "[]" ;;
  *"--state closed"*) echo '[{"number":1321,"url":"https://github.com/o/r/pull/1321","mergedAt":null}]' ;;
  *) echo "" ;;
esac`);
    process.env.PATH = `${gh.bin}:${prevPath}`;
    const res = await createPullRequest("o", "r", { base: "main", head: "factory/issue-1161-x", title: "T", body: "B", draft: true });
    assert.deepEqual(res, { number: 1321, url: "https://github.com/o/r/pull/1321", reused: true, reopened: true });
    assert.match(gh.log(), /pr reopen 1321/);
    assert.doesNotMatch(gh.log(), /pr create/);
    assert.deepEqual(events.map((e) => e.type), ["pr_reopened"]);

    const gh2 = fakeGh(path.join(dir, "2"), `case "$*" in
  *"pr list"*) echo "[]" ;;
  *"pr create"*) echo "https://github.com/o/r/pull/1400" ;;
esac`);
    process.env.PATH = `${gh2.bin}:${prevPath}`;
    events.length = 0;
    const created = await createPullRequest("o", "r", { base: "main", head: "factory/issue-7-y", title: "T", body: "B" });
    assert.equal(created.number, 1400);
    assert.deepEqual(events.map((e) => [e.type, e.issue, e.data.number]), [["pr_created", 7, 1400]]);
  } finally {
    process.env.PATH = prevPath;
    setActionSink(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a retry rebuilds a polluted branch from main and keeps the old tip as a backup ref", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-pollute-"));
  const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, stdio: "pipe" }).toString().trim();
  const prev = process.env.FACTORY_POLLUTED_DIFF_FILES;
  process.env.FACTORY_POLLUTED_DIFF_FILES = "2";
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "base");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(seed, "checkout", "-q", "-b", "factory/issue-9-metering");
    for (const f of ["x1", "x2", "x3"]) fs.writeFileSync(path.join(seed, f), f);
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "polluted");
    git(seed, "push", "-q", "origin", "factory/issue-9-metering");
    const reposDir = path.join(tmp, "repos");
    fs.mkdirSync(reposDir);
    git(reposDir, "clone", "-q", path.join(tmp, "origin.git"), "r");
    const repoConfig = { owner: "o", name: "r", defaultBranch: "main", cloneUrl: path.join(tmp, "origin.git") };
    const wt = await createIssueWorktree({ reposDir, worktreesDir: path.join(tmp, "wt"), repoConfig, issueNumber: 9, title: "metering" });
    assert.equal(git(wt.worktreePath, "rev-parse", "HEAD"), git(path.join(reposDir, "r"), "rev-parse", "origin/main"), "rebuilt from main");
    assert.equal(fs.existsSync(path.join(wt.worktreePath, "x1")), false);
    assert.ok(git(path.join(reposDir, "r"), "rev-parse", "refs/factory-backup/issue-9"), "old tip kept");
  } finally {
    if (prev === undefined) delete process.env.FACTORY_POLLUTED_DIFF_FILES;
    else process.env.FACTORY_POLLUTED_DIFF_FILES = prev;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
