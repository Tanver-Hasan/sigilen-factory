import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { invokeAgent } from "../src/drivers/index.mjs";
import { StateStore } from "../src/state.mjs";

test("#1231: an unhealthy CLI goes last, so the one healthy CLI gets the work first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-health-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "devin";
    config.runtime.implementerFailover = "claude";
    state.data.driverHealth = { devin: { status: "auth_error" } };
    const calls = [];
    const res = await invokeAgent({ config, state, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir, sandboxRunner: async ({ command }) => (calls.push(command), { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "" }) });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["claude"], "devin is not tried before the healthy CLI");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a CLI that is not logged in is stopped at once, cooled down, and the next CLI takes over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-auth-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = loadConfig();
    config.runtime.implementerDriver = "claude";
    config.runtime.implementerFailover = "cursor";
    const calls = [];
    const res = await invokeAgent({
      config, state, role: "implementer", prompt: "x", worktreePath: dir, baseRepoPath: dir,
      sandboxRunner: async ({ command }) => (calls.push(command), command === "claude" ? { code: 1, stdout: "", stderr: "Error: not logged in. Please run /login." } : { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "" }),
    });
    assert.equal(res.ok, true);
    assert.deepEqual(calls, ["claude", "agent"]);
    assert.equal(state.isDriverCoolingDown("claude"), true, "skipped for an hour");
    assert.equal(state.data.driverHealth.claude.status, "auth_error");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
