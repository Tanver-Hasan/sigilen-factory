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
    // A poll that fails is "unknown", not "nothing running": keep waiting until the time limit.
    const s = await call("/api/drain").catch(() => null);
    if (s && !s.activeAgents) break;
    const running = s ? `${s.activeAgents} agent(s)` : "an unknown number of agents (the factory did not answer)";
    if (Date.now() > deadline) {
      console.log(`redeploy: ${running} still running after ${waitMin} min; their work is checkpointed and resumes after the restart`);
      break;
    }
    console.log(`redeploy: waiting for ${running}...`);
    await wait(30_000);
  }
}
// Claims go back on whatever happens: a failed build used to leave them off with nothing saying so, and the old
// container (still running in that case) then sat idle.
const claimsOn = () => call("/api/switches", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "claims", on: true }) }).then((r) => Boolean(r), () => false);
let buildError = null;
try {
  execFileSync("docker", [...compose, "up", "-d", "--build"], { stdio: "inherit" });
} catch (err) {
  buildError = err;
}
let ready = false;
for (let i = 0; i < 60 && !ready; i++) {
  ready = await fetch(`${base}/readyz`).then((r) => r.ok, () => false);
  if (!ready) await wait(5_000);
}
const restored = await claimsOn();
if (buildError) {
  console.error(`redeploy: the build or restart FAILED (${String(buildError.message || buildError).split("\n")[0]}); claims are ${restored ? "back on in the factory that is still running" : "NOT back on: the factory is not answering"}`);
  process.exit(1);
}
if (!ready || !restored) {
  console.error(`redeploy: the factory ${ready ? "is up but claims could not be turned back on" : "did not become ready in 5 minutes"}; check it before relying on it`);
  process.exit(1);
}
console.log("redeploy: done; claims are back on");
