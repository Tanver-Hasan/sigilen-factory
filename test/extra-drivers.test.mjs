import assert from "node:assert/strict";
import test from "node:test";
import { buildDriverInvocation, knownDrivers } from "../src/drivers/index.mjs";

test("Codex and Gemini drivers: headless invocations, read-only vs write, and only used once listed", () => {
  const codexWrite = buildDriverInvocation("codex", { prompt: "do it", model: "default", readOnly: false });
  assert.deepEqual([codexWrite.command, codexWrite.args, codexWrite.stdin], ["codex", ["exec", "--skip-git-repo-check", "--color", "never", "--dangerously-bypass-approvals-and-sandbox", "-"], "do it"]);
  const codexRead = buildDriverInvocation("openai", { prompt: "review", model: "gpt-5-codex", readOnly: true });
  assert.deepEqual(codexRead.args, ["exec", "--skip-git-repo-check", "--color", "never", "--sandbox", "read-only", "--model", "gpt-5-codex", "-"]);
  const gemini = buildDriverInvocation("gemini", { prompt: "do it", model: "gemini-2.5-pro", readOnly: false });
  assert.deepEqual([gemini.command, gemini.args.includes("--yolo"), gemini.args.slice(-2), gemini.stdin], ["gemini", true, ["-p", "Follow the instructions given on standard input."], "do it"]);
  assert.equal(buildDriverInvocation("gemini-cli", { prompt: "r", readOnly: true }).args.includes("--yolo"), false, "read-only runs do not auto-approve tools");
  assert.deepEqual(knownDrivers({}), ["claude", "antigravity", "cursor", "devin"], "not tried until set up");
  assert.deepEqual(knownDrivers({ FACTORY_EXTRA_DRIVERS: "codex, gemini, bogus" }), ["claude", "antigravity", "cursor", "devin", "codex", "gemini"]);
});
