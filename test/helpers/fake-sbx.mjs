#!/usr/bin/env node
// Minimal stand-in for the `sbx` CLI: records calls and runs `exec` commands in the workspace.
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const dbFile = process.env.FAKE_SBX_DB;
const state = fs.existsSync(dbFile) ? JSON.parse(fs.readFileSync(dbFile, "utf8")) : { sandboxes: {}, calls: [] };
let args = process.argv.slice(2);
state.calls.push(args);
const save = () => fs.writeFileSync(dbFile, JSON.stringify(state));
if (args[0] === "--no-input") args = args.slice(1);
const sub = args.shift();
if (sub === "inspect") {
  save();
  process.exit(state.sandboxes[args[0]] ? 0 : 1);
}
if (sub === "create") {
  const name = args[args.indexOf("--name") + 1];
  const spec = args[args.indexOf("shell") + 1];
  const colon = spec.indexOf(":/", 2);
  state.sandboxes[name] = colon > 0 ? spec.slice(colon + 1) : spec;
  save();
  process.exit(0);
}
if (sub === "exec") {
  while (args[0]?.startsWith("-")) args.splice(0, args[0] === "-e" ? 2 : 1);
  const [name, cmd, ...rest] = args;
  save();
  const res = spawnSync(cmd, rest, { cwd: state.sandboxes[name], stdio: "inherit" });
  process.exit(res.status ?? 1);
}
save();
process.exit(0);
