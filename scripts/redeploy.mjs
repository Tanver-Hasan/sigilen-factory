#!/usr/bin/env node
// Safe redeploy (works the same from PowerShell): stop new claims, wait until no agent is running (or the time limit),
// rebuild and restart the factory, wait until it answers, then turn claims back on.
//   npm run redeploy            (FACTORY_URL defaults to http://127.0.0.1:3000; REDEPLOY_WAIT_MIN defaults to 60)
//   npm run redeploy -- --now   (do not wait for running agents; they resume from their saved point)
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const base = process.env.FACTORY_URL || "http://127.0.0.1:3000";
// `npm run redeploy -- --now` (or REDEPLOY_WAIT_MIN=0) does not wait: running agents are stopped, their work is kept
// (worktree + checkpoint, issue marked interrupted) and they resume from that point after the restart.
const now = process.argv.includes("--now");
const waitMin = now ? 0 : process.env.REDEPLOY_WAIT_MIN !== undefined && process.env.REDEPLOY_WAIT_MIN !== "" ? Number(process.env.REDEPLOY_WAIT_MIN) : 60;
const compose = ["compose", ...(fs.existsSync(".env") ? ["--env-file", ".env"] : []), "-f", "docker/docker-compose.yml"];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const call = async (path, init) => (await fetch(`${base}${path}`, init)).json();

const drained = await call("/api/drain", { method: "POST" }).catch(() => null);
if (!drained) {
  console.log("redeploy: the factory is not answering; rebuilding without draining");
} else {
  console.log(`redeploy: claims stopped; ${drained.activeAgents} agent(s) running`);
  const deadline = Date.now() + waitMin * 60_000;
  for (;;) {
    const s = await call("/api/drain").catch(() => ({ activeAgents: 0 }));
    if (!s.activeAgents) break;
    if (Date.now() > deadline) {
      console.log(`redeploy: ${s.activeAgents} agent(s) still running after ${waitMin} min; their work is checkpointed and resumes after the restart`);
      break;
    }
    console.log(`redeploy: waiting for ${s.activeAgents} agent(s)...`);
    await wait(30_000);
  }
}
execFileSync("docker", [...compose, "up", "-d", "--build"], { stdio: "inherit" });
for (let i = 0; i < 60; i++) {
  if (await fetch(`${base}/readyz`).then((r) => r.ok, () => false)) break;
  await wait(5_000);
}
await call("/api/switches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "claims", on: true }) }).catch(() => null);
console.log("redeploy: done; claims are back on");
