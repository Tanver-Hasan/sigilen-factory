import assert from "node:assert/strict";
import test from "node:test";
import { createWorkerStreamTracker } from "../src/drivers/stream-tracker.mjs";

const logs = () => {
  const lines = [];
  const logger = { info: (event, f) => lines.push([event, f?.text]), warn() {}, error() {}, debug() {}, child() { return logger; } };
  return { logger, lines };
};
const assistant = (text) => JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } });
const tool = () => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "a.ts" } }] } });

test("token-streamed text (Cursor) is reassembled into readable text, logged once per paragraph", () => {
  const { logger, lines } = logs();
  const tr = createWorkerStreamTracker({ workerId: "w1", driver: "cursor", model: "m", role: "implementer", logger });
  for (const t of ["Region", " hints", " are", " not", " in", " the", " code", " yet", ".", " I", "'ll", " trace", " how", " tenant", " D", "1", "s", " are", " created", " and", " how", " the", " cons", "oles", " collect", " jurisdiction", ","]) tr.handleLine(assistant(t));
  tr.handleLine(tool());
  for (const t of ["Done", "."]) tr.handleLine(assistant(t));
  tr.finish(0);
  assert.equal(tr.extractFinalText(""), "Region hints are not in the code yet. I'll trace how tenant D1s are created and how the consoles collect jurisdiction,\n\nDone.");
  assert.deepEqual(lines.filter(([e]) => e === "worker_text").map(([, t]) => t), ["Region hints are not in the code yet. I'll trace how tenant D1s are created and how the consoles collect jurisdiction,", "Done."]);
});

test("whole-block text (Claude) keeps its paragraphs", () => {
  const { logger } = logs();
  const tr = createWorkerStreamTracker({ workerId: "w2", driver: "claude", model: "m", role: "implementer", logger });
  tr.handleLine(assistant("First paragraph."));
  tr.handleLine(assistant("Second paragraph."));
  tr.finish(0);
  assert.equal(tr.extractFinalText(""), "First paragraph.\n\nSecond paragraph.");
});

test("block comments quote the agent's last output from a sentence boundary, as a Markdown quote", async () => {
  const { quoteAgentTail } = await import("../src/orchestrator.mjs");
  const text = `${"x".repeat(900)} first sentence ends here. Region hints are not in the code yet.\nI'll trace the console.`;
  const q = quoteAgentTail(text, 120);
  assert.match(q, /^\n\nLast output:\n> Region hints are not in the code yet\.\n> I'll trace the console\.$/);
  assert.equal(quoteAgentTail(""), "");
});
