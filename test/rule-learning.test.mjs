import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LessonsAndEvalsStore } from "../src/lessons.mjs";
import { projectRules } from "../src/project-rules.mjs";
import { learnRules, openRulesPr } from "../src/rule-learning.mjs";
import { ruleStoreFor, semgrepRuleIdsFromOutput, suppressedRuleIds } from "../src/rule-store.mjs";

const REPO = { owner: "o", name: "demo", defaultBranch: "main" };
const DISTILLED = {
  rules: [
    {
      title: "Settings saves send only changed fields",
      rule: "A save sends only the fields the user changed.",
      why: "Whole-object saves revert edits made elsewhere.",
      bad: "save({ ...staleSettings, limit })",
      good: "save({ limit })",
      paths: ["packages/dashboard/**"],
      severity: "major",
      sources: ["#1077", "#1072"],
      semgrep: "rules:\n  - id: learned-no-stale-spread-save\n    languages: [typescript]\n    severity: WARNING\n    message: Send only changed fields\n    pattern: 'save({...$OLD, ...})'\n",
    },
    { title: "Fail closed on read errors", rule: "A read failure denies.", severity: "blocker", paths: [], sources: ["#1048"] },
  ],
};

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-learn-"));
  const config = { runtime: { stateFile: path.join(dir, "state.json"), reposDir: dir } };
  const lessons = new LessonsAndEvalsStore(path.join(dir, "lessons.json"));
  return { dir, config, lessons, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test("findings are distilled into proposed rules, with Semgrep drafts checked before they are proposed", async () => {
  const t = setup();
  try {
    t.lessons.addLesson("o/demo", { source: "pr_review", rule: "Deny-list saves revert allow-list changes", issueNumber: 1 });
    t.lessons.addLesson("o/demo", { source: "pr_review", rule: "Password limit saves undo protection changes", issueNumber: 2 });
    t.lessons.addLesson("o/demo", { source: "ci_failure", rule: "CI failed: kv-read-cache allow-list", issueNumber: 3 });
    let prompt = "";
    const agent = async (args) => ((prompt = args.prompt), { ok: true, driver: "claude", stdout: "```json\n" + JSON.stringify(DISTILLED) + "\n```" });
    const semgrepRunner = async ({ shellCmd }) => (assert.match(shellCmd, /semgrep scan/), { code: 0, stdout: '{"bad":1,"good":0,"repo":0}' });
    const res = await learnRules({ config: t.config, repoConfig: REPO, agent, semgrepRunner });
    assert.equal(res.proposed, 2);
    assert.match(prompt, /\[pr_review\].*Deny-list saves revert/, "the distiller sees the findings");
    const store = ruleStoreFor(t.config.runtime.stateFile);
    const withSemgrep = store.list("o/demo").find((p) => p.title === "Settings saves send only changed fields");
    assert.equal(withSemgrep.status, "pending");
    assert.equal(withSemgrep.semgrep.validated, true);
    const again = await learnRules({ config: t.config, repoConfig: REPO, agent, semgrepRunner });
    assert.equal(again.skipped, true, "nothing new since the last run");
  } finally {
    t.done();
  }
});

test("a Semgrep draft that misses the bad example or fires across the repo is not trusted", async () => {
  const t = setup();
  try {
    for (const [n, rule] of ["Lockout emails skip database providers", "Expired refresh tokens can still rotate", "Inactive forms block tenant sign-in"].entries()) {
      t.lessons.addLesson("o/demo", { source: "pr_review", rule, issueNumber: n + 1 });
    }
    const agent = async () => ({ ok: true, stdout: "```json\n" + JSON.stringify({ rules: [DISTILLED.rules[0]] }) + "\n```" });
    await learnRules({ config: t.config, repoConfig: REPO, agent, semgrepRunner: async () => ({ code: 0, stdout: '{"bad":1,"good":0,"repo":42}' }) });
    assert.equal(ruleStoreFor(t.config.runtime.stateFile).list("o/demo")[0].semgrep.validated, false);
  } finally {
    t.done();
  }
});

test("approved rules reach the agents, are measured, and are committed to the repo through a PR", async () => {
  const t = setup();
  try {
    const store = ruleStoreFor(t.config.runtime.stateFile);
    const [rule] = store.addProposals("o/demo", [{ ...DISTILLED.rules[0], semgrepCheck: { validated: true } }]);
    assert.ok(!projectRules({ repoConfig: REPO, stateFile: t.config.runtime.stateFile }).includes(rule.title), "pending rules are not used yet");
    store.decide(rule.id, { status: "approved", rule: "Send only the changed fields." });
    const rules = projectRules({ repoConfig: REPO, stateFile: t.config.runtime.stateFile });
    assert.match(rules, /Learned and approved[\s\S]*Settings saves send only changed fields.*Send only the changed fields\./);

    assert.deepEqual(semgrepRuleIdsFromOutput("src/a.ts:3 learned-no-stale-spread-save [WARNING] msg\nnoise"), ["learned-no-stale-spread-save"]);
    assert.deepEqual(suppressedRuleIds("+ x(); // nosemgrep: vf-no-eval, learned-a\n- y(); // nosemgrep: old"), ["vf-no-eval", "learned-a"]);
    store.recordHit("o/demo", rule.title, "gate_b");
    assert.equal(store.stats("o/demo")[0].gate_b, 1);

    const calls = [];
    const gh = async (args) => {
      calls.push(args);
      if (args.includes("--jq")) return { stdout: "basesha\n" };
      if (args[0] === "api" && /contents\//.test(args[1]) && !args.includes("PUT")) throw new Error("404");
      if (args[0] === "pr") return { stdout: "https://github.com/o/demo/pull/9\n" };
      return { stdout: "{}" };
    };
    const pr = await openRulesPr({ config: t.config, repoConfig: REPO, gh });
    assert.equal(pr.url, "https://github.com/o/demo/pull/9");
    const put = (file) => calls.find((c) => c.includes("PUT") && c.some((a) => a.endsWith(file)));
    const md = Buffer.from(put(".factory/review-rules.md").find((a) => a.startsWith("content=")).slice(8), "base64").toString();
    assert.match(md, /### Settings saves send only changed fields \(major\)\nSend only the changed fields\./);
    const yml = Buffer.from(put(".factory/semgrep/learned.yml").find((a) => a.startsWith("content=")).slice(8), "base64").toString();
    assert.match(yml, /^rules:\n  - id: learned-no-stale-spread-save/);
    assert.equal(ruleStoreFor(t.config.runtime.stateFile).get(rule.id).committedPr, "https://github.com/o/demo/pull/9");
    assert.equal((await openRulesPr({ config: t.config, repoConfig: REPO, gh })).opened, false, "nothing left to commit");
  } finally {
    t.done();
  }
});
