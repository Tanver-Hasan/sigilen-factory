#!/usr/bin/env node
// Gate B review benchmark: real changes with known bugs (evals/review-set.json), reviewed by each verifier CLI, scored
// on precision, recall, F1 and false positives per change (after Uber's uReview benchmark).
//   npm run eval:review-benchmark -- --drivers cursor,claude [--dry-run]
// evals/review-set.json: { "repo": "Sigilen", "cases": [{ "name": "...", "base": "<sha>", "head": "<sha>",
//   "criteria": "## Acceptance criteria\n- ...", "bugs": [{ "file": "packages/x/src/a.ts", "line": 42 }] }] }
// A clean case has "bugs": []; every serious finding on it is a false positive.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoConfig, loadConfig } from "../src/config.mjs";
import { runGateB } from "../src/gates.mjs";
import { createLogger } from "../src/logger.mjs";
import { scoreReview, summarizeReviewScores } from "../src/review-benchmark.mjs";
import { StateStore } from "../src/state.mjs";
import { getDiffSummary } from "../src/worktree.mjs";

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : null;
};
const setFile = path.resolve("evals/review-set.json");
if (!fs.existsSync(setFile)) {
  console.error(`review-benchmark: create ${setFile} (see the header of this script for the format)`);
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(setFile, "utf8"));
const drivers = String(arg("--drivers") || "cursor,claude").split(",").map((d) => d.trim()).filter(Boolean);
if (process.argv.includes("--dry-run")) {
  console.log(`review-benchmark: ${set.cases?.length || 0} case(s) x ${drivers.join(", ")}`);
  process.exit(0);
}
const config = loadConfig();
const repoConfig = getRepoConfig(config, set.repo || "Sigilen");
const repoDir = path.join(config.runtime.reposDir, repoConfig.name);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-review-bench-"));
config.runtime.stateFile = path.join(tmp, "state.json");
const state = new StateStore(config.runtime.stateFile);
const logger = createLogger({ service: "review-benchmark" });
// Benchmark the model review only: the deterministic pre-checks would answer before the model.
Object.assign(process.env, { FACTORY_WIRING_CHECK: "false", FACTORY_UI_COVERAGE_CHECK: "false", FACTORY_TESTS_FIRST_CHECK: "false" });
const git = (...a) => execFileSync("git", ["-C", repoDir, ...a], { stdio: "pipe" }).toString().trim();
const report = { at: new Date().toISOString(), results: [] };
for (const driver of drivers) {
  const scores = [];
  for (const c of set.cases || []) {
    const wt = path.join(tmp, `${driver}-${c.name.replace(/[^a-z0-9-]/gi, "-")}`);
    try {
      git("worktree", "add", "--detach", wt, c.head);
      execFileSync("git", ["-C", wt, "update-ref", "refs/remotes/origin/factory-bench-base", c.base]);
      const diffSummary = await getDiffSummary(wt, "factory-bench-base");
      const res = await runGateB({
        config: { ...config, runtime: { ...config.runtime, verifierDriver: driver, verifierFailover: driver } },
        repoConfig,
        state,
        logger,
        issue: { number: 0, title: c.name, body: c.criteria || "Review this change for real bugs.", labels: [] },
        gateA: { passed: true, results: [] },
        diffSummary,
        worktreePath: wt,
        baseRepoPath: repoDir,
        implementerDriver: "none",
      });
      const s = scoreReview({ defects: res.verdict?.defects || [], bugs: c.bugs || [] });
      scores.push(s);
      console.log(`review-benchmark: ${driver} ${c.name}: tp ${s.tp} fp ${s.fp} fn ${s.fn}`);
    } catch (err) {
      console.error(`review-benchmark: ${driver} ${c.name} failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      try {
        git("worktree", "remove", "--force", wt);
      } catch {}
    }
  }
  report.results.push({ driver, ...summarizeReviewScores(scores) });
}
state.close();
fs.rmSync(tmp, { recursive: true, force: true });
fs.writeFileSync(path.resolve("evals/review-benchmark-results.json"), JSON.stringify(report, null, 2));
console.table(report.results);
