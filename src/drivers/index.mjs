import { buildAntigravityInvocation } from "./antigravity.mjs";
import { buildClaudeInvocation } from "./claude.mjs";
import { buildCursorInvocation } from "./cursor.mjs";
import { buildDevinInvocation } from "./devin.mjs";
import { runInSandbox } from "./sandbox.mjs";
import { createWorkerStreamTracker, getLiveAgentsSnapshot } from "./stream-tracker.mjs";

const RATE_LIMIT_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage limit reached/i,
  /5[- ]hour limit/i,
  /weekly limit/i,
  /quota exceeded/i,
  /resource_exhausted/i,
  /too many requests/i,
  /\b429\b/,
  /overloaded_error/i,
  /try again (?:at|in|after)/i,
];

const AUTH_OR_CREDIT_PATTERNS = [
  /credit balance is too low/i,
  /insufficient[_\s-]?quota/i,
  /authentication_error/i,
  /invalid[_\s-]?api[_\s-]?key/i,
  /api[\s_-]?key\s+is\s+invalid/i,
  /invalid x-api-key/i,
  /not logged in/i,
  /please run[^\n]*login/i,
  /unauthorized/i,
  /\b401\b/,
];

export function isRateLimitError(result) {
  if (!result || result.code === 0) return false;
  const combined = `${result.stderr || ""}\n${result.stdout || ""}`;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(combined));
}

export function isAuthOrCreditError(result) {
  if (!result || result.code === 0) return false;
  const combined = `${result.stderr || ""}\n${result.stdout || ""}`;
  return AUTH_OR_CREDIT_PATTERNS.some((re) => re.test(combined));
}

export function isDriverMissingError(result) {
  if (!result || result.code === 0) return false;
  if (result.code === 127) return true;
  const combined = `${result.stderr || ""}\n${result.stdout || ""}`;
  return /exec:\s*\S+:\s*not found|command not found|\bENOENT\b/i.test(combined);
}

function normalizeDriverName(name) {
  const trimmed = String(name || "").trim().toLowerCase();
  if (trimmed === "agy") return "antigravity";
  return trimmed;
}

export function buildDriverInvocation(driverName, params) {
  const normalized = normalizeDriverName(driverName);
  if (normalized === "claude") return buildClaudeInvocation(params);
  if (normalized === "cursor") return buildCursorInvocation(params);
  if (normalized === "antigravity") return buildAntigravityInvocation(params);
  if (normalized === "devin") return buildDevinInvocation(params);
  throw new Error(
    `Unsupported driver "${driverName}". Expected "claude", "cursor", "antigravity", or "devin".`
  );
}

/**
 * Distribute parallel tasks across all currently healthy & available LLM providers.
 * Always checks Claude (opus) first: if Claude is healthy it gets slot 0; if Claude
 * is cooling down or rate-limited, slot 0 immediately falls back to the next healthy
 * provider (antigravity -> cursor -> devin). When 2+ providers are healthy, parallel
 * tasks spread round-robin across them while keeping full failover chains.
 */
export function selectDistributedDrivers({
  config,
  state,
  count = 1,
  role = "implementer",
  activeDriverCounts = null,
}) {
  state?.pruneExpiredCooldowns?.();
  const isVerifier = role === "verifier";
  const primary = isVerifier ? config.runtime.verifierDriver : config.runtime.implementerDriver;
  const failover = isVerifier ? config.runtime.verifierFailover : config.runtime.implementerFailover;

  const ordered = [
    ...String(primary || "").split(","),
    ...String(failover || "").split(","),
  ]
    .map(normalizeDriverName)
    .filter((name, idx, arr) => Boolean(name) && arr.indexOf(name) === idx);

  const unhealthyStatuses = new Set(["auth_error", "rate_limited", "unconfigured", "error"]);
  const healthy = ordered.filter((name) => {
    if (state?.isDriverCoolingDown?.(name)) return false;
    const healthStatus = state?.data?.driverHealth?.[name]?.status;
    if (healthStatus && unhealthyStatuses.has(healthStatus)) return false;
    // Skip devin automatically until configured
    if (name === "devin" && !healthStatus && !process.env.DEVIN_API_KEY) return false;
    return true;
  });

  // If Claude is healthy and in the pool, always prefer it first when ties occur
  const claudeIdx = healthy.indexOf("claude");
  if (!isVerifier && claudeIdx > 0) {
    healthy.splice(claudeIdx, 1);
    healthy.unshift("claude");
  }

  // Track currently active workers AND pipelines (including pipelines in Gate A) so sequential
  // Resume / Run Next clicks distribute evenly across all healthy LLMs.
  const busyCounts = new Map();
  if (activeDriverCounts && typeof activeDriverCounts === "object") {
    for (const [drv, cnt] of Object.entries(activeDriverCounts)) {
      busyCounts.set(normalizeDriverName(drv), Number(cnt) || 0);
    }
  } else {
    const snap = getLiveAgentsSnapshot();
    const countedIssues = new Set();
    for (const w of snap.workers || []) {
      const drv = normalizeDriverName(w.driver);
      if (drv) {
        busyCounts.set(drv, (busyCounts.get(drv) || 0) + 1);
        if (w.issueNumber) countedIssues.add(w.issueNumber);
      }
    }
    for (const p of snap.pipelines || []) {
      if (p.issueNumber && countedIssues.has(p.issueNumber)) continue;
      const drv = normalizeDriverName(p.activeDriver);
      if (drv) busyCounts.set(drv, (busyCounts.get(drv) || 0) + 1);
    }
  }

  const pool = healthy.length > 0 ? healthy : ordered;
  const assignments = [];
  for (let i = 0; i < Math.max(1, count); i++) {
    // Pick the healthy provider with the fewest currently active workers (breaking ties by pool priority: claude first)
    let chosen = pool[0];
    let minLoad = busyCounts.get(chosen) || 0;
    for (const candidate of pool) {
      const load = busyCounts.get(candidate) || 0;
      if (load < minLoad) {
        chosen = candidate;
        minLoad = load;
      }
    }
    busyCounts.set(chosen, minLoad + 1);
    const fallbackChain = ordered
      .filter((d) => {
        if (d === chosen) return false;
        const hs = state?.data?.driverHealth?.[d]?.status;
        if (hs === "unconfigured") return false;
        if (d === "devin" && !process.env.DEVIN_API_KEY && !process.env.DEVIN_CLI_BIN) return false;
        return true;
      })
      .join(",");
    assignments.push({ primary: chosen, failover: fallbackChain });
  }
  return { healthyPool: healthy, assignments };
}

/**
 * Invoke an agent role (implementer, fixer, verifier, review-shepherd) with automatic
 * subscription rate-limit detection and transparent failover across Claude, Cursor,
 * and Google Antigravity Pro.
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
  allowGithubCli = false,
  sandboxRunner = runInSandbox,
  onDriverStart = null,
  signal = null,
}) {
  const isVerifier = role === "verifier";
  const primary = isVerifier ? config.runtime.verifierDriver : config.runtime.implementerDriver;
  const failover = isVerifier
    ? config.runtime.verifierFailover
    : config.runtime.implementerFailover;

  const rawCandidates = [
    ...String(primary || "").split(","),
    ...String(failover || "").split(","),
  ].map(normalizeDriverName);

  const candidates = rawCandidates.filter(
    (name, idx, arr) => Boolean(name) && arr.indexOf(name) === idx
  );

  let rateLimitedAll = true;
  let lastResult = null;

  for (const driverName of candidates) {
    if (
      state?.data?.driverHealth?.[driverName]?.status === "unconfigured" ||
      (driverName === "devin" && !process.env.DEVIN_API_KEY && !process.env.DEVIN_CLI_BIN)
    ) {
      logger?.info("driver_unconfigured_skip", { driver: driverName, role });
      continue;
    }
    if (state?.isDriverCoolingDown(driverName)) {
      const remainingMin = Math.ceil(state.getDriverCooldownRemainingMs(driverName) / 60_000);
      logger?.warn("driver_cooling_down_skip", { driver: driverName, role, remainingMin });
      continue;
    }

    const model = config.runtime.models[driverName]?.[tier] ?? null;
    const useStreamJson = sandboxRunner === runInSandbox;
    const inv = buildDriverInvocation(driverName, {
      prompt,
      model,
      readOnly,
      allowGithubCli,
      streamJson: useStreamJson,
    });

    logger?.info("agent_invoke_start", {
      driver: driverName,
      role,
      tier,
      model,
      readOnly,
      mode: config.runtime.executionMode,
    });
    onDriverStart?.({ driver: driverName, model, role });

    const workerId = `${driverName}-${role}-${Date.now().toString(36)}`;
    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort();
    if (signal) {
      if (signal.aborted) {
        return { ok: false, aborted: true, rateLimited: false, driver: driverName, model, code: 130, stdout: "", stderr: "Aborted by user" };
      }
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    let doomLoopInfo = null;
    const tracker = createWorkerStreamTracker({
      workerId,
      driver: driverName,
      model,
      role,
      readOnly,
      logger,
      onDoomLoop: (info) => {
        doomLoopInfo = info;
        abortController.abort();
      },
    });

    let result;
    try {
      result = await sandboxRunner({
        runtime: config.runtime,
        worktreePath,
        baseRepoPath,
        command: inv.command,
        args: inv.args,
        stdin: inv.stdin,
        readOnly,
        allowGithubCli,
        timeoutMs: config.budgets.stepTimeoutMin * 60 * 1000,
        onStdoutLine: useStreamJson ? tracker.handleLine : null,
        signal: abortController.signal,
      });
    } finally {
      signal?.removeEventListener?.("abort", onExternalAbort);
      tracker.finish(result?.code ?? 1);
    }

    if (signal?.aborted) {
      logger?.info("agent_invoke_aborted", { driver: driverName, role });
      return {
        ok: false,
        aborted: true,
        rateLimited: false,
        driver: driverName,
        model,
        code: result?.code ?? 130,
        stdout: useStreamJson ? tracker.extractFinalText(result?.stdout || "") : (result?.stdout || ""),
        stderr: "Stopped by owner",
      };
    }

    const normalizedStdout = useStreamJson
      ? tracker.extractFinalText(result.stdout)
      : result.stdout;
    lastResult = { ...result, stdout: normalizedStdout, driver: driverName, model };

    if (result.code === 0) {
      logger?.info("agent_invoke_complete", {
        driver: driverName,
        role,
        durationMs: result.durationMs,
      });
      return { ok: true, rateLimited: false, ...lastResult };
    }

    if (doomLoopInfo) {
      logger?.warn("driver_doom_loop_failover", {
        driver: driverName,
        role,
        count: doomLoopInfo.count,
        signature: doomLoopInfo.signature,
      });
      rateLimitedAll = false;
      continue;
    }

    if (isDriverMissingError(result)) {
      const until = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
      state?.setDriverCooldown(driverName, until, "cli_not_installed");
      if (state?.data) {
        if (!state.data.driverHealth) state.data.driverHealth = {};
        state.data.driverHealth[driverName] = {
          ...(state.data.driverHealth[driverName] || {}),
          status: "unconfigured",
          checkedAt: new Date().toISOString(),
          detail: (result.stderr || result.stdout || `${driverName} CLI not found`).trim().slice(0, 220),
        };
        state.save();
      }
      logger?.warn("driver_missing_cli_failover", { driver: driverName, role, code: result.code });
      continue;
    }

    if (isRateLimitError(result) || isAuthOrCreditError(result)) {
      const isLimit = isRateLimitError(result);
      const reason = isLimit ? "subscription_rate_limit" : "auth_or_credit_error";
      const combinedErr = `${result.stderr || ""}\n${result.stdout || ""}`;
      const isWeeklyCap = /weekly\s+limit/i.test(combinedErr);
      const cooldownMin = isWeeklyCap
        ? Math.max(config.budgets.rateLimitCooldownMin, 360)
        : config.budgets.rateLimitCooldownMin;
      const cooldownMs = cooldownMin * 60 * 1000;
      const until = new Date(Date.now() + cooldownMs).toISOString();
      state?.setDriverCooldown(driverName, until, reason);
      if (state?.data) {
        if (!state.data.driverHealth) state.data.driverHealth = {};
        state.data.driverHealth[driverName] = {
          ...(state.data.driverHealth[driverName] || {}),
          status: isLimit ? "rate_limited" : "auth_error",
          cooldownUntil: until,
          checkedAt: new Date().toISOString(),
          detail: combinedErr.trim().slice(0, 220),
        };
        state.save();
      }
      logger?.warn("driver_failover", {
        driver: driverName,
        role,
        reason,
        weeklyCap: isWeeklyCap,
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

/**
 * Proactively probe all configured subscriptions (claude, antigravity, cursor) with a tiny
 * read-only prompt to discover which ones currently have valid auth & quota.
 */
export async function probeDrivers({
  config,
  state,
  logger,
  worktreePath,
  baseRepoPath,
  drivers = ["claude", "antigravity", "cursor", "devin"],
  sandboxRunner = runInSandbox,
}) {
  const checkedAt = new Date().toISOString();
  const results = {};

  await Promise.all(
    drivers.map(async (driverName) => {
      if (driverName === "devin" && !process.env.DEVIN_API_KEY && !process.env.DEVIN_CLI_BIN) {
        results[driverName] = {
          status: "unconfigured",
          model: config.runtime.models[driverName]?.fast ?? "default",
          durationMs: 0,
          checkedAt,
          detail: "Set DEVIN_API_KEY in .env (or install Devin CLI) to enable Devin",
        };
        return;
      }
      const model = config.runtime.models[driverName]?.fast ?? null;
      const inv = buildDriverInvocation(driverName, {
        prompt: "Reply with the single word OK.",
        model,
        readOnly: true,
        streamJson: false,
      });

      const res = await sandboxRunner({
        runtime: config.runtime,
        worktreePath,
        baseRepoPath,
        command: inv.command,
        args: inv.args,
        stdin: inv.stdin,
        readOnly: true,
        timeoutMs: 35_000,
      });

      if (res.code === 0) {
        if (state?.data?.driverCooldowns?.[driverName]) {
          delete state.data.driverCooldowns[driverName];
          state.save();
        }
        results[driverName] = {
          status: "healthy",
          model,
          durationMs: res.durationMs,
          checkedAt,
          detail: "Valid auth & quota",
        };
      } else if (isRateLimitError(res)) {
        const cooldownMs = config.budgets.rateLimitCooldownMin * 60 * 1000;
        const until = new Date(Date.now() + cooldownMs).toISOString();
        state?.setDriverCooldown(driverName, until, "subscription_rate_limit");
        results[driverName] = {
          status: "rate_limited",
          model,
          durationMs: res.durationMs,
          checkedAt,
          cooldownUntil: until,
          detail: (res.stderr || res.stdout || "Rate limit reached").trim().slice(0, 220),
        };
      } else if (isAuthOrCreditError(res)) {
        const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        state?.setDriverCooldown(driverName, until, "auth_or_credit_error");
        results[driverName] = {
          status: "auth_error",
          model,
          durationMs: res.durationMs,
          checkedAt,
          cooldownUntil: until,
          detail: (res.stderr || res.stdout || "Auth or credit error").trim().slice(0, 220),
        };
      } else {
        results[driverName] = {
          status: "error",
          model,
          durationMs: res.durationMs,
          checkedAt,
          detail: (res.stderr || res.stdout || `Exit code ${res.code}`).trim().slice(0, 220),
        };
      }
    })
  );

  if (state?.data) {
    state.data.driverHealth = results;
    state.save();
  }
  logger?.info("driver_probe_complete", {
    summary: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])),
  });
  return results;
}
