import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/**
 * Run a child process with explicit argv (no shell unless explicitly requested),
 * hard timeout, and bounded stdout/stderr capture.
 */
export function runCmd(command, args = [], options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    input = null,
    timeoutMs = 10 * 60 * 1000,
    shell = false,
  } = options;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGTERM");
            setTimeout(() => child.kill("SIGKILL"), 5000).unref();
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBytes < MAX_CAPTURE_BYTES) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: `${Buffer.concat(stderrChunks).toString("utf8")}\n${err.message}`.trim(),
        timedOut,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
    });

    child.on("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({
        code: code ?? (signal ? 128 : 1),
        signal: signal ?? null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });

    if (input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

export async function runCmdOrThrow(command, args = [], options = {}) {
  const result = await runCmd(command, args, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || result.error || "unknown error").slice(0, 1200);
    throw new Error(`Command failed (${command} ${args.join(" ")} -> exit ${result.code}): ${detail}`);
  }
  return result;
}
