import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { computeDiffHash, resolveResumeStage } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";

test("StateStore persists checkpoints atomically and tracks cooldown expiration", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-state-"));
  const file = path.join(tmpDir, "state.json");

  const store1 = new StateStore(file);
  store1.upsertItem("Tanver-Hasan/VerifyX", 1137, { stage: "gate_a_passed", prNumber: 1200 });
  store1.setDriverCooldown("claude", new Date(Date.now() + 60_000).toISOString(), "rate_limit");

  const store2 = new StateStore(file);
  const item = store2.getItem("Tanver-Hasan/VerifyX", 1137);
  assert.equal(item.stage, "gate_a_passed");
  assert.equal(item.prNumber, 1200);
  assert.equal(store2.isDriverCoolingDown("claude"), true);
  assert.equal(store2.isDriverCoolingDown("claude", Date.now() + 120_000), false);

  assert.deepEqual(store2.clearDriverCooldowns(["missing"]), []);
  assert.deepEqual(store2.clearDriverCooldowns(["claude"]), ["claude"]);
  assert.equal(store2.isDriverCoolingDown("claude"), false);
  const store3 = new StateStore(file);
  assert.equal(store3.isDriverCoolingDown("claude"), false);

  store2.resetItem("Tanver-Hasan/VerifyX", 1137);
  assert.equal(store2.getItem("Tanver-Hasan/VerifyX", 1137), null);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("resolveResumeStage jumps straight to gate_b on matching diff hash and respects new approvals", () => {
  const hash = computeDiffHash("diff --git a/foo.ts b/foo.ts\n+const x = 1;");
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "gate_a_passed", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: hash,
      changedFilesCount: 1,
    }),
    "gate_b"
  );
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "gate_a_passed", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: computeDiffHash("changed diff"),
      changedFilesCount: 1,
    }),
    "gate_a"
  );
  assert.equal(
    resolveResumeStage({
      resumed: true,
      existingItem: { stage: "approved", gateADiffHash: hash, implCompleted: true },
      currentDiffHash: hash,
      changedFilesCount: 1,
    }),
    "implementing"
  );
});
