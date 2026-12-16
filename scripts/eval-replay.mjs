#!/usr/bin/env node
// Factory regression check: replay past issues in dry-run (real agents and gates, but no GitHub writes and no
// pushes) and compare the results with a saved baseline. Run it before a prompt or model change goes live.
//
//   node scripts/eval-replay.mjs                    replay evals/replay-set.json and compare with the baseline
//   node scripts/eval-replay.mjs --update-baseline  save this run as the new baseline
//
// evals/replay-set.json: { "repo": "Sigilen", "issues": [1229, 1255, 1137] }  (closed issues the factory shipped)
// It uses real CLI subscriptions, so keep the set small (3-5 issues).
process.env.FACTORY_DRY_RUN = "true";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getRepoConfig, loadConfig } from "../src/config.mjs";
import { dryRunActions, fetchSingleIssue } from "../src/github.mjs";
import { createLogger } from "../src/logger.mjs";
import { processSingleIssue } from "../src/orchestrator.mjs";
import { StateStore } from "../src/state.mjs";

const setFile = path.resolve("evals/replay-set.json");
const baselineFile = path.resolve("evals/replay-baseline.json");
if (!fs.existsSync(setFile)) {
  console.error(`replay: create ${setFile} like {"repo":"Sigilen","issues":[1229,1255]}`);
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(setFile, "utf8"));
const config = loadConfig();
const repoConfig = getRepoConfig(config, set.repo || "Sigilen");
// --include-candidates: also replay the issues whose runs blocked on their code (recorded by the factory).
if (process.argv.includes("--include-candidates")) {
  const { listReplayCandidates } = await import("../src/replay-candidates.mjs");
  const extra = listReplayCandidates(config.runtime.stateFile, { repo: `${repoConfig.owner}/${repoConfig.name}` }).map((c) => c.issue);
  set.issues = [...new Set([...(set.issues || []), ...extra])];
  console.log(`replay: including ${extra.length} blocked-run candidate(s)`);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-replay-"));
config.runtime.stateFile = path.join(tmp, "state.json");
config.runtime.worktreesDir = path.join(tmp, "worktrees");
const state = new StateStore(config.runtime.stateFile);
const logger = createLogger({ service: "factory-replay" });

const runs = [];
for (const number of set.issues || []) {
  const issue = await fetchSingleIssue(repoConfig.owner, repoConfig.name, number);
  const started = Date.now();
  const res = await processSingleIssue({ config, repoConfig, epic: null, issue: { ...issue, labels: (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name)) }, state, logger }).catch((err) => ({ status: "error", error: String(err?.message || err) }));
  const item = state.getItem(`${repoConfig.owner}/${repoConfig.name}`, number) || {};
  runs.push({ issue: number, status: res.status, minutes: Math.round((Date.now() - started) / 6000) / 10, fixRetries: item.fixRetries || 0, failures: (item.failures || []).length });
  console.log(`replay: #${number} -> ${res.status} (${runs.at(-1).minutes} min, ${runs.at(-1).fixRetries} fix retries)`);
}
state.close();
fs.rmSync(tmp, { recursive: true, force: true });

const ok = (r) => ["pr_open", "already_completed", "ready_for_review"].includes(r.status);
const summary = {
  at: new Date().toISOString(),
  issues: runs.length,
  successRate: runs.length ? Math.round((100 * runs.filter(ok).length) / runs.length) : 0,
  avgFixRetries: runs.length ? Math.round((10 * runs.reduce((n, r) => n + r.fixRetries, 0)) / runs.length) / 10 : 0,
  avgMinutes: runs.length ? Math.round((10 * runs.reduce((n, r) => n + r.minutes, 0)) / runs.length) / 10 : 0,
  githubWritesSkipped: dryRunActions.length,
  runs,
};
if (process.argv.includes("--json")) console.log(JSON.stringify(summary));
console.log(JSON.stringify(summary, null, 2));
if (process.argv.includes("--update-baseline")) {
  fs.writeFileSync(baselineFile, JSON.stringify(summary, null, 2));
  console.log(`replay: baseline saved to ${baselineFile}`);
  process.exit(0);
}
if (!fs.existsSync(baselineFile)) {
  console.log("replay: no baseline yet; run with --update-baseline to save this one");
  process.exit(0);
}
const base = JSON.parse(fs.readFileSync(baselineFile, "utf8"));
const worse = [];
if (summary.successRate < base.successRate) worse.push(`success ${base.successRate}% -> ${summary.successRate}%`);
if (summary.avgFixRetries > base.avgFixRetries + 1) worse.push(`fix retries ${base.avgFixRetries} -> ${summary.avgFixRetries}`);
if (worse.length) {
  console.error(`replay: REGRESSION (${worse.join("; ")})`);
  process.exit(1);
}
console.log("replay: no regression against the baseline");
