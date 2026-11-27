import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { semgrepCheck } from "../src/gates.mjs";
import { projectRules } from "../src/project-rules.mjs";
import { learnRules } from "../src/rule-learning.mjs";
import { applyRuleOverrides, retiredSemgrepIds, ruleStoreFor } from "../src/rule-store.mjs";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";

test("approved edits and retirements apply to the starting rules; retired Semgrep rules are excluded", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-health-"));
  try {
    const stateFile = path.join(dir, "state.json");
    const store = ruleStoreFor(stateFile);
    const [edit, retire] = store.addProposals("Tanver-Hasan/VerifyX", [
      { title: "Edit: a save sends only the fields", rule: "Saves send only changed fields; never rebuild from a stale read.", kind: "edit", target: "A save sends only the fields the user changed" },
      { title: "Retire: vf-jwt-decoded-without-verification", rule: "x", kind: "retire", target: "vf-jwt-decoded-without-verification" },
    ]);
    store.decide(edit.id, { status: "approved" });
    store.decide(retire.id, { status: "approved" });
    const rules = projectRules({ repoConfig: { owner: "Tanver-Hasan", name: "VerifyX" }, stateFile });
    assert.match(rules, /- Saves send only changed fields; never rebuild from a stale read\./, "the starting rule is replaced");
    assert.deepEqual(retiredSemgrepIds(stateFile, "Tanver-Hasan/VerifyX"), ["vf-jwt-decoded-without-verification"]);
    assert.match(semgrepCheck({ defaultBranch: "main" }, { excludeRules: ["vf-jwt-decoded-without-verification"] }).cmd, /--exclude-rule 'vf-jwt-decoded-without-verification'/);
    assert.equal(applyRuleOverrides("- keep\n- drop me", [{ match: "drop me", action: "retire" }]), "- keep");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("rules that mostly raise false alarms are retired automatically; each rule's effect is measured", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-health2-"));
  try {
    const config = { runtime: { stateFile: path.join(dir, "state.json"), reposDir: dir } };
    const store = ruleStoreFor(config.runtime.stateFile);
    const [rule] = store.addProposals("o/r", [{ title: "Fail closed on read errors", rule: "Deny on read failure.", sources: ["#1048", "#1072"] }]);
    store.decide(rule.id, { status: "approved" });
    for (let i = 0; i < 6; i++) store.recordHit("o/r", "vf-noisy-rule", "suppressed");
    store.recordHit("o/r", "vf-noisy-rule", "semgrep");
    const retired = store.autoRetire("o/r");
    assert.deepEqual(retired.map((r) => r.rule), ["vf-noisy-rule"]);
    assert.deepEqual(store.autoRetire("o/r"), [], "only once");

    const lessons = new LessonsAndEvalsStore(path.join(dir, "lessons.json"));
    for (const [n, text] of [[1, "Lockout reset read failed open"], [2, "Expired token rotated"], [3, "Inactive form blocked sign-in"]].entries()) lessons.addLesson("o/r", { source: "pr_review", rule: text[1], issueNumber: n + 10 });
    const agent = async () => ({ ok: true, stdout: "```json\n" + JSON.stringify({ rules: [], matches: [{ finding: 1, rule: "Fail closed on read errors" }], updates: [{ kind: "merge", target: "Fail closed on read errors", merge_with: "Deny on errors", new_rule: "Deny when any security read fails.", why: "duplicates" }] }) + "\n```" });
    const res = await learnRules({ config, repoConfig: { owner: "o", name: "r" }, agent, semgrepRunner: async () => ({ code: 0, stdout: "{}" }) });
    assert.equal(res.proposed, 1, "the merge proposal waits for approval");
    const fresh = ruleStoreFor(config.runtime.stateFile);
    const effect = fresh.effect(fresh.get(rule.id));
    assert.deepEqual([effect.before, effect.after], [2, 1], "2 findings before the rule, 1 of the same kind since");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
