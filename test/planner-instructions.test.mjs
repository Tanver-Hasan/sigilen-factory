import assert from "node:assert/strict";
import test from "node:test";
import { confirmUnansweredInstructions, isOwnerInstruction } from "../src/planner.mjs";

test("unanswered Cloudflare instruction gets one visible confirmation", () => {
  const text = "do not worry about cloudfalre subscriptions or limit the necessary subscriptions or upper limit will be enabled";
  assert.equal(isOwnerInstruction(text), true);
  const first = confirmUnansweredInstructions([
    { ts: "2026-11-26T21:05:14.375Z", role: "user", text },
    { ts: "2026-11-26T21:13:52.759Z", role: "user", text },
  ]);
  assert.equal(first.changed, true);
  const confirmations = first.messages.filter((message) => message.model === "instruction");
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0].text, /Recorded\. I will follow this instruction/);
  assert.match(confirmations[0].text, /upper limit will be enabled/);

  const second = confirmUnansweredInstructions(first.messages);
  assert.equal(second.changed, false);
});

test("a research question is not treated as a standing instruction", () => {
  assert.equal(isOwnerInstruction("Now do the same research on SCALE EPIC"), false);
  const result = confirmUnansweredInstructions([
    { ts: "2026-11-26T18:48:00.241Z", role: "user", text: "Now do the same research on SCALE EPIC" },
  ]);
  assert.equal(result.changed, false);
});
