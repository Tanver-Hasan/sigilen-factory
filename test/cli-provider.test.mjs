import assert from "node:assert/strict";
import test from "node:test";
import { createModels } from "@earendil-works/pi-ai";
import { factoryCliProvider, parseCliDecision, transcriptToPrompt } from "../src/flue/cli-provider.ts";

const statusTool = { name: "factory_status", description: "Show factory status", parameters: { type: "object", properties: {} } };

function harness(run) {
  const models = createModels();
  models.setProvider(factoryCliProvider({ run }));
  return { models, model: models.getModel("factory-cli", "auto"), claude: models.getModel("factory-cli", "claude") };
}

test("the CLI provider turns a JSON tool decision into Flue tool calls (no API key involved)", async () => {
  const prompts = [];
  const { models, model } = harness(async ({ prompt, driver }) => {
    prompts.push({ prompt, driver });
    return { text: 'Thinking...\n```json\n{"tool_calls":[{"name":"factory_status","arguments":{}}]}\n```', driver: "claude" };
  });
  const message = await models.complete(model, {
    systemPrompt: "You run the software factory.",
    messages: [{ role: "user", content: "How is the factory doing?", timestamp: Date.now() }],
    tools: [statusTool],
  });
  assert.equal(message.stopReason, "toolUse");
  assert.deepEqual(message.content.map((c) => c.type === "toolCall" && c.name), ["factory_status"]);
  assert.equal(prompts[0].driver, null, "auto = the factory's configured failover chain");
  assert.match(prompts[0].prompt, /You run the software factory\./);
  assert.match(prompts[0].prompt, /factory_status: Show factory status/);
  assert.match(prompts[0].prompt, /USER:\nHow is the factory doing\?/);
});

test("the CLI provider returns plain replies, pins a driver per model id, and reports CLI failures as errors", async () => {
  const seen = [];
  const { models, claude } = harness(async ({ driver }) => {
    seen.push(driver);
    return { text: '{"reply":"All good: 2 PRs in review."}' };
  });
  const reply = await models.complete(claude, { messages: [{ role: "user", content: "status?", timestamp: Date.now() }] });
  assert.equal(reply.stopReason, "stop");
  assert.equal(reply.content[0].text, "All good: 2 PRs in review.");
  assert.deepEqual(seen, ["claude"]);

  const failing = harness(async () => {
    throw new Error("all CLI drivers are rate limited");
  });
  const failed = await failing.models.complete(failing.model, { messages: [{ role: "user", content: "x", timestamp: Date.now() }] });
  assert.equal(failed.stopReason, "error");
  assert.match(failed.errorMessage, /rate limited/);
});

test("transcript rendering replays tool additions/removals and tool results; unknown tools are ignored", () => {
  const { prompt, toolNames } = transcriptToPrompt([
    { role: "system", content: "Base prompt", toolsAdded: [statusTool, { name: "run_pass", description: "Run a pass", parameters: {} }], timestamp: 1 },
    { role: "system", content: "", toolsRemoved: [{ name: "run_pass" }], timestamp: 2 },
    { role: "user", content: "go", timestamp: 3 },
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "factory_status", arguments: {} }], timestamp: 4 },
    { role: "toolResult", toolCallId: "t1", toolName: "factory_status", content: [{ type: "text", text: "3 issues queued" }], isError: false, timestamp: 5 },
  ]);
  assert.deepEqual([...toolNames], ["factory_status"]);
  assert.match(prompt, /TOOL RESULT factory_status \(id t1\):\n3 issues queued/);
  assert.deepEqual(parseCliDecision('{"tool_calls":[{"name":"rm_rf","arguments":{}}]}', toolNames).toolCalls, []);
  assert.equal(parseCliDecision("not json at all", toolNames).reply, "not json at all");
});
