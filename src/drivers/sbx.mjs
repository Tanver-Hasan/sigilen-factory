import { useGlobalVirtualStore } from "./sandbox.mjs";
import path from "node:path";
import { runCmd } from "../exec.mjs";

/**
 * Docker Sandboxes (`sbx`) execution mode: every agent CLI and Gate A script runs inside a
 * microVM sandbox (one per worktree) with its own kernel, Docker daemon and policy-controlled
 * network. The factory does not use sbx's built-in agent integrations: it creates a generic
 * `shell` sandbox from FACTORY_SBX_TEMPLATE (an image with claude, cursor-agent, antigravity,
 * devin, pnpm, ...) and runs each CLI headlessly with `sbx exec`, so every driver works.
 *
 * sbx needs the host hypervisor. When the factory itself runs in Docker Desktop, calls go through
 * scripts/sbx-bridge.mjs on the host (FACTORY_SBX_BRIDGE_URL), and FACTORY_SBX_PATH_MAP maps the
 * container's /data paths to the host folder that is bind-mounted there.
 */

const SBX_CREATE_TIMEOUT_MS = 10 * 60_000;
const MAX_CAPTURE = 8 * 1024 * 1024;

/** Sandbox name for a worktree (sbx allows 2–63 letters, digits and hyphens). */
export function sandboxNameFor(worktreePath) {
  const base = path
    .basename(String(worktreePath))
    .replace(/[^A-Za-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55);
  return `vf-${base || "worktree"}`;
}

/**
 * Translate an orchestrator path to the host path sbx sees, using FACTORY_SBX_PATH_MAP
 * ("/data=C:\\factory-data", several pairs separated by ";"). Unmapped paths are unchanged.
 */
export function toHostPath(p, map = process.env.FACTORY_SBX_PATH_MAP || "") {
  const value = String(p);
  for (const pair of map.split(";").filter(Boolean)) {
    const idx = pair.indexOf("=");
    if (idx <= 0) continue;
    const from = pair.slice(0, idx).replace(/\/+$/, "");
    const to = pair.slice(idx + 1).replace(/[\\/]+$/, "");
    if (value === from || value.startsWith(`${from}/`)) {
      const rest = value.slice(from.length);
      return to + (to.includes("\\") ? rest.replace(/\//g, "\\") : rest);
    }
  }
  return value;
}

/** Mount spec: same path inside the sandbox as in the orchestrator, even when the host path differs. */
function workspaceSpec(p) {
  const host = toHostPath(p);
  return host === p ? p : `${host}:${p}`;
}

export function buildSbxCreateArgs({ name, worktreePath, baseRepoPath = null, template = "", cpus = "", memory = "" }) {
  const workspaces = [workspaceSpec(worktreePath)];
  // Git worktrees point at <base>/.git/worktrees/<name>; mount it at the same path so git works inside.
  if (baseRepoPath && path.resolve(baseRepoPath) !== path.resolve(worktreePath)) {
    workspaces.push(workspaceSpec(path.join(baseRepoPath, ".git")));
  }
  return [
    "--no-input",
    "create",
    "--no-progress",
    "--name",
    name,
    ...(template ? ["-t", template] : []),
    ...(cpus ? ["--cpus", String(cpus)] : []),
    ...(memory ? ["-m", String(memory)] : []),
    "shell",
    ...workspaces,
  ];
}

export function buildSbxExecArgs({ name, command = "", args = [], shellCmd = null, env = {}, secretNames = [], interactive = false }) {
  const envFlags = [
    ...Object.entries(env).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    // Secrets by name only: the value comes from the sbx process environment, never from argv.
    ...secretNames.flatMap((key) => ["-e", key]),
  ];
  const cmd = shellCmd ? ["bash", "-euo", "pipefail", "-c", shellCmd] : [command, ...args];
  return ["--no-input", "exec", ...(interactive ? ["-i"] : []), ...envFlags, name, ...cmd];
}

/** Run `sbx` directly on this host, or through the host bridge when the factory runs in Docker. */
export async function runSbx(args, { input = null, timeoutMs = 35 * 60_000, onStdoutLine = null, signal = null, env = null } = {}) {
  const bridge = process.env.FACTORY_SBX_BRIDGE_URL;
  if (!bridge) {
    return runCmd(process.env.FACTORY_SBX_BIN || "sbx", args, {
      input,
      timeoutMs,
      onStdoutLine,
      signal,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    });
  }
  return runViaBridge(bridge, { args, input, timeoutMs, env }, { onStdoutLine, signal });
}

async function runViaBridge(url, body, { onStdoutLine, signal }) {
  const started = Date.now();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, (body.timeoutMs || 35 * 60_000) + 60_000);
  let stdout = "";
  let stderr = "";
  let code = 125;
  const keep = (text) => (text.length > MAX_CAPTURE ? text.slice(-MAX_CAPTURE / 2) : text);
  try {
    const res = await fetch(new URL("/sbx", url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.FACTORY_SBX_BRIDGE_TOKEN || ""}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok || !res.body) {
      return { code: 125, stdout: "", stderr: `sbx bridge HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 2000)}`, timedOut: false, durationMs: Date.now() - started };
    }
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (typeof msg.o === "string") {
          stdout = keep(`${stdout}${msg.o}\n`);
          try {
            onStdoutLine?.(msg.o);
          } catch {
            // Listener errors must not break capture
          }
        } else if (typeof msg.e === "string") {
          stderr = keep(`${stderr}${msg.e}\n`);
        } else if (typeof msg.code === "number") {
          code = msg.code;
        }
      }
    }
  } catch (err) {
    stderr += `sbx bridge error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  return { code, stdout, stderr, timedOut: controller.signal.aborted && !signal?.aborted, durationMs: Date.now() - started };
}

const ensured = new Map();

/** Create the worktree's sandbox once (reused across runs; `sbx exec` restarts it if stopped). */
async function ensureSandbox({ name, worktreePath, baseRepoPath }) {
  if (!ensured.has(name)) {
    const pending = (async () => {
      if ((await runSbx(["--no-input", "inspect", name], { timeoutMs: 60_000 })).code === 0) return;
      const res = await runSbx(
        buildSbxCreateArgs({
          name,
          worktreePath,
          baseRepoPath,
          template: process.env.FACTORY_SBX_TEMPLATE || "",
          cpus: process.env.FACTORY_SBX_CPUS || "",
          memory: process.env.FACTORY_SBX_MEMORY || "8g",
        }),
        { timeoutMs: SBX_CREATE_TIMEOUT_MS }
      );
      if (res.code !== 0) {
        throw new Error(`sbx create ${name} failed (exit ${res.code}): ${String(res.stderr || res.stdout).slice(-800)}`);
      }
    })();
    ensured.set(name, pending);
    pending.catch(() => ensured.delete(name));
  }
  return ensured.get(name);
}

/** Stage everything and record the tree, then unstage again (the index is left as it was). */
async function snapshotTree(worktreePath) {
  await runCmd("git", ["add", "-A"], { cwd: worktreePath, timeoutMs: 120_000 });
  const res = await runCmd("git", ["write-tree"], { cwd: worktreePath, timeoutMs: 60_000 });
  await runCmd("git", ["reset", "-q"], { cwd: worktreePath, timeoutMs: 60_000 });
  return res.code === 0 ? res.stdout.trim() : null;
}

/** Read-only runs get the same guarantee as Docker's :ro mount: any change is reverted. */
async function revertIfChanged(worktreePath, tree) {
  const after = await snapshotTree(worktreePath);
  if (!tree || after === tree) return false;
  await runCmd("git", ["add", "-A"], { cwd: worktreePath, timeoutMs: 120_000 });
  await runCmd("git", ["read-tree", "-u", "--reset", tree], { cwd: worktreePath, timeoutMs: 120_000 });
  await runCmd("git", ["reset", "-q"], { cwd: worktreePath, timeoutMs: 60_000 });
  return true;
}

/** Same contract as runInSandbox's docker/local modes, executed inside the worktree's sbx sandbox. */
export async function runInSbx({
  worktreePath,
  baseRepoPath,
  command,
  args = [],
  stdin = null,
  readOnly = false,
  extraEnv = null,
  timeoutMs = 35 * 60_000,
  shellCmd = null,
  onStdoutLine = null,
  signal = null,
  workerAuth = { args: [], env: {} },
}) {
  const name = sandboxNameFor(worktreePath);
  await ensureSandbox({ name, worktreePath, baseRepoPath });
  // Default: credentials come from sbx itself (`sbx secret set`, logins saved in the template),
  // so they stay outside the sandbox. FACTORY_SBX_FORWARD_SECRETS=true forwards the factory's own.
  const forward = process.env.FACTORY_SBX_FORWARD_SECRETS === "true";
  const env = {
    ...(extraEnv && typeof extraEnv === "object" ? extraEnv : {}),
    ...(useGlobalVirtualStore(typeof baseRepoPath === "string" ? baseRepoPath : null) ? { pnpm_config_enable_global_virtual_store: "true" } : {}),
  };
  const before = readOnly ? await snapshotTree(worktreePath) : null;
  const exec = () =>
    runSbx(
      buildSbxExecArgs({ name, command, args, shellCmd, env, secretNames: forward ? Object.keys(workerAuth.env) : [], interactive: stdin !== null }),
      { input: stdin, timeoutMs, onStdoutLine, signal, env: forward ? workerAuth.env : null }
    );
  let res = await exec();
  if (res.code === 125 && !signal?.aborted) {
    // 125 = sbx could not run the command, e.g. the sandbox was removed outside the factory.
    ensured.delete(name);
    await ensureSandbox({ name, worktreePath, baseRepoPath });
    res = await exec();
  }
  if (res.timedOut || signal?.aborted) {
    // Killing the sbx client may not stop the process inside; stopping the sandbox does.
    await runSbx(["--no-input", "stop", name], { timeoutMs: 120_000 }).catch(() => {});
  }
  if (before && (await revertIfChanged(worktreePath, before))) {
    return { ...res, code: res.code === 0 ? 1 : res.code, stderr: `${res.stderr || ""}\nRead-only run modified the worktree; the changes were reverted.` };
  }
  return res;
}

/** Remove the sandbox that belongs to a worktree (called when the worktree is removed). */
export async function removeWorktreeSandbox(worktreePath) {
  const name = sandboxNameFor(worktreePath);
  ensured.delete(name);
  const res = await runSbx(["--no-input", "rm", "-f", name], { timeoutMs: 120_000 });
  if (res.code !== 0 && /unknown (flag|shorthand)/i.test(String(res.stderr))) {
    await runSbx(["--no-input", "rm", name], { timeoutMs: 120_000 });
  }
}
