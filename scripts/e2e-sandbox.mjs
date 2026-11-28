#!/usr/bin/env node
// Nightly end-to-end check of the real flow against a small sandbox repo: open a trivial issue, let the running
// factory build it (claim -> PR -> CI -> merge), then verify the issue closed. Exit 0 = pass, 1 = fail.
//
//   E2E_SANDBOX_REPO=owner/name   the sandbox repo, configured in config/repos.json under E2E_SANDBOX_KEY
//   E2E_SANDBOX_KEY=Sandbox       its key in config/repos.json
//   FACTORY_URL=http://localhost:3000
//   E2E_TIMEOUT_MIN=60
//
// Schedule it nightly on the factory host (Task Scheduler or cron); a failure exits 1 and is printed.
import { execFileSync } from "node:child_process";

const repo = process.env.E2E_SANDBOX_REPO;
const key = process.env.E2E_SANDBOX_KEY || "Sandbox";
const base = process.env.FACTORY_URL || "http://localhost:3000";
const deadline = Date.now() + (Number(process.env.E2E_TIMEOUT_MIN) || 60) * 60_000;
if (!repo) {
  console.error("e2e: set E2E_SANDBOX_REPO=owner/name (and configure it in config/repos.json)");
  process.exit(2);
}
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = new Date().toISOString().slice(0, 16);

const url = gh("issue", "create", "-R", repo, "--title", `[E2E] Record the nightly check ${stamp}`, "--label", "factory:queued", "--body", `Append the line \`nightly check ${stamp}\` to \`SANDBOX.md\` (create the file if it is missing). Nothing else.\n\nAcceptance criteria:\n- [ ] \`SANDBOX.md\` ends with \`nightly check ${stamp}\``);
const issue = Number(url.split("/").pop());
console.log(`e2e: opened #${issue} in ${repo}`);
await fetch(`${base}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: key, maxSubtasks: 1, ignoreWipLimit: true }) }).catch(() => null);

let stage = "waiting for a PR";
while (Date.now() < deadline) {
  const state = JSON.parse(gh("issue", "view", String(issue), "-R", repo, "--json", "state,labels"));
  if (state.state === "CLOSED") {
    console.log(`e2e: PASS — #${issue} was built, merged and closed`);
    process.exit(0);
  }
  if ((state.labels || []).some((l) => l.name === "factory:blocked")) {
    console.error(`e2e: FAIL — #${issue} was blocked (see its comments)`);
    process.exit(1);
  }
  const prs = JSON.parse(gh("pr", "list", "-R", repo, "--state", "all", "--search", `#${issue} in:body`, "--json", "number,state"));
  if (prs.length) stage = `PR #${prs[0].number} is ${prs[0].state.toLowerCase()}`;
  await sleep(60_000);
}
console.error(`e2e: FAIL — timed out (${stage}) for #${issue}`);
process.exit(1);
