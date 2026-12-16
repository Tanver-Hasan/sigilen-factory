import fs from "node:fs";
import { runInSbx } from "./sbx.mjs";
import crypto from "node:crypto";
import path from "node:path";
import { ensureAwsMcpAccessToken } from "../aws-mcp.mjs";
import { runCmd } from "../exec.mjs";

/**
 * Hard process-wide container semaphore so concurrent heavy worker / Gate A containers
 * can NEVER exceed FACTORY_CONCURRENCY regardless of how many triggers (cron, boot-resume,
 * shepherd, manual Run Next) fire simultaneously.
 */
let activeHeavyContainers = 0;
const heavyContainerWaiters = [];

export function getSandboxConcurrencyStats() {
  const limit = Math.max(
    1,
    Number.parseInt(process.env.FACTORY_MAX_CONCURRENT_CONTAINERS || process.env.FACTORY_CONCURRENCY || "4", 10) || 4
  );
  return { active: activeHeavyContainers, queued: heavyContainerWaiters.length, limit };
}

/**
 * @param {number | null} [limitOverride]
 * @param {AbortSignal | null} [signal] when it aborts while this call is still queued, the call leaves the queue
 */
export async function acquireSandboxSlot(limitOverride = null, signal = null) {
  const limit =
    Number.isInteger(limitOverride) && limitOverride > 0
      ? limitOverride
      : getSandboxConcurrencyStats().limit;
  if (activeHeavyContainers < limit) {
    activeHeavyContainers += 1;
  } else {
    // The releasing holder hands its slot straight to the next waiter (see releaseSandboxSlot),
    // so a concurrent caller can never slip in between and exceed the limit.
    const got = await new Promise((resolve) => {
      const waiter = () => {
        signal?.removeEventListener?.("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        const at = heavyContainerWaiters.indexOf(waiter);
        // Still queued: leave without a slot. Already handed one: keep it, the caller releases it as usual.
        if (at >= 0) {
          heavyContainerWaiters.splice(at, 1);
          resolve(false);
        }
      };
      heavyContainerWaiters.push(waiter);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.("abort", onAbort, { once: true });
    });
    if (!got) return () => {};
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseSandboxSlot();
  };
}

function releaseSandboxSlot() {
  const next = heavyContainerWaiters.shift();
  if (next) next();
  else activeHeavyContainers = Math.max(0, activeHeavyContainers - 1);
}

/**
 * Reap any orphaned `vf-worker-*` containers left behind by an earlier crash or restart.
 */
/** @param {{ warn: (event: string, fields?: object) => void } | null} [logger] */
// ---- survivable agent runs (FACTORY_SURVIVABLE_AGENTS=true) ----
//
// A normal worker is `docker run --rm -i`: its output and its prompt travel over pipes held by the factory process, so
// a restart of the factory ends the run. A survivable run is detached (`docker run -d`) and named after its worktree
// and role. Its prompt comes from a file on the shared volume and its output is read with `docker logs -f`. When the
// factory restarts, the container keeps working; the resumed pipeline step asks for the same worktree and role again
// and is attached to the running container (or handed the result if it finished meanwhile) instead of starting over.
// Only one writer per worktree: before any other write to that worktree, an agent still running there is waited for.

export const survivableAgentsEnabled = (env = process.env) => env.FACTORY_SURVIVABLE_AGENTS === "true";

/** Container name, worktree label and prompt file for a survivable run of `key` (the role) in a worktree. */
export function survivableNames(worktreePath, key) {
  const worktreeHash = crypto.createHash("sha1").update(path.resolve(worktreePath)).digest("hex").slice(0, 12);
  const name = `vf-agent-${worktreeHash}-${String(key).replace(/[^a-z0-9_-]/gi, "").slice(0, 24) || "run"}`;
  return { name, worktreeHash, stdinPath: `/data/.vf-agent-stdin/${name}.txt` };
}

/** `{ running, exitCode, finishedAt }` for a container, or null when there is none of that name. */
async function inspectContainer(name) {
  const res = await runCmd("docker", ["inspect", "-f", "{{.State.Running}} {{.State.ExitCode}} {{.State.FinishedAt}}", name], { timeoutMs: 15_000 }).catch(() => null);
  if (!res || res.code !== 0) return null;
  const [running, exitCode, finishedAt] = String(res.stdout || "").trim().split(/\s+/);
  return { running: running === "true", exitCode: Number(exitCode), finishedAt: finishedAt || "" };
}

const removeContainer = (name) => runCmd("docker", ["rm", "-f", name], { timeoutMs: 15_000 }).catch(() => null);

/** Wait for survivable agents still running in a worktree (other than `exceptName`) to finish, then remove them. */
export async function settleSurvivableAgents(worktreeHash, exceptName = null, timeoutMs = 4 * 3_600_000) {
  const list = await runCmd("docker", ["ps", "-a", "--filter", `label=vf.worktree=${worktreeHash}`, "--format", "{{.Names}}"], { timeoutMs: 15_000 }).catch(() => null);
  const names = String(list?.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter((n) => n && n !== exceptName);
  for (const name of names) {
    const state = await inspectContainer(name);
    if (state?.running) await runCmd("docker", ["wait", name], { timeoutMs: Math.max(60_000, timeoutMs) }).catch(() => null);
    await removeContainer(name);
  }
  return names.length;
}

/**
 * Start a survivable run, or attach to the one already there for this worktree and role, and wait for it.
 * The result has the same shape as a normal run, plus `reattached: true` when no new container was started.
 */
async function runSurvivableContainer({ survive, dockerArgs, stdin, timeoutMs, onStdoutLine, signal, env }) {
  const startedAt = Date.now();
  const cleanup = async () => {
    await removeContainer(survive.name);
    fs.rmSync(survive.stdinPath, { force: true });
  };
  await settleSurvivableAgents(survive.worktreeHash, survive.name, timeoutMs);
  let existing = await inspectContainer(survive.name);
  // A finished run nobody collected for over 30 minutes belongs to an older attempt: start fresh.
  if (existing && !existing.running && Date.now() - (Date.parse(existing.finishedAt) || 0) > 30 * 60_000) {
    await removeContainer(survive.name);
    existing = null;
  }
  if (!existing) {
    fs.mkdirSync(path.dirname(survive.stdinPath), { recursive: true, mode: 0o755 });
    fs.writeFileSync(survive.stdinPath, stdin ?? "", { mode: 0o644 });
    const started = await runCmd("docker", dockerArgs, { env, timeoutMs: 120_000 });
    if (started.code !== 0) {
      await cleanup();
      return { ...started, durationMs: Date.now() - startedAt };
    }
  }
  // Output from the start of the run (a re-attach replays it), until the container exits.
  const logs = await runCmd("docker", ["logs", "-f", survive.name], { timeoutMs, onStdoutLine, signal });
  if (logs.timedOut || logs.aborted) {
    await cleanup();
    return { ...logs, durationMs: Date.now() - startedAt };
  }
  const done = await inspectContainer(survive.name);
  await cleanup();
  return { ...logs, code: done && !done.running && Number.isFinite(done.exitCode) ? done.exitCode : 1, reattached: Boolean(existing), durationMs: Date.now() - startedAt };
}

/**
 * Remove survivable agent containers older than `maxAgeHours` (nothing came back for them).
 * @param {number} [maxAgeHours]
 * @param {any} [logger]
 */
export async function reapStaleAgentContainers(maxAgeHours = Number(process.env.FACTORY_SURVIVABLE_MAX_HOURS) || 6, logger = null) {
  const list = await runCmd("docker", ["ps", "-a", "--filter", "label=vf.survivable=1", "--format", "{{.Names}}"], { timeoutMs: 15_000 }).catch(() => null);
  let reaped = 0;
  for (const name of String(list?.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const res = await runCmd("docker", ["inspect", "-f", "{{.Created}}", name], { timeoutMs: 15_000 }).catch(() => null);
    const created = Date.parse(String(res?.stdout || "").trim()) || 0;
    if (created && Date.now() - created > maxAgeHours * 3_600_000) {
      await removeContainer(name);
      reaped += 1;
    }
  }
  if (reaped) logger?.warn?.("survivable_agents_reaped", { count: reaped });
  return reaped;
}

/** @param {any} [logger] */
export async function cleanupOrphanWorkerContainers(logger = null) {
  // Survivable agents are not orphans: they are left running for the resumed steps to re-attach to. Only ones that
  // have been around far longer than any run are removed.
  await reapStaleAgentContainers(undefined, logger).catch(() => 0);
  const listRes = await runCmd("docker", ["ps", "-aq", "--filter", "name=vf-worker-"], {
    timeoutMs: 15_000,
  }).catch(() => null);
  const ids = String(listRes?.stdout || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (ids.length === 0) return 0;
  await runCmd("docker", ["rm", "-f", ...ids], { timeoutMs: 30_000 }).catch(() => {});
  logger?.warn("sandbox_orphans_reaped", { count: ids.length });
  return ids.length;
}

/**
 * Execute a command either:
 *   - `docker`: inside a fresh ephemeral `sigilen-factory-worker` container with
 *     CPU/RAM limits, warm pnpm-store + agent-auth volumes, and `:ro` mount for Verifiers.
 *   - `local`: directly in the current container/WSL environment (used when the orchestrator
 *     itself is already running inside a Kubernetes worker Job or local WSL sandbox).
 */
/**
 * Worker credentials for `docker run`: name-only `-e NAME` flags plus the values to place in the
 * docker CLI's own environment. Docker copies each named variable from that environment, so
 * secrets never show up in the host process list (`ps`) the way `-e NAME=value` argv does.
 * @returns {{ args: string[], env: Record<string, string> }}
 */
export function buildWorkerAuthEnv(env = process.env, { allowGithubCli = false } = {}) {
  /** @type {Record<string, string>} */
  const forwarded = {};
  // Claude subscription headless token (`claude setup-token`) — uses flat-rate Claude subscription
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    forwarded.CLAUDE_CODE_OAUTH_TOKEN = env.CLAUDE_CODE_OAUTH_TOKEN;
  }
  // Optional opt-in API key for Claude Code CLI workers. Kept separate from ANTHROPIC_API_KEY
  // so Flue Director's Haiku key never accidentally forces Claude Code off your subscription.
  if (env.WORKER_ANTHROPIC_API_KEY) {
    forwarded.ANTHROPIC_API_KEY = env.WORKER_ANTHROPIC_API_KEY;
  }
  // Cursor CLI headless key (Cursor Dashboard -> Integrations -> User API Keys)
  if (env.CURSOR_API_KEY) {
    forwarded.CURSOR_API_KEY = env.CURSOR_API_KEY;
  }
  // Devin auth is the CLI session on the auth volume (HOME=/agent-home), not an API key.
  // GitHub CLI (`gh`) write/update/delete access — strictly opt-in for owner-interactive
  // Research & Plan / Agent Shell sessions (never forwarded to autonomous background workers).
  // "readonly" (the Research & Plan agent) only ever gets FACTORY_PLANNER_GH_TOKEN, a read-only token.
  const ghToken = allowGithubCli === "readonly" ? env.FACTORY_PLANNER_GH_TOKEN : env.GH_TOKEN;
  if (allowGithubCli && ghToken) {
    forwarded.GH_TOKEN = ghToken;
    forwarded.GITHUB_TOKEN = ghToken;
  }
  // Strictly READ-ONLY Cloudflare token for `cf` CLI & Cloudflare MCP inspection.
  // Never forwards a host write/deploy CLOUDFLARE_API_TOKEN.
  if (env.CLOUDFLARE_READONLY_API_TOKEN) {
    forwarded.CLOUDFLARE_READONLY_API_TOKEN = env.CLOUDFLARE_READONLY_API_TOKEN;
    forwarded.CLOUDFLARE_API_TOKEN = env.CLOUDFLARE_READONLY_API_TOKEN;
  }
  if (env.CLOUDFLARE_ACCOUNT_ID) {
    forwarded.CLOUDFLARE_ACCOUNT_ID = env.CLOUDFLARE_ACCOUNT_ID;
  }
  if (env.AWS_MCP_ACCESS_TOKEN) {
    forwarded.AWS_MCP_ACCESS_TOKEN = env.AWS_MCP_ACCESS_TOKEN;
  }
  if (env.AWS_MCP_URL) {
    forwarded.AWS_MCP_URL = env.AWS_MCP_URL;
  }
  return { args: Object.keys(forwarded).flatMap((name) => ["-e", name]), env: forwarded };
}

export async function runInSandbox({
  runtime,
  worktreePath,
  baseRepoPath,
  command,
  args = [],
  stdin = null,
  readOnly = false,
  allowGithubCli = false,
  extraEnv = null,
  timeoutMs = 35 * 60 * 1000,
  shellCmd = null,
  onStdoutLine = null,
  signal = null,
  survivable = null,
  onSlotAcquired = null,
}) {
  await ensureAwsMcpAccessToken();
  if (runtime.executionMode === "sbx") {
    // Docker Sandboxes: run inside the worktree's microVM sandbox (see src/drivers/sbx.mjs).
    return runInSbx({
      worktreePath,
      baseRepoPath,
      command,
      args,
      stdin,
      readOnly,
      extraEnv,
      timeoutMs,
      shellCmd,
      onStdoutLine,
      signal,
      workerAuth: buildWorkerAuthEnv(process.env, { allowGithubCli }),
    });
  }
  if (runtime.executionMode !== "docker") {
    // In local/K8s Pod mode, avoid leaking any host ANTHROPIC_API_KEY into Claude Code CLI (keeps it on the subscription)
    // unless WORKER_ANTHROPIC_API_KEY was explicitly set.
    const childEnv = { ...process.env, ...(extraEnv && typeof extraEnv === "object" ? extraEnv : {}) };
    if (childEnv.WORKER_ANTHROPIC_API_KEY) {
      childEnv.ANTHROPIC_API_KEY = childEnv.WORKER_ANTHROPIC_API_KEY;
    } else if (command === "claude") {
      delete childEnv.ANTHROPIC_API_KEY;
    }
    if (!allowGithubCli || (allowGithubCli === "readonly" && !process.env.FACTORY_PLANNER_GH_TOKEN)) {
      delete childEnv.GH_TOKEN;
      delete childEnv.GITHUB_TOKEN;
    } else if (allowGithubCli === "readonly") {
      childEnv.GH_TOKEN = process.env.FACTORY_PLANNER_GH_TOKEN;
      childEnv.GITHUB_TOKEN = process.env.FACTORY_PLANNER_GH_TOKEN;
    }
    if (useGlobalVirtualStore(baseRepoPath)) {
      childEnv.pnpm_config_enable_global_virtual_store = "true";
    }

    if (shellCmd) {
      return runCmd("bash", ["-euo", "pipefail", "-c", shellCmd], {
        cwd: worktreePath,
        env: childEnv,
        timeoutMs,
        onStdoutLine,
        signal,
      });
    }
    return runCmd(command, args, {
      cwd: worktreePath,
      env: childEnv,
      input: stdin,
      timeoutMs,
      onStdoutLine,
      signal,
    });
  }

  // In Docker mode, mount ONLY the target worktree (and the repo .git metadata needed
  // by git worktree), plus the warm pnpm-store and isolated CLI auth volume.
  // Never mount host home directories, SSH keys, or Cloudflare credentials.
  const volumeMode = readOnly ? "ro" : "rw";
  const resolvedWorktree = path.resolve(worktreePath);
  const resolvedBaseRepo = path.resolve(baseRepoPath);

  // When the orchestrator itself runs in Docker (using a named volume mounted at /data),
  // mount that named volume directly into the sibling worker container so Docker Desktop/WSL2
  // resolves paths cleanly without host bind-mount mismatches.
  const usesNamedReposVolume =
    resolvedWorktree === "/data" || resolvedWorktree.startsWith("/data/");

  const repoMounts = usesNamedReposVolume
    ? ["-v", `${runtime.reposVolume}:/data:${volumeMode}`]
    : [
        "-v",
        `${resolvedWorktree}:${resolvedWorktree}:${volumeMode}`,
        "-v",
        `${resolvedBaseRepo}/.git:${resolvedBaseRepo}/.git:${volumeMode}`,
      ];

  const workerAuth = buildWorkerAuthEnv(process.env, { allowGithubCli });
  // A survivable run (opt-in, see runSurvivableContainer): the container is detached and named after its worktree and
  // role, so it keeps working while the factory restarts and the next start re-attaches to it instead of starting over.
  const survive = survivable?.key && !shellCmd && !readOnly && usesNamedReposVolume ? survivableNames(resolvedWorktree, survivable.key) : null;
  const containerName = survive ? survive.name : `vf-worker-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const dockerArgs = [
    "run",
    ...(survive ? ["-d", "--label", "vf.survivable=1", "--label", `vf.worktree=${survive.worktreeHash}`, "-e", `VF_STDIN=${survive.stdinPath}`] : ["--rm", "-i"]),
    "--name",
    containerName,
    "--init",
    "--cpus",
    String(runtime.workerCpus),
    "--memory",
    String(runtime.workerMemory),
    "--pids-limit",
    String(process.env.FACTORY_WORKER_PIDS_LIMIT || 1024),
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--tmpfs",
    "/tmp:rw,size=2g",
    ...(process.env.FACTORY_WORKER_NETWORK ? ["--network", process.env.FACTORY_WORKER_NETWORK] : []),
    // Egress allowlist (opt-in): workers reach the internet only through the allowlisting proxy.
    ...egressProxyArgs(process.env.FACTORY_EGRESS_PROXY),
    "-e",
    "CI=true",
    "-e",
    "PNPM_STORE_DIR=/pnpm-store",
    "-e",
    "HOME=/agent-home",
    "-e",
    "GIT_CONFIG_COUNT=1",
    "-e",
    "GIT_CONFIG_KEY_0=safe.directory",
    "-e",
    "GIT_CONFIG_VALUE_0=*",
    "-e",
    "NODE_COMPILE_CACHE=/cache/node-compile",
    "-e",
    "NODE_OPTIONS=--max-old-space-size=3584",
    "-e",
    "UV_THREADPOOL_SIZE=4",
    "-e",
    `GOMAXPROCS=${Math.max(2, Number(runtime.workerCpus) || 4)}`,
    "-e",
    "npm_config_workspace_concurrency=2",
    "-e",
    "VITEST_MAX_WORKERS=2",
    // pnpm global virtual store: every worktree's node_modules becomes symlinks into the shared
    // store volume, so fresh worktrees install in a fraction of the time (opt-in, pnpm >= 11).
    ...(useGlobalVirtualStore(baseRepoPath)
      ? ["-e", "pnpm_config_enable_global_virtual_store=true", "-e", "pnpm_config_store_dir=/pnpm-store"]
      : []),
    ...(extraEnv && typeof extraEnv === "object"
      ? Object.entries(extraEnv).flatMap(([k, v]) => ["-e", `${k}=${v}`])
      : []),
    "-e",
    "XDG_CACHE_HOME=/cache/xdg",
    "-e",
    "npm_config_cache=/cache/npm",
    "-e",
    "npm_config_prefer_offline=true",
    "-e",
    "COREPACK_HOME=/cache/corepack",
    "-e",
    "TURBO_CACHE_DIR=/cache/turbo",
    "-e",
    "VITE_CACHE_DIR=/cache/vite",
    "-e",
    "GOCACHE=/cache/go-build",
    "-e",
    "GOMODCACHE=/cache/go-mod",
    "-e",
    "UV_CACHE_DIR=/cache/uv",
    "-e",
    "PIP_CACHE_DIR=/cache/pip",
    ...workerAuth.args,
    ...repoMounts,
    "-v",
    `${runtime.pnpmVolume}:/pnpm-store:rw`,
    "-v",
    `${runtime.authVolume}:/agent-home:rw`,
    "-v",
    `${runtime.cacheVolume || "sigilen-factory-build-cache"}:/cache:rw`,
    "-w",
    resolvedWorktree,
    runtime.workerImage,
  ];

  if (shellCmd) {
    dockerArgs.push("bash", "-euo", "pipefail", "-c", shellCmd);
  } else if (survive) {
    // A detached container has no stdin pipe: the prompt is read from a file on the shared volume.
    dockerArgs.push("bash", "-c", 'if [ -r "$VF_STDIN" ]; then exec "$@" < "$VF_STDIN"; else exec "$@" < /dev/null; fi', "vf-agent", command, ...args);
  } else {
    dockerArgs.push(command, ...args);
  }

  const onAbort = () => {
    void runCmd("docker", ["rm", "-f", containerName], { timeoutMs: 10_000 }).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const isLightProbe = timeoutMs > 0 && timeoutMs <= 60_000 && readOnly && !shellCmd;
  const releaseSlot = isLightProbe ? () => {} : await acquireSandboxSlot(null, signal);
  if (!signal?.aborted) onSlotAcquired?.();
  if (signal?.aborted) {
    releaseSlot();
    signal.removeEventListener?.("abort", onAbort);
    return { code: 124, stdout: "", stderr: "Aborted before the worker container started", timedOut: false, aborted: true, durationMs: 0 };
  }

  try {
    if (survive) {
      return await runSurvivableContainer({ survive, dockerArgs, stdin, timeoutMs, onStdoutLine, signal, env: { ...process.env, ...workerAuth.env } });
    }
    // With survivable agents on, a write to this worktree first lets an agent the last process left there finish.
    if (survivableAgentsEnabled() && !readOnly && usesNamedReposVolume) await settleSurvivableAgents(survivableNames(resolvedWorktree, "x").worktreeHash, null, timeoutMs);
    const res = await runCmd("docker", dockerArgs, {
      env: { ...process.env, ...workerAuth.env },
      input: stdin,
      timeoutMs,
      onStdoutLine,
      signal,
    });
    if (res.timedOut || res.aborted) {
      await runCmd("docker", ["rm", "-f", containerName], { timeoutMs: 10_000 }).catch(() => {});
    }
    return res;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    releaseSlot();
  }
}

const globalStoreCache = new Map();

/**
 * pnpm's global virtual store (much faster installs across worktrees): on with
 * FACTORY_PNPM_GLOBAL_VIRTUAL_STORE=true, off with "false", otherwise automatic for pnpm 11+ repos.
 */
export function useGlobalVirtualStore(baseRepoPath) {
  const env = process.env.FACTORY_PNPM_GLOBAL_VIRTUAL_STORE;
  if (env === "true") return true;
  if (env === "false" || !baseRepoPath) return false;
  if (!globalStoreCache.has(baseRepoPath)) {
    let on = false;
    try {
      const pm = JSON.parse(fs.readFileSync(path.join(baseRepoPath, "package.json"), "utf8")).packageManager || "";
      const major = Number(/^pnpm@(\d+)/.exec(pm)?.[1]);
      on = Number.isFinite(major) && major >= 11;
    } catch {
      on = false;
    }
    globalStoreCache.set(baseRepoPath, on);
  }
  return globalStoreCache.get(baseRepoPath);
}

/** Proxy settings for a worker when FACTORY_EGRESS_PROXY is set (e.g. http://egress-proxy:8888). */
export function egressProxyArgs(proxy) {
  if (!proxy) return [];
  return ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].flatMap((k) => ["-e", `${k}=${proxy}`]).concat(["-e", "NO_PROXY=localhost,127.0.0.1", "-e", "no_proxy=localhost,127.0.0.1"]);
}
