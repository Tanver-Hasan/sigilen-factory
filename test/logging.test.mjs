import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLogger, readAgentOutputs, readLogs, saveAgentOutput, setLogDirectory } from "../src/logger.mjs";

test("logs persist to daily files (redacted) and can be read back by issue, level and event", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-logs-"));
  try {
    setLogDirectory(dir);
    const log = createLogger({ service: "test", issue: 42 });
    log.info("gate_a_check_done", { check: "typecheck" });
    log.warn("gate_b_rejected_rework", { token: "ghp_abcdefghijklmnopqrstuvwxyz123456", note: "uses ghp_abcdefghijklmnopqrstuvwxyz123456" });
    createLogger({ service: "test", issue: 7 }).error("unrelated", {});
    const day = new Date().toISOString().slice(0, 10);
    assert.ok(fs.existsSync(path.join(dir, `factory-${day}.jsonl`)), "daily file written");
    assert.deepEqual(readLogs({ issue: 42 }).map((r) => r.event), ["gate_a_check_done", "gate_b_rejected_rework"]);
    assert.deepEqual(readLogs({ issue: 42, level: "warn" }).map((r) => r.event), ["gate_b_rejected_rework"]);
    assert.equal(readLogs({ event: "unrelated" }).length, 1);
    const text = fs.readFileSync(path.join(dir, `factory-${day}.jsonl`), "utf8");
    assert.equal(text.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"), false, "tokens are redacted on disk");
    const file = saveAgentOutput({ issue: 42, role: "implementer", driver: "cursor", stdout: "x".repeat(10) + " ghp_abcdefghijklmnopqrstuvwxyz123456", stderr: "boom", code: 1, stopDetail: "the same tool call kept repeating" });
    assert.ok(file && fs.existsSync(file));
    const outputs = readAgentOutputs(42);
    assert.equal(outputs.length, 1);
    assert.match(outputs[0].tail, /stopped: the same tool call kept repeating[\s\S]*boom/);
    assert.equal(outputs[0].tail.includes("ghp_abcdefghijklmnopqrstuvwxyz123456"), false);
  } finally {
    setLogDirectory(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
