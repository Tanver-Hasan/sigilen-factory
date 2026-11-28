import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runInSandbox, survivableNames } from "../src/drivers/sandbox.mjs";

// A stand-in `docker` that keeps containers as files: `run -d` records one, `logs -f` prints its output and marks it
// exited, `inspect` reports its state, `rm -f` removes it, `ps` lists names by label.
const FAKE_DOCKER = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const dir = process.env.FAKE_DOCKER_DIR;
const args = process.argv.slice(2);
const file = (n) => path.join(dir, n + ".json");
const load = (n) => { try { return JSON.parse(fs.readFileSync(file(n), "utf8")); } catch { return null; } };
fs.appendFileSync(path.join(dir, "calls.log"), args.join(" ") + "\\n");
if (args[0] === "run") {
  const name = args[args.indexOf("--name") + 1];
  const labels = args.map((a, i) => (a === "--label" ? args[i + 1] : null)).filter(Boolean);
  const stdinEnv = (args.find((a) => a.startsWith("VF_STDIN=")) || "").slice(9);
  const prompt = stdinEnv && fs.existsSync(stdinEnv) ? fs.readFileSync(stdinEnv, "utf8") : "";
  fs.writeFileSync(file(name), JSON.stringify({ name, labels, running: true, exitCode: Number(process.env.FAKE_EXIT || 0), output: "started\\nprompt=" + prompt + "\\ndone\\n", finishedAt: "" }));
  console.log("container-id");
} else if (args[0] === "inspect") {
  const c = load(args[args.length - 1]);
  if (!c) process.exit(1);
  console.log(args[2].includes("Created") ? new Date().toISOString() : c.running + " " + c.exitCode + " " + (c.finishedAt || "0001-01-01T00:00:00Z"));
} else if (args[0] === "logs") {
  const c = load(args[args.length - 1]);
  if (!c) process.exit(1);
  process.stdout.write(c.output);
  fs.writeFileSync(file(c.name), JSON.stringify({ ...c, running: false, finishedAt: c.finishedAt || new Date().toISOString() }));
} else if (args[0] === "wait") {
  const c = load(args[args.length - 1]);
  if (c) fs.writeFileSync(file(c.name), JSON.stringify({ ...c, running: false, finishedAt: new Date().toISOString() }));
  console.log("0");
} else if (args[0] === "rm") {
  fs.rmSync(file(args[args.length - 1]), { force: true });
} else if (args[0] === "ps") {
  const label = (args[args.indexOf("--filter") + 1] || "").replace(/^label=/, "");
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (c.labels.includes(label)) console.log(c.name);
  }
}
`;

function setup(t) {
  // Survivable runs need the shared volume layout (/data); skip where the test may not create it.
  let dataRoot;
  try {
    fs.mkdirSync("/data", { recursive: true });
    dataRoot = fs.mkdtempSync("/data/vf-survive-");
  } catch {
    t.skip("cannot create /data here");
    return null;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-fake-docker-"));
  fs.writeFileSync(path.join(tmp, "docker"), FAKE_DOCKER, { mode: 0o755 });
  const prev = { PATH: process.env.PATH, dir: process.env.FAKE_DOCKER_DIR, flag: process.env.FACTORY_SURVIVABLE_AGENTS, exit: process.env.FAKE_EXIT };
  process.env.PATH = `${tmp}${path.delimiter}${process.env.PATH}`;
  process.env.FAKE_DOCKER_DIR = tmp;
  process.env.FACTORY_SURVIVABLE_AGENTS = "true";
  const worktree = path.join(dataRoot, "worktrees", "demo-issue-5");
  fs.mkdirSync(worktree, { recursive: true });
  const runtime = { executionMode: "docker", workerImage: "img", workerCpus: "2", workerMemory: "2g", reposVolume: "v", pnpmVolume: "p", authVolume: "a", cacheVolume: "c" };
  const run = (extra = {}) => runInSandbox({ runtime, worktreePath: worktree, baseRepoPath: path.join(dataRoot, "repos", "demo"), command: "claude", args: ["-p"], stdin: "implement it", survivable: { key: "implementer" }, timeoutMs: 120_000, ...extra });
  const calls = () => fs.readFileSync(path.join(tmp, "calls.log"), "utf8").split("\n").filter(Boolean);
  const container = (name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(tmp, `${name}.json`), "utf8"));
    } catch {
      return null;
    }
  };
  return {
    tmp, worktree, run, calls, container,
    names: survivableNames(worktree, "implementer"),
    cleanup: () => {
      process.env.PATH = prev.PATH;
      for (const [k, v] of [["FAKE_DOCKER_DIR", prev.dir], ["FACTORY_SURVIVABLE_AGENTS", prev.flag], ["FAKE_EXIT", prev.exit]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(dataRoot, { recursive: true, force: true });
    },
  };
}

test("a survivable agent run is detached, reads its prompt from a file, and is removed when it finishes", async (t) => {
  const s = setup(t);
  if (!s) return;
  try {
    const lines = [];
    const res = await s.run({ onStdoutLine: (l) => lines.push(l) });
    assert.equal(res.code, 0);
    assert.equal(res.reattached, false);
    assert.match(res.stdout, /prompt=implement it/, "the prompt reached the agent through the file");
    assert.deepEqual(lines, ["started", "prompt=implement it", "done"]);
    const runCall = s.calls().find((c) => c.startsWith("run "));
    assert.match(runCall, /^run -d --label vf\.survivable=1 --label vf\.worktree=[0-9a-f]{12} /);
    assert.doesNotMatch(runCall, / --rm /, "not removed by Docker when the client goes away");
    assert.match(runCall, new RegExp(`--name ${s.names.name} `));
    assert.equal(s.container(s.names.name), null, "removed once its result is collected");
    assert.equal(fs.existsSync(s.names.stdinPath), false, "the prompt file is removed too");
  } finally {
    s.cleanup();
  }
});

test("after a restart the same worktree and role re-attaches to the running agent instead of starting another", async (t) => {
  const s = setup(t);
  if (!s) return;
  try {
    // The previous factory process started this agent and then went away.
    fs.writeFileSync(path.join(s.tmp, `${s.names.name}.json`), JSON.stringify({ name: s.names.name, labels: ["vf.survivable=1", `vf.worktree=${s.names.worktreeHash}`], running: true, exitCode: 0, output: "working since before the restart\nfinal answer\n", finishedAt: "" }));
    const res = await s.run({ stdin: "a slightly different prompt after the restart" });
    assert.equal(res.reattached, true);
    assert.match(res.stdout, /working since before the restart\nfinal answer/, "the whole run's output, from its start");
    assert.equal(s.calls().some((c) => c.startsWith("run ")), false, "no second agent was started in the worktree");
    assert.equal(s.container(s.names.name), null);

    // An agent that finished while the factory was down is collected the same way, with its own exit code.
    fs.writeFileSync(path.join(s.tmp, `${s.names.name}.json`), JSON.stringify({ name: s.names.name, labels: [`vf.worktree=${s.names.worktreeHash}`], running: false, exitCode: 3, output: "failed while nobody watched\n", finishedAt: new Date().toISOString() }));
    const finished = await s.run();
    assert.equal(finished.reattached, true);
    assert.equal(finished.code, 3);

    // A finished run nobody collected for a long time belongs to an older attempt: a fresh run starts.
    fs.writeFileSync(path.join(s.tmp, `${s.names.name}.json`), JSON.stringify({ name: s.names.name, labels: [`vf.worktree=${s.names.worktreeHash}`], running: false, exitCode: 0, output: "stale\n", finishedAt: new Date(Date.now() - 3 * 3_600_000).toISOString() }));
    const fresh = await s.run();
    assert.equal(fresh.reattached, false);
    assert.doesNotMatch(fresh.stdout, /stale/);
  } finally {
    s.cleanup();
  }
});

test("one writer per worktree: another role's agent left running there is waited for before a new run starts", async (t) => {
  const s = setup(t);
  if (!s) return;
  try {
    const fixer = survivableNames(s.worktree, "fixer");
    fs.writeFileSync(path.join(s.tmp, `${fixer.name}.json`), JSON.stringify({ name: fixer.name, labels: [`vf.worktree=${fixer.worktreeHash}`], running: true, exitCode: 0, output: "fixing\n", finishedAt: "" }));
    const res = await s.run();
    assert.equal(res.code, 0);
    const calls = s.calls();
    const waited = calls.findIndex((c) => c === `wait ${fixer.name}`);
    const started = calls.findIndex((c) => c.startsWith("run "));
    assert.ok(waited >= 0 && waited < started, "the fixer was waited for before the implementer started");
    assert.equal(s.container(fixer.name), null);

    // Read-only runs and plain commands are never survivable: they stay ordinary --rm containers.
    const before = s.calls().length;
    await s.run({ readOnly: true, survivable: { key: "verifier" } });
    assert.match(s.calls().slice(before).find((c) => c.startsWith("run ")), /^run --rm -i /);
  } finally {
    s.cleanup();
  }
});
