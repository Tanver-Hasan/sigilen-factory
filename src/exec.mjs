import { spawn } from "node:child_process";

// A git identity for every git command this process starts. In the factory container git runs as root with no
// user.name or user.email, and `git merge` (even with --no-commit) then stops with exit 128 before it looks at a
// single file. PR Pilot read that as "no conflicting files": it never resolved a conflict, and every conflicting pull
// request was closed and rebuilt from nothing. Values already set (by the environment or a test) are kept.
export function ensureGitIdentity(env = process.env) {
  const name = env.FACTORY_GIT_NAME || "Sigilen Factory";
  const email = env.FACTORY_GIT_EMAIL || "sigilen-factory@users.noreply.github.com";
  env.GIT_AUTHOR_NAME ||= name;
  env.GIT_AUTHOR_EMAIL ||= email;
  env.GIT_COMMITTER_NAME ||= name;
  env.GIT_COMMITTER_EMAIL ||= email;
  return { name: env.GIT_AUTHOR_NAME, email: env.GIT_AUTHOR_EMAIL };
}
ensureGitIdentity();

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

/**
 * Bounded output capture that keeps the first and the last half of the byte budget.
 * Agent CLIs print their final verdict/JSON at the very end, so dropping the middle
 * (instead of the tail) keeps both headers and final answers parseable.
 */
function createOutputCapture(limit = MAX_CAPTURE_BYTES) {
  const half = Math.floor(limit / 2);
  const head = [];
  const tail = [];
  let headBytes = 0;
  let tailBytes = 0;
  let droppedBytes = 0;
  return {
    push(chunk) {
      let rest = chunk;
      if (headBytes < half) {
        const take = Math.min(half - headBytes, rest.length);
        head.push(rest.subarray(0, take));
        headBytes += take;
        rest = rest.subarray(take);
      }
      if (rest.length === 0) return;
      tail.push(rest);
      tailBytes += rest.length;
      while (tailBytes > half) {
        const excess = tailBytes - half;
        if (tail[0].length <= excess) {
          tailBytes -= tail[0].length;
          droppedBytes += tail.shift().length;
        } else {
          tail[0] = tail[0].subarray(excess);
          tailBytes -= excess;
          droppedBytes += excess;
        }
      }
    },
    toString() {
      if (droppedBytes === 0) return Buffer.concat([...head, ...tail]).toString("utf8");
      return `${Buffer.concat(head).toString("utf8")}\n...[${droppedBytes} bytes truncated]...\n${Buffer.concat(tail).toString("utf8")}`;
    },
  };
}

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
    maxCaptureBytes = MAX_CAPTURE_BYTES,
  } = options;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
      // Own process group (POSIX), so stop and timeout end the whole tree: agent CLIs start helpers
      // (tools, MCP servers) that would otherwise keep running and hold the output pipe open.
      detached: process.platform !== "win32",
    });

    const stdoutCapture = createOutputCapture(maxCaptureBytes);
    const stderrCapture = createOutputCapture();
    let stdoutLineBuf = "";
    let timedOut = false;
    let aborted = false;

    const emitLine = (line) => {
      if (!line.trim()) return;
      try {
        onStdoutLine(line);
      } catch {
        // Ignore listener errors so process capture is unaffected
      }
    };

    const killTree = (sig) => {
      if (process.platform === "win32") {
        if (child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }).on("error", () => {});
        return;
      }
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    const killChild = () => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 5000).unref();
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
      stdoutCapture.push(chunk);
      if (typeof onStdoutLine === "function") {
        stdoutLineBuf += chunk.toString("utf8");
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = lines.pop() ?? "";
        for (const line of lines) emitLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      stderrCapture.push(chunk);
    });

    // A child that exits (or fails to spawn) before consuming stdin makes the pending write
    // fail with EPIPE. Without a listener that error is thrown and crashes the whole server;
    // the exit code already reports the failure, so the write error is ignored here.
    child.stdin.on("error", () => {});

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        code: aborted ? 124 : -1,
        stdout: stdoutCapture.toString(),
        stderr: `${stderrCapture.toString()}\n${err.message}`.trim(),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
    });

    child.on("close", (code, sig) => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (typeof onStdoutLine === "function" && stdoutLineBuf) {
        emitLine(stdoutLineBuf);
        stdoutLineBuf = "";
      }
      resolve({
        code: aborted ? 124 : (code ?? (sig ? 128 : 1)),
        signal: sig ?? null,
        stdout: stdoutCapture.toString(),
        stderr: stderrCapture.toString(),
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
