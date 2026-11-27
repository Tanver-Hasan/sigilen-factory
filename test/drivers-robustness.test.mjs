import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildDriverInvocation, invokeAgent } from "../src/drivers/index.mjs";
import { runCmd } from "../src/exec.mjs";

test("concurrent Devin invocations each read their own prompt file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-devin-"));
  const fakeDevin = path.join(dir, "devin");
  fs.writeFileSync(
    fakeDevin,
    `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.argv[process.argv.indexOf("--prompt-file") + 1];
setTimeout(() => process.stdout.write(fs.readFileSync(file, "utf8")), 150);
`,
    { mode: 0o755 }
  );
  const prev = process.env.DEVIN_CLI_BIN;
  process.env.DEVIN_CLI_BIN = fakeDevin;
  try {
    const run = (prompt) => {
      const inv = buildDriverInvocation("devin", { prompt, model: "default", readOnly: true });
      return runCmd(inv.command, inv.args, { input: inv.stdin, timeoutMs: 15_000 });
    };
    const [a, b] = await Promise.all([run("prompt for worker A"), run("prompt for worker B")]);
    assert.equal(a.stdout, "prompt for worker A");
    assert.equal(b.stdout, "prompt for worker B");
  } finally {
    if (prev === undefined) delete process.env.DEVIN_CLI_BIN;
    else process.env.DEVIN_CLI_BIN = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("invokeAgent fails over when a driver CLI cannot be spawned (e.g. E2BIG argv)", async () => {
  const invoked = [];
  const res = await invokeAgent({
    config: {
      budgets: { stepTimeoutMin: 35, rateLimitCooldownMin: 20 },
      runtime: {
        executionMode: "docker",
        implementerDriver: "antigravity",
        implementerFailover: "cursor",
        models: { antigravity: {}, cursor: {} },
      },
    },
    state: null,
    logger: null,
    role: "implementer",
    prompt: "x",
    worktreePath: "/tmp",
    baseRepoPath: "/tmp",
    sandboxRunner: async ({ command }) => {
      invoked.push(command);
      return command === "agy"
        ? { code: -1, stdout: "", stderr: "spawn E2BIG", error: "spawn E2BIG", durationMs: 0 }
        : { code: 0, stdout: "done", stderr: "", durationMs: 5 };
    },
  });
  assert.deepEqual(invoked, ["agy", "agent"]);
  assert.equal(res.ok, true);
  assert.equal(res.driver, "cursor");
});
