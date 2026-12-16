import { spawn } from "node:child_process";

const SUPPORTED_OAUTH_DRIVERS = new Set(["claude", "cursor", "devin"]);
const SESSION_TIMEOUT_MS = 5 * 60 * 1000;

const activeSessions = new Map();

/**
 * Strip ANSI escape codes and extract the first OAuth login URL from CLI output.
 */
export function extractOAuthUrl(text) {
  if (!text || typeof text !== "string") return null;
  const clean = text.replace(/\x1B\[[0-9;]*[A-Za-z]/g, "");
  const match = clean.match(/https:\/\/(?:claude\.ai|console\.anthropic\.com|cursor\.com|accounts\.google\.com|app\.devin\.ai)\/[^\s"'<>]+/i);
  return match ? match[0].replace(/[.,;)]+$/, "") : null;
}

function serializeSession(session) {
  if (!session) return null;
  return {
    driver: session.driver,
    status: session.status,
    authUrl: session.authUrl,
    needsCode: session.needsCode,
    startedAt: session.startedAt,
    completedAt: session.completedAt,
    error: session.error,
    hint: session.hint,
  };
}

export function getDriverOAuthStatus(driver) {
  const key = String(driver || "").toLowerCase();
  return serializeSession(activeSessions.get(key) || null);
}

export function getAllDriverOAuthStatuses() {
  const out = {};
  for (const [driver, session] of activeSessions.entries()) {
    out[driver] = serializeSession(session);
  }
  return out;
}

export function cancelDriverOAuthLogin(driver) {
  const key = String(driver || "").toLowerCase();
  const session = activeSessions.get(key);
  if (!session) return { ok: true, cancelled: false };
  if (session.timer) clearTimeout(session.timer);
  if (session.child && !session.child.killed) {
    try {
      session.child.kill("SIGTERM");
    } catch {
      // Ignore already exited
    }
  }
  activeSessions.delete(key);
  return { ok: true, cancelled: true };
}

/**
 * Spawn an ephemeral container mounted to the persistent auth volume to run
 * headless OAuth login (`claude auth login --claudeai` or `NO_OPEN_BROWSER=1 agent login`).
 */
export async function startDriverOAuthLogin({ config, driver, state, logger }) {
  const key = String(driver || "").toLowerCase();
  if (!SUPPORTED_OAUTH_DRIVERS.has(key)) {
    throw new Error(`Web Console login supports: claude, cursor, devin (got "${driver}").`);
  }

  // Cancel any previous session for this driver before starting a fresh one
  cancelDriverOAuthLogin(key);

  const authVolume = config.runtime.authVolume || "sigilen-factory-agent-auth";
  const workerImage = config.runtime.workerImage || "sigilen-factory-worker:latest";
  const isDocker = config.runtime.executionMode === "docker";

  let cmd;
  let args;
  let env = { ...process.env };

  if (isDocker) {
    cmd = "docker";
    const baseDockerArgs = [
      "run",
      "--rm",
      "-i",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "-v",
      `${authVolume}:/agent-home`,
      "-e",
      "HOME=/agent-home",
    ];
    if (key === "cursor") {
      args = [
        ...baseDockerArgs,
        "-e",
        "NO_OPEN_BROWSER=1",
        "--entrypoint",
        "agent",
        workerImage,
        "login",
      ];
    } else if (key === "devin") {
      args = [
        ...baseDockerArgs,
        "-e",
        "NO_OPEN_BROWSER=1",
        "--entrypoint",
        "devin",
        workerImage,
        "auth",
        "login",
        "--force-manual-token-flow",
        "--process-model",
        "in-process",
      ];
    } else {
      args = [
        ...baseDockerArgs,
        "-e",
        "BROWSER=echo",
        "--entrypoint",
        "claude",
        workerImage,
        "auth",
        "login",
        "--claudeai",
      ];
    }
  } else {
    if (key === "cursor") {
      cmd = process.env.CURSOR_CLI_BIN || "agent";
      args = ["login"];
      env.NO_OPEN_BROWSER = "1";
    } else if (key === "devin") {
      cmd = process.env.DEVIN_CLI_BIN || "devin";
      args = ["auth", "login", "--force-manual-token-flow", "--process-model", "in-process"];
      env.NO_OPEN_BROWSER = "1";
    } else {
      cmd = process.env.CLAUDE_CLI_BIN || "claude";
      args = ["auth", "login", "--claudeai"];
      env.BROWSER = "echo";
    }
  }

  const session = {
    driver: key,
    status: "starting",
    authUrl: null,
    needsCode: key === "claude" || key === "devin",
    startedAt: new Date().toISOString(),
    completedAt: null,
    error: null,
    hint:
      key === "cursor"
        ? "Open the Cursor link and click Approve — the token saves automatically."
        : key === "devin"
          ? "Open the Devin link, sign in, copy the code, and paste it below. The CLI stores the session in the factory auth volume."
          : "Open the Claude link, sign in, copy the one-time code, and paste it below.",
    child: null,
    timer: null,
    outputTail: "",
  };

  activeSessions.set(key, session);

  let resolveUrlReady;
  const urlReadyPromise = new Promise((resolve) => {
    resolveUrlReady = resolve;
  });

  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  session.child = child;

  const onData = (chunk) => {
    const text = chunk.toString("utf8");
    session.outputTail = `${session.outputTail}${text}`.slice(-2000);
    if (!session.authUrl) {
      const found = extractOAuthUrl(session.outputTail);
      if (found) {
        session.authUrl = found;
        session.status = session.needsCode ? "waiting_for_code" : "waiting_for_approval";
        resolveUrlReady?.();
      }
    }
  };

  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);

  child.on("error", (err) => {
    session.status = "failed";
    session.error = err.message || String(err);
    session.completedAt = new Date().toISOString();
    resolveUrlReady?.();
  });

  child.on("close", (code) => {
    if (session.timer) clearTimeout(session.timer);
    session.completedAt = new Date().toISOString();
    if (code === 0) {
      session.status = "completed";
      session.error = null;
      try {
        if (typeof state?.clearDriverCooldowns === "function") {
          state.clearDriverCooldowns([key]);
        } else {
          state?.clearCooldown?.(key);
        }
      } catch {
        // Non-fatal
      }
      logger?.info("driver_oauth_renewed", { driver: key });
    } else if (session.status !== "failed") {
      session.status = "failed";
      const cleanTail = session.outputTail
        .replace(/\x1B\[[0-9;]*[A-Za-z]/g, "")
        .trim()
        .slice(-300);
      session.error = cleanTail || `OAuth login exited with code ${code}`;
      logger?.warn("driver_oauth_failed", { driver: key, code });
    }
    resolveUrlReady?.();
  });

  session.timer = setTimeout(() => {
    if (session.status !== "completed" && session.status !== "failed") {
      session.status = "failed";
      session.error = "OAuth login timed out after 5 minutes. Start a new session to try again.";
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
  }, SESSION_TIMEOUT_MS);

  logger?.info("driver_oauth_start", { driver: key });

  // Wait up to 8s for the CLI to print the OAuth URL before returning initial response
  await Promise.race([
    urlReadyPromise,
    new Promise((resolve) => setTimeout(resolve, 8000)),
  ]);

  return serializeSession(session);
}

/**
 * Submit a one-time OAuth code (e.g. Claude Code's callback code) into the running login container.
 */
export function submitDriverOAuthCode({ driver, code, logger }) {
  const key = String(driver || "").toLowerCase();
  const session = activeSessions.get(key);
  if (!session || !session.child || session.child.killed) {
    throw new Error(`No active OAuth login session for "${key}". Click Renew OAuth first.`);
  }
  const trimmed = String(code || "").trim();
  if (!trimmed) {
    throw new Error("Paste the OAuth code from your browser first.");
  }
  session.status = "completing";
  session.child.stdin?.write(`${trimmed}\n`);
  logger?.info("driver_oauth_code_submitted", { driver: key });
  return serializeSession(session);
}

