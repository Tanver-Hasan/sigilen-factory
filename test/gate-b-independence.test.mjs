import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runGateB } from "../src/gates.mjs";

const PASS_JSON = [
  "Reviewed the diff.",
  "```json",
  '{"verdict":"PASS","summary":"ok","criteria":[{"criterion":"Works","status":"PASS","evidence":"tests"}],"defects":[]}',
  "```",
].join("\n");

const driverOf = (command) =>
  ({ claude: "claude", agent: "cursor", agy: "antigravity", bash: "devin" })[command] || command;

function makeHarness({ verifierDriver, verifierFailover, replies }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-gateb-"));
  const invoked = [];
  return {
    invoked,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    args: {
      config: {
        budgets: { stepTimeoutMin: 35, rateLimitCooldownMin: 20 },
        runtime: {
          executionMode: "local",
          stateFile: path.join(dir, "state.json"),
          verifierDriver,
          verifierFailover,
          models: { claude: {}, cursor: {}, antigravity: {}, devin: {} },
        },
      },
      state: null,
      logger: null,
      issue: { number: 7, title: "Change", labels: [], body: "Do it" },
      gateA: { passed: true, results: [] },
      worktreePath: dir,
      baseRepoPath: dir,
      sandboxRunner: async ({ command }) => {
        const driver = driverOf(command);
        invoked.push(driver);
        return { code: 0, stdout: replies[driver] ?? PASS_JSON, stderr: "", durationMs: 1 };
      },
    },
  };
}

test("Gate B malformed-output failover never hands verification to the implementer's driver first", async () => {
  const h = makeHarness({
    verifierDriver: "cursor",
    verifierFailover: "antigravity,claude",
    replies: { antigravity: "I could not finish the review." },
  });
  try {
    const res = await runGateB({
      ...h.args,
      implementerDriver: "cursor",
      diffSummary: { changedFiles: ["docs/a.md"], diff: "+++ b/docs/a.md\n+hello\n", linesChanged: 1 },
    });
    assert.deepEqual(h.invoked, ["antigravity", "claude"]);
    assert.equal(res.passed, true);
    assert.equal(res.driver, "claude");
  } finally {
    h.cleanup();
  }
});

test("Gate B-Sec ensemble prefers providers independent from the implementer", async () => {
  const prevDrivers = process.env.FACTORY_SECURITY_DRIVERS;
  delete process.env.FACTORY_SECURITY_DRIVERS;
  const h = makeHarness({ verifierDriver: "claude", verifierFailover: "cursor,antigravity", replies: {} });
  try {
    const res = await runGateB({
      ...h.args,
      implementerDriver: "claude",
      diffSummary: {
        changedFiles: ["packages/server/src/token.ts"],
        diff: "+++ b/packages/server/src/token.ts\n+export const x = 1;\n",
        linesChanged: 1,
      },
    });
    assert.deepEqual([...h.invoked].sort(), ["antigravity", "cursor"]);
    assert.equal(res.passed, true);
  } finally {
    if (prevDrivers === undefined) delete process.env.FACTORY_SECURITY_DRIVERS;
    else process.env.FACTORY_SECURITY_DRIVERS = prevDrivers;
    h.cleanup();
  }
});
