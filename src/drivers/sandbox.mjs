import path from "node:path";
import { runCmd } from "../exec.mjs";

/**
 * Execute a command either:
 *   - `docker`: inside a fresh ephemeral `verifyx-factory-worker` container with
 *     CPU/RAM limits, warm pnpm-store + agent-auth volumes, and `:ro` mount for Verifiers.
 *   - `local`: directly in the current container/WSL environment (used when the orchestrator
 *     itself is already running inside a Kubernetes worker Job or local WSL sandbox).
 */
export async function runInSandbox({
  runtime,
  worktreePath,
  baseRepoPath,
  command,
  args = [],
  stdin = null,
  readOnly = false,
  timeoutMs = 35 * 60 * 1000,
  shellCmd = null,
}) {
  if (runtime.executionMode !== "docker") {
    if (shellCmd) {
      return runCmd("bash", ["-euo", "pipefail", "-c", shellCmd], {
        cwd: worktreePath,
        timeoutMs,
      });
    }
    return runCmd(command, args, {
      cwd: worktreePath,
      input: stdin,
      timeoutMs,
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
    "--security-opt",
    "no-new-privileges:true",
    "-e",
    "CI=true",
    "-e",
    "PNPM_STORE_DIR=/pnpm-store",
    "-e",
    "HOME=/agent-home",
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
  });
}
