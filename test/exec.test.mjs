import assert from "node:assert/strict";
import test from "node:test";
import { runCmd } from "../src/exec.mjs";

test("runCmd survives a child that exits before reading a large stdin payload", async () => {
  const res = await runCmd(process.execPath, ["-e", "process.exit(3)"], {
    input: "x".repeat(8 * 1024 * 1024),
    timeoutMs: 15_000,
  });
  assert.equal(res.code, 3);
});

test("runCmd delivers a final stdout line that has no trailing newline", async () => {
  const lines = [];
  const res = await runCmd(
    process.execPath,
    ["-e", 'process.stdout.write("first\\n{\\"type\\":\\"result\\",\\"result\\":\\"done\\"}")'],
    { onStdoutLine: (line) => lines.push(line), timeoutMs: 15_000 }
  );
  assert.equal(res.code, 0);
  assert.deepEqual(lines, ["first", '{"type":"result","result":"done"}']);
});

test("runCmd keeps the head and the tail of oversized output", async () => {
  const script =
    'process.stdout.write("HEAD-MARKER\\n" + "y".repeat(5 * 1024 * 1024) + "\\nFINAL-VERDICT")';
  const res = await runCmd(process.execPath, ["-e", script], { timeoutMs: 15_000 });
  assert.equal(res.code, 0);
  assert.ok(res.stdout.startsWith("HEAD-MARKER"), "head of output is kept");
  assert.ok(res.stdout.endsWith("FINAL-VERDICT"), "tail (final answer) is kept");
  assert.match(res.stdout, /bytes truncated/);
  assert.ok(res.stdout.length < 3 * 1024 * 1024);
});

test("runCmd returns small output byte-for-byte", async () => {
  const res = await runCmd(process.execPath, ["-e", 'process.stdout.write("héllo ✓")'], {
    timeoutMs: 15_000,
  });
  assert.equal(res.stdout, "héllo ✓");
});

test("stopping a command ends its whole process tree, so the run finishes promptly", async () => {
  const { runCmd } = await import("../src/exec.mjs");
  const controller = new AbortController();
  const started = Date.now();
  // The shell starts a long-running helper that inherits stdout, like a CLI starting an MCP server.
  const pending = runCmd("sh", ["-c", "sleep 30 & sleep 30; echo never"], { signal: controller.signal, timeoutMs: 60_000 });
  setTimeout(() => controller.abort(), 300);
  const res = await pending;
  assert.equal(res.aborted, true);
  assert.ok(Date.now() - started < 4000, `finished in ${Date.now() - started}ms instead of waiting for the helper`);
});
