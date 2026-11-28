import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { invokeAgent } from "../src/drivers/index.mjs";
import { StateStore } from "../src/state.mjs";

test("a stopped run is reported clearly and the next CLI continues from the partial work", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-progress-"));
  const state = new StateStore(path.join(tmpDir, "state.json"));
  const config = loadConfig();
  config.runtime.implementerDriver = "claude";
  config.runtime.implementerFailover = "cursor";
  const seen = [];
  try {
    const res = await invokeAgent({
      config,
      state,
      role: "implementer",
      tier: "standard",
      prompt: "implement issue",
      worktreePath: tmpDir,
      baseRepoPath: tmpDir,
      sandboxRunner: async ({ command, args = [], stdin = "" }) => {
        seen.push({ command, text: `${args.join(" ")}\n${stdin}` });
        if (command === "claude") return { code: 124, timedOut: true, stdout: "", stderr: "", durationMs: 50 };
        return { code: 0, stdout: '```json\n{"status":"completed"}\n```', stderr: "", durationMs: 120 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(seen.length, 2);
    assert.doesNotMatch(seen[0].text, /previous agent/);
    assert.match(seen[1].text, /previous agent \(claude\) was stopped because the 240-minute safety limit was reached/);
    assert.match(seen[1].text, /Continue from them instead of starting over/);
  } finally {
    state.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("there is no 20-minute work timer any more: the default safety ceiling is hours, configurable", async () => {
  const src = fs.readFileSync(new URL("../src/drivers/index.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /Math\.min\(config\.budgets\.stepTimeoutMin, 20\)/);
  assert.match(src, /FACTORY_AGENT_MAX_MIN \?\? "240"/);
  assert.match(src, /FACTORY_AGENT_NO_PROGRESS_MIN/);
});
