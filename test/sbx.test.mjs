import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { buildSbxCreateArgs, runInSbx, sandboxNameFor, toHostPath } from "../src/drivers/sbx.mjs";
import { createSbxBridge, validateSbxArgs } from "../scripts/sbx-bridge.mjs";

const FAKE_SBX = path.join(path.dirname(fileURLToPath(import.meta.url)), "helpers", "fake-sbx.mjs");

function makeRepo(name = "Sigilen-issue-7") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sbx-"));
  const repo = path.join(dir, name);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  fs.writeFileSync(path.join(repo, "impl.ts"), "export const x = 1;\n");
  return { dir, repo };
}

test("sbx workspaces keep the orchestrator's paths even when the host folder differs", () => {
  const map = "/data=C:\\factory-data";
  assert.equal(toHostPath("/data/worktrees/Sigilen-issue-7", map), "C:\\factory-data\\worktrees\\Sigilen-issue-7");
  assert.equal(toHostPath("/elsewhere/x", map), "/elsewhere/x");
  assert.equal(sandboxNameFor("/data/worktrees/Sigilen-issue-7"), "vf-Sigilen-issue-7");
  const previous = process.env.FACTORY_SBX_PATH_MAP;
  process.env.FACTORY_SBX_PATH_MAP = map;
  try {
    const args = buildSbxCreateArgs({ name: "vf-x", worktreePath: "/data/worktrees/Sigilen-issue-7", baseRepoPath: "/data/repos/Sigilen", template: "factory-agents:latest", memory: "8g" });
    assert.deepEqual(args.slice(-3), [
      "shell",
      "C:\\factory-data\\worktrees\\Sigilen-issue-7:/data/worktrees/Sigilen-issue-7",
      "C:\\factory-data\\repos\\Sigilen\\.git:/data/repos/Sigilen/.git",
    ]);
    assert.ok(args.includes("-t") && args.includes("factory-agents:latest"));
  } finally {
    if (previous === undefined) delete process.env.FACTORY_SBX_PATH_MAP;
    else process.env.FACTORY_SBX_PATH_MAP = previous;
  }
});

test("runInSbx creates one sandbox per worktree, streams output, and reverts read-only edits", async () => {
  const { dir, repo } = makeRepo();
  process.env.FACTORY_SBX_BIN = FAKE_SBX;
  process.env.FAKE_SBX_DB = path.join(dir, "fake-sbx.json");
  try {
    const lines = [];
    const first = await runInSbx({ worktreePath: repo, baseRepoPath: repo, shellCmd: "echo hello; echo world", onStdoutLine: (l) => lines.push(l) });
    assert.equal(first.code, 0);
    assert.deepEqual(lines, ["hello", "world"]);
    const second = await runInSbx({ worktreePath: repo, baseRepoPath: repo, command: "cat", args: ["impl.ts"] });
    assert.match(second.stdout, /export const x = 1/);
    const calls = JSON.parse(fs.readFileSync(process.env.FAKE_SBX_DB, "utf8")).calls;
    assert.equal(calls.filter((c) => c.includes("create")).length, 1, "the sandbox is reused across runs");

    const ro = await runInSbx({ worktreePath: repo, baseRepoPath: repo, readOnly: true, shellCmd: "echo tampered > impl.ts; touch extra.ts" });
    assert.notEqual(ro.code, 0);
    assert.match(ro.stderr, /reverted/);
    assert.equal(fs.readFileSync(path.join(repo, "impl.ts"), "utf8"), "export const x = 1;\n");
    assert.equal(fs.existsSync(path.join(repo, "extra.ts")), false);
  } finally {
    delete process.env.FACTORY_SBX_BIN;
    delete process.env.FAKE_SBX_DB;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the host bridge only runs the factory's own sbx calls, inside allowed folders", () => {
  const roots = ["/srv/factory-data"];
  assert.equal(validateSbxArgs(["--no-input", "create", "--no-progress", "--name", "vf-a", "-m", "8g", "shell", "/srv/factory-data/worktrees/a:/data/worktrees/a"], roots), null);
  assert.equal(validateSbxArgs(["--no-input", "exec", "-i", "-e", "A=1", "vf-a", "claude", "-p"], roots), null);
  assert.equal(validateSbxArgs(["--no-input", "rm", "-f", "vf-a"], roots), null);
  assert.match(validateSbxArgs(["--no-input", "create", "--name", "vf-a", "shell", "/home/me"], roots), /outside allowed roots/);
  assert.match(validateSbxArgs(["--no-input", "create", "--name", "vf-a", "shell", "/srv/factory-data/../etc"], roots), /outside allowed roots/);
  assert.match(validateSbxArgs(["--no-input", "create", "--name", "vf-a", "claude", "/srv/factory-data/x"], roots), /shell/);
  assert.match(validateSbxArgs(["--no-input", "exec", "-u", "root", "vf-a", "id"], roots), /not allowed/);
  assert.match(validateSbxArgs(["--no-input", "rm", "my-personal-sandbox"], roots), /vf-/);
  assert.match(validateSbxArgs(["reset"], roots), /not allowed/);
});

test("runInSbx works through the authenticated host bridge with streamed output", async () => {
  const { dir, repo } = makeRepo("Sigilen-issue-8");
  const token = "bridge-token-for-tests-123";
  const server = createSbxBridge({ token, roots: [dir], sbxBin: FAKE_SBX });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  process.env.FAKE_SBX_DB = path.join(dir, "fake-sbx.json");
  process.env.FACTORY_SBX_BRIDGE_URL = url;
  process.env.FACTORY_SBX_BRIDGE_TOKEN = token;
  try {
    const lines = [];
    const res = await runInSbx({ worktreePath: repo, baseRepoPath: repo, shellCmd: "echo via-bridge", onStdoutLine: (l) => lines.push(l) });
    assert.equal(res.code, 0);
    assert.deepEqual(lines, ["via-bridge"]);
    const unauthorized = await fetch(`${url}/sbx`, { method: "POST", body: JSON.stringify({ args: ["ls"] }) });
    assert.equal(unauthorized.status, 401);
    const rejected = await fetch(`${url}/sbx`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ args: ["reset"] }) });
    assert.equal(rejected.status, 400);
  } finally {
    delete process.env.FAKE_SBX_DB;
    delete process.env.FACTORY_SBX_BRIDGE_URL;
    delete process.env.FACTORY_SBX_BRIDGE_TOKEN;
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
