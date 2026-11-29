import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { workAlreadyDone } from "../src/coordinator.mjs";
import { ensureGitIdentity, runCmd } from "../src/exec.mjs";
import { classifyMerge } from "../src/shepherd.mjs";

test("every git command the factory starts has an identity, and one already set is kept", () => {
  const env = {};
  assert.deepEqual(ensureGitIdentity(env), { name: "VerifyX Factory", email: "verifyx-factory@users.noreply.github.com" });
  assert.equal(env.GIT_COMMITTER_NAME, "VerifyX Factory");
  assert.equal(env.GIT_COMMITTER_EMAIL, "verifyx-factory@users.noreply.github.com");
  const preset = { GIT_AUTHOR_NAME: "Someone", GIT_AUTHOR_EMAIL: "s@example.com", FACTORY_GIT_NAME: "Bot" };
  ensureGitIdentity(preset);
  assert.deepEqual([preset.GIT_AUTHOR_NAME, preset.GIT_COMMITTER_NAME], ["Someone", "Bot"]);
  assert.ok(process.env.GIT_AUTHOR_NAME && process.env.GIT_COMMITTER_EMAIL, "set for this process when the module loads");
});

test("a merge of the default branch is read as clean, a conflict, or a failure to merge at all", () => {
  assert.equal(classifyMerge({ code: 0, conflictedFiles: [] }), "clean");
  assert.equal(classifyMerge({ code: 1, conflictedFiles: ["docs/a.md"] }), "conflict");
  // Exit 128 with no conflicting file is git refusing to merge (no identity, a missing ref): not a conflict.
  assert.equal(classifyMerge({ code: 128, conflictedFiles: [] }), "failed");
});

test("with the identity in place, git reports the conflicting file instead of stopping with exit 128", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-conflict-"));
  // No global or system git config: only what the factory's own environment provides.
  const bare = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "no-global"), GIT_CONFIG_NOSYSTEM: "1", HOME: root };
  const git = (...args) => execFileSync("git", args, { cwd: root, env: bare, stdio: "pipe" }).toString();
  try {
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, "guide.md"), "stale-if-error=86400\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "factory/issue-1");
    fs.writeFileSync(path.join(root, "guide.md"), "stale-if-error=600 (branch wording)\n");
    git("commit", "-q", "-am", "branch");
    git("checkout", "-q", "main");
    fs.writeFileSync(path.join(root, "guide.md"), "stale-if-error=600\n");
    git("commit", "-q", "-am", "main");
    git("checkout", "-q", "factory/issue-1");

    const merged = await runCmd("git", ["merge", "--no-commit", "--no-ff", "main"], { cwd: root, env: bare, timeoutMs: 30_000 });
    const unmerged = git("diff", "--name-only", "--diff-filter=U").trim().split("\n").filter(Boolean);
    assert.deepEqual(unmerged, ["guide.md"]);
    assert.equal(classifyMerge({ code: merged.code, conflictedFiles: unmerged }), "conflict");

    // The same merge without any identity is the failure the factory used to read as "no conflicting files".
    git("merge", "--abort");
    const anonymous = Object.fromEntries(Object.entries(bare).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)));
    const failed = await runCmd("git", ["merge", "--no-commit", "--no-ff", "main"], { cwd: root, env: { ...anonymous, EMAIL: "" }, timeoutMs: 30_000 });
    if (failed.code === 128) {
      const none = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], { cwd: root, env: bare }).toString().trim();
      assert.equal(classifyMerge({ code: failed.code, conflictedFiles: none ? none.split("\n") : [] }), "failed");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("an issue whose work already exists is not split into new issues", () => {
  assert.equal(workAlreadyDone(null), "");
  assert.equal(workAlreadyDone({ stage: "queued" }), "");
  assert.match(workAlreadyDone({ previousWork: { branch: "factory-archive/issue-1350-pr-1427" }, rebuiltFromPr: 1427 }), /kept on factory-archive\/issue-1350-pr-1427/);
  assert.match(workAlreadyDone({ rebuiltFromPr: 1427 }), /rebuilt from pull request #1427/);
  assert.match(workAlreadyDone({ prNumber: 9 }), /pull request #9/);
  assert.match(workAlreadyDone({ implCompleted: true }), /implementation is finished/);
  assert.match(workAlreadyDone({ checkpointSha: "abc" }), /saved progress/);
});
