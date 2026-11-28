import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordDecisionEvent, recordReminder, waitingForOwner } from "../src/durable-steps.mjs";
import { StateStore } from "../src/state.mjs";

test("durable decision runs: one per issue waiting for the owner, and their steps write to the timeline", async () => {
  const items = [
    { repo: "o/r", issueNumber: 1, stage: "needs_owner_approval" },
    { repo: "o/r", issueNumber: 2, stage: "blocked" },
    { repo: "o/r", issueNumber: 3, stage: "blocked", deferred: true },
    { repo: "o/r", issueNumber: 4, stage: "pr_open" },
    { repo: "x/y", issueNumber: 5, stage: "blocked" },
  ];
  assert.deepEqual(waitingForOwner(items, "o/r").map((i) => i.issueNumber), [1, 2]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-durable-"));
  const prev = process.env.FACTORY_STATE_FILE;
  process.env.FACTORY_STATE_FILE = path.join(dir, "state.json");
  try {
    await recordReminder({ repo: "o/r", issue: 1, title: "t" }, "1d");
    await recordDecisionEvent({ repo: "o/r", issue: 1, title: "t" }, { action: "approve" });
    const s = new StateStore(path.join(dir, "state.json"));
    assert.deepEqual(s.listEvents("o/r", 1).map((e) => [e.type, e.data.after || e.data.action]), [["reminder", "1d"], ["decision", "approve"]]);
    s.close();
  } finally {
    if (prev === undefined) delete process.env.FACTORY_STATE_FILE;
    else process.env.FACTORY_STATE_FILE = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the decision workflow uses the SDK's directives, a hook per issue and durable sleeps", () => {
  const src = fs.readFileSync(new URL("../workflows/owner-decision.ts", import.meta.url), "utf8");
  assert.match(src, /"use workflow"/);
  assert.equal((src.match(/"use step"/g) || []).length, 2);
  assert.match(src, /createHook<DecisionPayload>\(\{ token: decisionToken/);
  assert.match(src, /sleep\(wait\)/);
});
