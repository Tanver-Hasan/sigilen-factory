import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { restoreCheckpoint, saveCheckpoint } from "../src/checkpoint.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stdio: "pipe" }).toString();

test("an agent's work survives a stop: checkpointed without touching its files, restored onto a newer main", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ckpt-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const seed = path.join(tmp, "seed");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), seed);
    fs.writeFileSync(path.join(seed, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(seed, "other.ts"), "export const other = 1;\n");
    git(seed, "add", "-A"); git(seed, "commit", "-q", "-m", "base"); git(seed, "push", "-q", "origin", "HEAD:main");

    // Attempt 1: the agent edits a file and creates a new one, then is stopped.
    const wt1 = path.join(tmp, "wt1");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), wt1);
    fs.writeFileSync(path.join(wt1, "a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(wt1, "new.ts"), "export const fresh = true;\n");
    const before = git(wt1, "status", "--porcelain");
    const saved = await saveCheckpoint({ worktreePath: wt1, issueNumber: 1146 });
    assert.equal(saved.saved, true);
    assert.equal(saved.pushed, true);
    assert.equal(git(wt1, "status", "--porcelain"), before, "the agent's files and index are untouched");
    assert.equal((await saveCheckpoint({ worktreePath: path.join(tmp, "seed"), issueNumber: 7 })).saved, false, "nothing to save without changes");

    // Meanwhile main moves on (an unrelated change).
    git(seed, "pull", "-q", "origin", "main");
    fs.writeFileSync(path.join(seed, "other.ts"), "export const other = 2;\n");
    git(seed, "commit", "-q", "-am", "main moves"); git(seed, "push", "-q", "origin", "HEAD:main");

    // Attempt 2 starts fresh from the newer main and gets the work back.
    const wt2 = path.join(tmp, "wt2");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), wt2);
    const restored = await restoreCheckpoint({ worktreePath: wt2, issueNumber: 1146 });
    assert.equal(restored.restored, true, JSON.stringify(restored));
    assert.equal(restored.files, 2);
    assert.equal(fs.readFileSync(path.join(wt2, "a.ts"), "utf8"), "export const a = 2;\n");
    assert.equal(fs.readFileSync(path.join(wt2, "new.ts"), "utf8"), "export const fresh = true;\n");
    assert.equal(fs.readFileSync(path.join(wt2, "other.ts"), "utf8"), "export const other = 2;\n", "newer main is not reverted");
    assert.equal((await restoreCheckpoint({ worktreePath: wt2, issueNumber: 999 })).restored, false, "no checkpoint, nothing restored");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a checkpoint that cannot reach GitHub is kept as a local ref and restored from it", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ckpt-local-"));
  try {
    git(tmp, "init", "-q", "--bare", "-b", "main", "origin.git");
    const wt = path.join(tmp, "wt");
    git(tmp, "clone", "-q", path.join(tmp, "origin.git"), wt);
    fs.writeFileSync(path.join(wt, "a.ts"), "export const a = 1;\n");
    git(wt, "add", "-A"); git(wt, "commit", "-q", "-m", "base"); git(wt, "push", "-q", "origin", "HEAD:main");
    // GitHub goes away.
    fs.renameSync(path.join(tmp, "origin.git"), path.join(tmp, "gone.git"));

    fs.writeFileSync(path.join(wt, "a.ts"), "export const a = 2;\n");
    fs.writeFileSync(path.join(wt, "new.ts"), "export const fresh = true;\n");
    const saved = await saveCheckpoint({ worktreePath: wt, issueNumber: 12 });
    assert.equal(saved.saved, true);
    assert.equal(saved.pushed, false, "the push could not happen");
    assert.equal(saved.local, true);
    assert.equal(git(wt, "rev-parse", "refs/factory-checkpoint/issue-12").trim(), saved.sha, "the commit is held by a local ref");

    // The worktree is wiped (a rebuilt branch, a fresh attempt); the work comes back without the remote.
    git(wt, "checkout", "-q", "--", "."); git(wt, "clean", "-fdq");
    const restored = await restoreCheckpoint({ worktreePath: wt, issueNumber: 12 });
    assert.equal(restored.restored, true, JSON.stringify(restored));
    assert.equal(restored.source, "local");
    assert.equal(fs.readFileSync(path.join(wt, "a.ts"), "utf8"), "export const a = 2;\n");
    assert.equal(fs.readFileSync(path.join(wt, "new.ts"), "utf8"), "export const fresh = true;\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
