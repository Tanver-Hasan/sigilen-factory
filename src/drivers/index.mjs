import { buildClaudeInvocation } from "./claude.mjs";
import { buildCursorInvocation } from "./cursor.mjs";
import { runInSandbox } from "./sandbox.mjs";

const RATE_LIMIT_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage limit reached/i,
  /5[- ]hour limit/i,
  /weekly limit/i,
  /quota exceeded/i,
  /too many requests/i,
  /\b429\b/,
  /overloaded_error/i,
  /try again (?:at|in|after)/i,
];

export function isRateLimitError(result) {
  if (!result || result.code === 0) return false;
  const combined = `${result.stderr || ""}\n${result.stdout || ""}`;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(combined));
}

export function buildDriverInvocation(driverName, params) {
  if (driverName === "claude") return buildClaudeInvocation(params);
  if (driverName === "cursor") return buildCursorInvocation(params);
  throw new Error(`Unsupported driver "${driverName}". Expected "claude" or "cursor".`);
}

/**
 * Invoke an agent role (implementer, fixer, verifier, review-shepherd) with automatic
 * subscription rate-limit detection and transparent failover between Claude and Cursor.
 */
export async function invokeAgent({
  config,
  state,
  logger,
  role,
  tier = "standard",
  prompt,
  worktreePath,
  baseRepoPath,
  readOnly = false,
  sandboxRunner = runInSandbox,
}) {
  const isVerifier = role === "verifier";
  const primary = isVerifier ? config.runtime.verifierDriver : config.runtime.implementerDriver;
  const failover = isVerifier
    ? config.runtime.verifierFailover
    : config.runtime.implementerFailover;

  const candidates = [primary, failover].filter(
    (name, idx, arr) => Boolean(name) && arr.indexOf(name) === idx
  );

  let rateLimitedAll = true;
  let lastResult = null;

  for (const driverName of candidates) {
    if (state?.isDriverCoolingDown(driverName)) {
      const remainingMin = Math.ceil(state.getDriverCooldownRemainingMs(driverName) / 60_000);
      logger?.warn("driver_cooling_down_skip", { driver: driverName, role, remainingMin });
      continue;
    }

    const model = config.runtime.models[driverName]?.[tier] ?? null;
    const inv = buildDriverInvocation(driverName, { prompt, model, readOnly });

    logger?.info("agent_invoke_start", {
      driver: driverName,
      role,
      tier,
      model,
      readOnly,
      mode: config.runtime.executionMode,
    });

    const result = await sandboxRunner({
      runtime: config.runtime,
      worktreePath,
      baseRepoPath,
      command: inv.command,
      args: inv.args,
      stdin: inv.stdin,
      readOnly,
      timeoutMs: config.budgets.stepTimeoutMin * 60 * 1000,
    });

    lastResult = { ...result, driver: driverName, model };

    if (result.code === 0) {
      logger?.info("agent_invoke_complete", {
        driver: driverName,
        role,
        durationMs: result.durationMs,
      });
      return { ok: true, rateLimited: false, ...lastResult };
    }

    if (isRateLimitError(result)) {
      const cooldownMs = config.budgets.rateLimitCooldownMin * 60 * 1000;
      const until = new Date(Date.now() + cooldownMs).toISOString();
      state?.setDriverCooldown(driverName, until, "subscription_rate_limit");
      logger?.warn("driver_rate_limited_failover", {
        driver: driverName,
        role,
        cooldownUntil: until,
      });
      continue;
    }

    rateLimitedAll = false;
    logger?.error("agent_invoke_failed", {
      driver: driverName,
      role,
      code: result.code,
      timedOut: result.timedOut,
    });
    return { ok: false, rateLimited: false, ...lastResult };
  }

  return {
    ok: false,
    rateLimited: rateLimitedAll,
    ...(lastResult ?? { code: 429, stdout: "", stderr: "All drivers are cooling down" }),
  };
}
