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
    onStdoutLine = null,
    signal = null,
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
    let stdoutLineBuf = "";
    let timedOut = false;
    let aborted = false;

    const killChild = () => {
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // already exited
          }
        }, 5000).unref();
      } catch {
        // already exited
      }
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killChild();
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk) => {
      if (stdoutBytes < MAX_CAPTURE_BYTES) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
      if (typeof onStdoutLine === "function") {
        stdoutLineBuf += chunk.toString("utf8");
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) {
            try {
              onStdoutLine(line);
            } catch {
              // Ignore listener errors so process capture is unaffected
            }
          }
        }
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
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        code: aborted ? 124 : -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: `${Buffer.concat(stderrChunks).toString("utf8")}\n${err.message}`.trim(),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
    });

    child.on("close", (code, sig) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        code: aborted ? 124 : (code ?? (sig ? 128 : 1)),
        signal: sig ?? null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    });

    if (input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function formatArgForError(arg) {
  const s = String(arg ?? "");
  if (s.startsWith("query=")) return "query=<graphql>";
  const singleLine = s.replace(/\s+/g, " ").trim();
  return singleLine.length > 100 ? `${singleLine.slice(0, 97)}...` : singleLine;
}

function cleanErrorDetail(raw) {
  const stripped = String(raw || "")
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\r/g, "");
  const lines = stripped
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const deduped = [];
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line);
  }
  return deduped.join(" | ").slice(0, 600) || "unknown error";
}

export async function runCmdOrThrow(command, args = [], options = {}) {
  const result = await runCmd(command, args, options);
  if (result.code !== 0) {
    const safeArgs = args.map(formatArgForError).join(" ");
    const detail = cleanErrorDetail(result.stderr || result.stdout || result.error);
    throw new Error(`Command failed (${command} ${safeArgs} -> exit ${result.code}): ${detail}`);
  }
  return result;
}
