import path from "node:path";
import { runCmd } from "../exec.mjs";

/**
 * Execute a command either:
 *   - `docker`: inside a fresh ephemeral `verifyx-factory-worker` container with
 *     CPU/RAM limits, warm pnpm-store + agent-auth volumes, and `:ro` mount for Verifiers.
 *   - `local`: directly in the current container/WSL environment (used when the orchestrator
 *     itself is already running inside a Kubernetes worker Job or local WSL sandbox).
 */
export function buildWorkerAuthEnvArgs(env = process.env, { allowGithubCli = false } = {}) {
  const args = [];
  // Claude subscription headless token (`claude setup-token`) — uses flat-rate Claude subscription
  if (env.CLAUDE_CODE_OAUTH_TOKEN) {
    args.push("-e", `CLAUDE_CODE_OAUTH_TOKEN=${env.CLAUDE_CODE_OAUTH_TOKEN}`);
  }
  // Optional opt-in API key for Claude Code CLI workers. Kept separate from ANTHROPIC_API_KEY
  // so Flue Director's Haiku key never accidentally forces Claude Code off your subscription.
  if (env.WORKER_ANTHROPIC_API_KEY) {
    args.push("-e", `ANTHROPIC_API_KEY=${env.WORKER_ANTHROPIC_API_KEY}`);
  }
  // Cursor CLI headless key (Cursor Dashboard -> Integrations -> User API Keys)
  if (env.CURSOR_API_KEY) {
    args.push("-e", `CURSOR_API_KEY=${env.CURSOR_API_KEY}`);
  }
  // Devin CLI / API key (optional 4th coding provider)
  if (env.DEVIN_API_KEY) {
    args.push("-e", `DEVIN_API_KEY=${env.DEVIN_API_KEY}`);
  }
  // GitHub CLI (`gh`) write/update/delete access — strictly opt-in for owner-interactive
  // Research & Plan / Agent Shell sessions (never forwarded to autonomous background workers).
  if (allowGithubCli && env.GH_TOKEN) {
    args.push("-e", `GH_TOKEN=${env.GH_TOKEN}`);
    args.push("-e", `GITHUB_TOKEN=${env.GH_TOKEN}`);
  }
  // Strictly READ-ONLY Cloudflare token for `cf` CLI & Cloudflare MCP inspection.
  // Never forwards a host write/deploy CLOUDFLARE_API_TOKEN.
  if (env.CLOUDFLARE_READONLY_API_TOKEN) {
    args.push("-e", `CLOUDFLARE_READONLY_API_TOKEN=${env.CLOUDFLARE_READONLY_API_TOKEN}`);
    args.push("-e", `CLOUDFLARE_API_TOKEN=${env.CLOUDFLARE_READONLY_API_TOKEN}`);
  }
  if (env.CLOUDFLARE_ACCOUNT_ID) {
    args.push("-e", `CLOUDFLARE_ACCOUNT_ID=${env.CLOUDFLARE_ACCOUNT_ID}`);
  }
  return args;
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
  timeoutMs = 35 * 60 * 1000,
  shellCmd = null,
  onStdoutLine = null,
  signal = null,
}) {
  if (runtime.executionMode !== "docker") {
    // In local/K8s Pod mode, avoid leaking Flue Director's ANTHROPIC_API_KEY into Claude Code CLI
    // unless WORKER_ANTHROPIC_API_KEY was explicitly set.
    const childEnv = { ...process.env };
    if (childEnv.WORKER_ANTHROPIC_API_KEY) {
      childEnv.ANTHROPIC_API_KEY = childEnv.WORKER_ANTHROPIC_API_KEY;
    } else if (command === "claude") {
      delete childEnv.ANTHROPIC_API_KEY;
    }
    if (!allowGithubCli) {
      delete childEnv.GH_TOKEN;
      delete childEnv.GITHUB_TOKEN;
    }

    if (shellCmd) {
      return runCmd("bash", ["-euo", "pipefail", "-c", shellCmd], {
        cwd: worktreePath,
        env: childEnv,
        timeoutMs,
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

  const dockerArgs = [
    "run",
    "--rm",
    "-i",
    "--init",
    "--cpus",
    String(runtime.workerCpus),
    "--memory",
    String(runtime.workerMemory),
    "--pids-limit",
    String(process.env.FACTORY_WORKER_PIDS_LIMIT || 256),
    "--cap-drop=ALL",
    "--security-opt",
    "no-new-privileges:true",
    ...(process.env.FACTORY_WORKER_NETWORK ? ["--network", process.env.FACTORY_WORKER_NETWORK] : []),
    "-e",
    "CI=true",
    "-e",
    "PNPM_STORE_DIR=/pnpm-store",
    "-e",
    "HOME=/agent-home",
    ...buildWorkerAuthEnvArgs(process.env, { allowGithubCli }),
    ...repoMounts,
    "-v",
    `${runtime.pnpmVolume}:/pnpm-store:rw`,
    "-v",
    `${runtime.authVolume}:/agent-home:rw`,
    "-w",
    resolvedWorktree,
    runtime.workerImage,
  ];

  if (shellCmd) {
    dockerArgs.push("bash", "-euo", "pipefail", "-c", shellCmd);
  } else {
    dockerArgs.push(command, ...args);
  }

  return runCmd("docker", dockerArgs, {
    input: stdin,
    timeoutMs,
    onStdoutLine,
    signal,
  });
}
