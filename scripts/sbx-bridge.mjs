#!/usr/bin/env node
// Host-side bridge for Docker Sandboxes. sbx needs the host hypervisor, so a factory running
// inside Docker Desktop calls this small authenticated HTTP service on the host, which runs a
// narrow, validated set of `sbx` commands (never a host shell). Start it on the host with:
//   FACTORY_SBX_BRIDGE_TOKEN=<long random> FACTORY_SBX_HOST_ROOTS="C:\factory-data" node scripts/sbx-bridge.mjs
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const NAME = /^vf-[A-Za-z0-9-]{1,60}$/;
const SECRET_ENV = new Set([
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CURSOR_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "CLOUDFLARE_READONLY_API_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "AWS_MCP_ACCESS_TOKEN",
  "AWS_MCP_URL",
]);

/** Host part of a workspace spec ("C:\x:/data/x" or "/home/u/x:/data/x" or a bare path). */
function hostPartOf(spec) {
  const idx = spec.indexOf(":/", 2);
  return idx > 0 ? spec.slice(0, idx) : spec;
}

function isUnderRoots(p, roots) {
  // Windows paths are case-insensitive (C:\factory-data and c:\factory-data are the same folder).
  const norm = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const resolved = norm(path.resolve(p));
  return roots.some((root) => {
    const r = norm(root);
    return resolved === r || resolved.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
}

/**
 * Accept only the sbx calls the factory makes. Returns an error message, or null when allowed.
 * @param {unknown} args
 * @param {string[]} roots host folders sandboxes may mount
 */
export function validateSbxArgs(args, roots) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return "args must be an array of strings";
  const rest = args[0] === "--no-input" ? args.slice(1) : args.slice();
  const sub = rest.shift();
  if (sub === "create") {
    let agentSeen = false;
    let name = "";
    const workspaces = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (!agentSeen && arg === "--no-progress") continue;
      if (!agentSeen && ["--name", "-t", "--cpus", "-m"].includes(arg)) {
        const value = rest[++i] ?? "";
        if (arg === "--name") name = value;
        if (!value || value.startsWith("-")) return `missing value for ${arg}`;
        continue;
      }
      if (!agentSeen) {
        if (arg !== "shell") return "only the generic 'shell' agent may be created";
        agentSeen = true;
        continue;
      }
      workspaces.push(arg);
    }
    if (!NAME.test(name)) return "sandbox name must match vf-*";
    if (workspaces.length === 0) return "a workspace is required";
    if (roots.length === 0) return "FACTORY_SBX_HOST_ROOTS is not configured";
    for (const ws of workspaces) {
      if (!isUnderRoots(hostPartOf(ws), roots)) return `workspace outside allowed roots: ${hostPartOf(ws)}`;
    }
    return null;
  }
  if (sub === "exec") {
    let i = 0;
    while (i < rest.length && rest[i].startsWith("-")) {
      if (rest[i] === "-i") i += 1;
      else if (rest[i] === "-e") i += 2;
      else return `exec flag not allowed: ${rest[i]}`;
    }
    if (!NAME.test(rest[i] ?? "")) return "sandbox name must match vf-*";
    return rest.length > i + 1 ? null : "a command is required";
  }
  if (["inspect", "stop", "rm"].includes(sub ?? "")) {
    const names = rest.filter((a) => !(sub === "rm" && a === "-f"));
    return names.length > 0 && names.every((n) => NAME.test(n)) ? null : "sandbox name must match vf-*";
  }
  return `sbx command not allowed: ${sub}`;
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** @param {{ token: string, roots: string[], sbxBin?: string }} options */
export function createSbxBridge({ token, roots, sbxBin = "sbx" }) {
  if (!token || token.length < 16) throw new Error("FACTORY_SBX_BRIDGE_TOKEN must be set (16+ characters)");
  const resolvedRoots = roots.map((root) => path.resolve(root));
  return http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/sbx") return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    let body;
    try {
      body = JSON.parse(await readBody(req, 8 * 1024 * 1024));
    } catch {
      return void res.writeHead(400).end("invalid JSON body");
    }
    const problem = validateSbxArgs(body?.args, resolvedRoots);
    if (problem) return void res.writeHead(400).end(problem);
    const env = { ...process.env };
    for (const [key, value] of Object.entries(body.env && typeof body.env === "object" ? body.env : {})) {
      if (SECRET_ENV.has(key) && typeof value === "string") env[key] = value;
    }
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const send = (msg) => res.write(`${JSON.stringify(msg)}\n`);
    const child = spawn(sbxBin, body.args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => child.kill(), Math.min(Number(body.timeoutMs) || 35 * 60_000, 3 * 60 * 60_000));
    readline.createInterface({ input: child.stdout }).on("line", (line) => send({ o: line }));
    readline.createInterface({ input: child.stderr }).on("line", (line) => send({ e: line }));
    child.stdin.on("error", () => {});
    child.stdin.end(typeof body.input === "string" ? body.input : undefined);
    res.on("close", () => {
      if (child.exitCode === null) child.kill();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      send({ e: `failed to start sbx: ${err.message}` });
      send({ code: 127 });
      res.end();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      send({ code: code ?? 1 });
      res.end();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const roots = (process.env.FACTORY_SBX_HOST_ROOTS || "").split(";").filter(Boolean);
  const host = process.env.SBX_BRIDGE_HOST || "127.0.0.1";
  const port = Number(process.env.SBX_BRIDGE_PORT || 7777);
  createSbxBridge({ token: process.env.FACTORY_SBX_BRIDGE_TOKEN || "", roots, sbxBin: process.env.SBX_BIN || "sbx" }).listen(port, host, () =>
    console.log(`sbx bridge listening on http://${host}:${port} (roots: ${roots.join(", ") || "none"})`)
  );
}
