#!/usr/bin/env node
// Crash test for durable workflows on the real Docker Compose stack (works the same from PowerShell):
// starts a self-test run whose step takes 40 s, kills the factory container mid-step, starts it again and checks that
// the run finishes, with the interrupted step started at most twice and the final step exactly once.
//
//   npm run chaos            (FACTORY_URL defaults to http://127.0.0.1:3000)
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const base = process.env.FACTORY_URL || "http://127.0.0.1:3000";
const service = process.env.FACTORY_SERVICE || "flue-factory";
const compose = ["compose", ...(fs.existsSync(".env") ? ["--env-file", ".env"] : []), "-f", "docker/docker-compose.yml"];
const docker = (...args) => execFileSync("docker", [...compose, ...args], { stdio: "inherit" });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const json = async (path, init) => (await fetch(`${base}${path}`, init)).json();

const started = await json("/api/durable/selftest", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 40 }) });
if (!started.id) {
  console.error(`chaos: could not start the self-test (${started.error || "unknown error"}). Are durable workflows running?`);
  process.exit(2);
}
console.log(`chaos: self-test ${started.id} started; killing ${service} in 10 s`);
await wait(10_000);
docker("kill", service);
docker("up", "-d", service);
for (let i = 0; i < 60; i++) {
  if (await fetch(`${base}/api/health`).then(() => true, () => false)) break;
  await wait(5_000);
}
let status = null;
for (let i = 0; i < 60; i++) {
  status = await json(`/api/durable/selftest/${started.id}`).catch(() => null);
  if (status?.done) break;
  await wait(5_000);
}
const ok = status?.done === true && status.finishes === 1 && status.slowAttempts <= 2;
console.log(`chaos: ${ok ? "PASS" : "FAIL"} ${JSON.stringify(status)}`);
process.exit(ok ? 0 : 1);
