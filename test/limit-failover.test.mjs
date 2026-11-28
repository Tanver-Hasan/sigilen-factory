import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { invokeAgent } from "../src/drivers/index.mjs";
import { StateStore } from "../src/state.mjs";

const OK = '{"type":"result","subtype":"success","result":"{\\"status\\":\\"completed\\"}"}';

/** Stand-in CLIs on PATH: claude, agent (Cursor), agy (Antigravity), each with a scripted reply. */
function harness(scripts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-limit-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  for (const [name, { out = "", err = "", code = 0 }] of Object.entries(scripts)) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${out.replace(/'/g, "'\\''")}'\nprintf '%s\\n' '${err.replace(/'/g, "'\\''")}' >&2\nexit ${code}\n`,
      { mode: 0o755 }
    );
  }
  const prev = { PATH: process.env.PATH, CURSOR_CLI_BIN: process.env.CURSOR_CLI_BIN, ANTIGRAVITY_CLI_BIN: process.env.ANTIGRAVITY_CLI_BIN };
  process.env.PATH = `${bin}${path.delimiter}${prev.PATH}`;
  delete process.env.CURSOR_CLI_BIN;
  delete process.env.ANTIGRAVITY_CLI_BIN;
  const state = new StateStore(path.join(dir, "state.json"));
  const run = (chain) =>
    invokeAgent({
      config: {
        budgets: { stepTimeoutMin: 2, rateLimitCooldownMin: 20 },
        runtime: { executionMode: "local", implementerDriver: chain[0], implementerFailover: chain.slice(1).join(","), models: { claude: {}, cursor: {}, antigravity: {} } },
      },
      state,
      logger: null,
      role: "implementer",
      prompt: "do the task",
      worktreePath: dir,
      baseRepoPath: dir,
    });
  const done = () => {
    state.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { run, state, done };
}

test("a limit reported with exit code 0 (is_error result) fails over to the next healthy CLI", async () => {
  const h = harness({
    claude: { out: '{"type":"result","subtype":"success","is_error":true,"result":"You\'ve hit your limit · resets 5pm (UTC)"}', code: 0 },
    agent: { out: OK },
  });
  try {
    const res = await h.run(["claude", "cursor"]);
    assert.equal(res.ok, true);
    assert.equal(res.driver, "cursor", "the limited CLI must not count as a success");
    assert.equal(h.state.isDriverCoolingDown("claude"), true, "the limited CLI is cooled down");
  } finally {
    h.done();
  }
});

test("an unrelated failure on a fallback CLI does not stop the chain: the next healthy CLI still runs", async () => {
  const h = harness({
    claude: { err: "Claude AI usage limit reached|1900000000", code: 1 },
    agy: { err: "Internal error: unexpected EOF", code: 1 },
    agent: { out: OK },
  });
  try {
    const res = await h.run(["claude", "antigravity", "cursor"]);
    assert.equal(res.ok, true);
    assert.equal(res.driver, "cursor");
  } finally {
    h.done();
  }
});

test("limit messages from each CLI are recognised (new Claude wording, Gemini daily quota, credits)", async () => {
  for (const message of [
    "You've hit your limit · resets 3am (America/New_York)",
    "You have exhausted your daily quota for this model",
    "Opus limit reached, now using Sonnet",
    "You are out of credits",
  ]) {
    const h = harness({ claude: { err: message, code: 1 }, agent: { out: OK } });
    try {
      const res = await h.run(["claude", "cursor"]);
      assert.equal(res.driver, "cursor", message);
      assert.equal(h.state.isDriverCoolingDown("claude"), true, `cooldown for: ${message}`);
    } finally {
      h.done();
    }
  }
});

test("Claude's structured rate_limit_event sets the cooldown to the real reset time", async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
  const h = harness({
    claude: {
      out: `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":${resetsAt},"rateLimitType":"five_hour"}}\n{"type":"result","subtype":"error","is_error":true,"result":"","error":"API Error"}`,
      code: 1,
    },
    agent: { out: OK },
  });
  try {
    const res = await h.run(["claude", "cursor"]);
    assert.equal(res.driver, "cursor");
    const remainingMin = h.state.getDriverCooldownRemainingMs("claude") / 60_000;
    assert.ok(remainingMin > 110 && remainingMin <= 121, `cooldown follows resetsAt (got ${Math.round(remainingMin)} min)`);
  } finally {
    h.done();
  }
});

test("a successful answer that merely mentions rate limiting is not mistaken for a limit", async () => {
  const h = harness({
    claude: { out: '{"type":"result","subtype":"success","result":"Added rate limiting to the token endpoint. ```json\\n{\\"status\\":\\"completed\\"}\\n```"}', code: 0 },
    agent: { out: OK },
  });
  try {
    const res = await h.run(["claude", "cursor"]);
    assert.equal(res.driver, "claude");
    assert.equal(h.state.isDriverCoolingDown("claude"), false);
  } finally {
    h.done();
  }
});

test("a CLI marked rate-limited stays out of the parallel pool until a probe marks it healthy", async () => {
  const { selectDistributedDrivers } = await import("../src/drivers/index.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-pool-"));
  const state = new StateStore(path.join(dir, "state.json"));
  try {
    const config = { runtime: { implementerDriver: "claude", implementerFailover: "cursor", models: {} } };
    state.data.driverHealth = { claude: { status: "rate_limited" }, cursor: { status: "healthy" } };
    state.setDriverCooldown("claude", new Date(Date.now() + 3_600_000).toISOString(), "subscription_rate_limit");
    assert.deepEqual(selectDistributedDrivers({ config, state }).healthyPool, ["cursor"], "cooling down: out of the pool");
    state.setDriverCooldown("claude", new Date(Date.now() - 1000).toISOString(), "subscription_rate_limit");
    assert.deepEqual(
      selectDistributedDrivers({ config, state }).healthyPool,
      ["cursor"],
      "cooldown elapsed but status is still rate_limited: stay out (avoids claim→pause thrash)"
    );
    state.data.driverHealth.claude = { status: "healthy", checkedAt: new Date().toISOString() };
    assert.ok(selectDistributedDrivers({ config, state }).healthyPool.includes("claude"), "probe marked healthy: back in the pool");
    state.data.driverHealth.claude = { status: "rate_limited" };
    state.data.driverHealth.cursor = { status: "rate_limited" };
    assert.deepEqual(selectDistributedDrivers({ config, state }).healthyPool, []);
    assert.deepEqual(selectDistributedDrivers({ config, state, count: 2 }).assignments, [], "no assignments when every CLI is rate-limited");
  } finally {
    state.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the pipeline card shows the model that took over after a rate limit", async () => {
  const { startIssuePipeline, updateIssuePipeline, getLiveAgentsSnapshot } = await import("../src/drivers/stream-tracker.mjs");
  const h = harness({ claude: { err: "Claude AI usage limit reached|1900000000", code: 1 }, agent: { out: OK } });
  try {
    startIssuePipeline({ repo: "o/r", issueNumber: 77, title: "t", tier: "standard" });
    updateIssuePipeline("o/r", 77, { activeDriver: "claude", activeModel: "opus" });
    const logger = { fields: { repo: "o/r", issue: 77 }, info() {}, warn() {}, error() {}, debug() {}, child() { return logger; } };
    const res = await invokeAgent({
      config: { budgets: { stepTimeoutMin: 2, rateLimitCooldownMin: 20 }, runtime: { executionMode: "local", implementerDriver: "claude", implementerFailover: "cursor", models: { claude: {}, cursor: {} } } },
      state: h.state, logger, role: "implementer", prompt: "do it", worktreePath: os.tmpdir(), baseRepoPath: os.tmpdir(),
    });
    assert.equal(res.driver, "cursor");
    const card = getLiveAgentsSnapshot().pipelines.find((p) => p.repo === "o/r" && p.issueNumber === 77);
    assert.ok(card, "pipeline registered");
    assert.equal(card.activeDriver, "cursor", "the card follows the failover");
  } finally {
    h.done();
  }
});
