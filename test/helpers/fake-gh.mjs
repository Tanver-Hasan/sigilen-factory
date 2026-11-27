import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FAKE_GH_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const fixture = JSON.parse(fs.readFileSync(process.env.FAKE_GH_FIXTURE, "utf8"));
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(args) + "\\n");
const out = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));
if (args[0] === "pr" && args[1] === "list") out(fixture.prList || []);
else if (args[0] === "api" && args[1] === "graphql") {
  const query = (args.find((a) => a.startsWith("query=")) || "");
  const numArg = args.find((a) => a.startsWith("number="));
  const num = numArg ? numArg.split("=")[1] : "";
  if (query.includes("pullRequest(number")) out({ data: { repository: { pullRequest: (fixture.prs || {})[num] || null } } });
  else out({ data: {} });
} else if (args[0] === "api" && /check-runs/.test(args[1] || "")) {
  const sha = (args[1].match(/commits\\/([^/]+)\\/check-runs/) || [])[1];
  out({ check_runs: (fixture.checkRuns || {})[decodeURIComponent(sha || "")] || [] });
} else if (args[0] === "api" && /actions\\/runs\\?branch=/.test(args[1] || "")) out({ workflow_runs: fixture.deployRuns || [] });
else if (args[0] === "api" && /actions\\/runs/.test(args[1] || "")) out({ workflow_runs: [] });
else if (args[0] === "run" && args[1] === "view") out(fixture.runLog || "");
else if (args[0] === "issue" && args[1] === "create") out("https://github.com/o/r/issues/999\\n");
else if (args[0] === "pr" && args[1] === "create") out((fixture.createdPrUrl || "https://github.com/o/r/pull/77") + "\\n");
else if (args[0] === "issue" && args[1] === "view") out({ comments: fixture.issueComments || [] });
else if (args[0] === "issue" && args[1] === "list") out(fixture.issueList || []);
`;

/** Install a fixture-driven fake `gh` on PATH; returns helpers to read calls and restore PATH. */
export function installFakeGh(fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-fake-gh-"));
  const fixturePath = path.join(dir, "fixture.json");
  const logPath = path.join(dir, "calls.log");
  fs.writeFileSync(path.join(dir, "gh"), FAKE_GH_SOURCE, { mode: 0o755 });
  fs.writeFileSync(fixturePath, JSON.stringify(fixture));
  fs.writeFileSync(logPath, "");
  const prev = { PATH: process.env.PATH, FAKE_GH_FIXTURE: process.env.FAKE_GH_FIXTURE, FAKE_GH_LOG: process.env.FAKE_GH_LOG };
  process.env.PATH = `${dir}${path.delimiter}${prev.PATH}`;
  process.env.FAKE_GH_FIXTURE = fixturePath;
  process.env.FAKE_GH_LOG = logPath;
  return {
    dir,
    calls: () =>
      fs
        .readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    restore: () => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
