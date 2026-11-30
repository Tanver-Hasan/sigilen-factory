import { isPaused, pausedError } from "../pause.mjs";
import { saveAgentOutput } from "../logger.mjs";
import { extractPapercuts, recordPapercuts } from "../papercuts.mjs";
import { runCmd as runGitCmd } from "../exec.mjs";
import { extractFinalJson } from "../gates.mjs";

// CLI login failures only — never bare "unauthorized" (prompts/code say "unauthorized changes").
const AUTH_FAILURE = /not logged in|please (?:log ?in|sign in)|please run[^\n]{0,80}(?:log ?in|login)|login required|authentication (?:required|failed)|authentication_error|invalid(?:\s+|[_-])api(?:\s+|[_-])key|invalid x-api-key|session expired/i;
import { recordAgentRun, saveTranscript, transcriptsDir } from "../evals.mjs";
import { buildAntigravityInvocation } from "./antigravity.mjs";
import { buildClaudeInvocation } from "./claude.mjs";
import { buildCursorInvocation } from "./cursor.mjs";
import { buildDevinInvocation } from "./devin.mjs";
import { buildCodexInvocation } from "./codex.mjs";
import { buildGeminiInvocation } from "./gemini.mjs";
import { assessDevinQuota, devinQuotaDetail, readDevinQuota } from "./devin-quota.mjs";
import { quotaCooldownUntil } from "./quota-reset.mjs";
import { runInSandbox } from "./sandbox.mjs";
import { createWorkerStreamTracker, getLiveAgentsSnapshot, updateIssuePipeline } from "./stream-tracker.mjs";

const RATE_LIMIT_PATTERNS = [
  /rate[\s_-]?limit/i,
  /usage limit/i,
  /individual quota/i,
  /5[- ]hour limit/i,
  /weekly limit/i,
  /quota exceeded/i,
  /quota[_\s-]?exhausted/i,
  /usage quota has been exhausted/i,
  /resource_exhausted/i,
  /too many requests/i,
  /\b429\b/,
  /overloaded_error/i,
  /try again (?:at|in|after)/i,
  // Newer and provider-specific wording (Claude, Gemini/Antigravity, Cursor, Devin):
  /hit your (?:usage )?limit/i,
  /\blimit reached\b/i,
  /exhausted (?:your|the) (?:daily |weekly |monthly )?quota/i,
  /(?:daily|monthly) (?:usage )?(?:limit|quota)/i,
  /out of (?:credits|acus?)\b/i,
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
  // Avoid bare "unauthorized" — verifier prompts and threat-model text use that word.
  /unauthorized(?::|\s+(?:request|access|user|client)|\s*\(|$)/i,
  /\b401\b/,
];

/**
 * Mid-stream auth abort must ignore prompt/assistant/tool JSON — those often quote
 * "unauthorized" from verifier.md / AGENTS.md and were killing healthy Cursor runs.
 * @param {string} line
 */
export function streamLineIsCliAuthFailure(line) {
  const raw = String(line || "");
  if (!raw.trim()) return false;
  let evt;
  try {
    evt = JSON.parse(raw);
  } catch {
    return AUTH_FAILURE.test(raw);
  }
  if (!evt || typeof evt !== "object") return AUTH_FAILURE.test(raw);
  const type = String(evt.type || evt.event || "").toLowerCase();
  // Content / progress / tool I/O: never treat as CLI auth loss.
  if (
    type === "user" ||
    type === "assistant" ||
    type === "thinking" ||
    type === "tool_call" ||
    type === "tool_result" ||
    type === "step_update" ||
    type === "rate_limit_event"
  ) {
    return false;
  }
  if (type === "system" && !/error|auth|login/i.test(String(evt.subtype || evt.message || ""))) {
    return false;
  }
  // A result that is not an error carries the agent's final answer. That is prose about the task: "gh is not
  // logged in to any GitHub hosts" in a fixer's summary once benched Claude for an hour and discarded the run.
  if (type === "result" && evt.is_error !== true && !/^error/i.test(String(evt.subtype || ""))) return false;
  const isErrorish =
    type === "error" ||
    type === "result" ||
    evt.is_error === true ||
    (type === "system" && /error|auth|login/i.test(String(evt.subtype || evt.message || "")));
  if (!isErrorish) return false;
  const hay = [
    evt.result,
    evt.error,
    evt.message,
    evt.subtype,
    typeof evt.error === "object" ? JSON.stringify(evt.error) : "",
  ]
    .filter(Boolean)
    .join("\n");
  return AUTH_FAILURE.test(hay) || AUTH_FAILURE.test(raw.slice(0, 800));
}

/**
 * The CLI's own error output only: stderr (which carries an error result event) and, for plain-text output, its
 * last few lines. Never the model's answer: it can discuss rate limits, quotas or "401 Unauthorized" (VerifyX has
 * many such issues), which must not put a healthy CLI on a cooldown.
 */
export function cliErrorText(result) {
  const out = String(result?.stdout || "");
  const plainTail = /^\s*[{[]/.test(out) ? "" : out.slice(-300);
  return `${result?.stderr || ""}\n${plainTail}`;
}

export function isRateLimitError(result) {
  if (!result || result.code === 0) return false;
  return RATE_LIMIT_PATTERNS.some((re) => re.test(cliErrorText(result)));
}

export function isAuthOrCreditError(result) {
  if (!result || result.code === 0) return false;
  const combined = cliErrorText(result);
  return AUTH_OR_CREDIT_PATTERNS.some((re) => re.test(combined));
}

/**
 * A run that used all its turns was working, not failing: it can go on in the same session.
 * @param {{ signals?: any, result?: any, driver?: string, sessionId?: string | null, done?: number, max?: number }} input
 */
export function shouldContinueAfterTurnCap({ signals = {}, result = {}, driver = "", sessionId = null, done = 0, max = turnCapContinues() }) {
  if (driver !== "claude" || !sessionId || done >= max) return false;
  if (signals?.apiError?.subtype === "error_max_turns") return true;
  return result?.code !== 0 && /error_max_turns|reached max(?:imum number of)? turns/i.test(cliErrorText(result));
}

function turnCapContinues(env = process.env) {
  const n = Number.parseInt(env.FACTORY_TURN_CAP_CONTINUES ?? "3", 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

let factoryStopping = false;
/** Called once when the factory starts shutting down: agent containers are about to be removed under their runs. */
export function markFactoryStopping() {
  factoryStopping = true;
}
export function isFactoryStopping() {
  return factoryStopping;
}

export function isDriverMissingError(result) {
  if (!result || result.code === 0) return false;
  if (result.code === 127) return true;
  // Only the CLI's own error text counts. A run that got as far as streaming events ran, whatever
  // its tools printed: "ss: command not found" in a tool result once paused Claude for six hours.
  return /exec:\s*\S+:\s*not found|command not found|\bENOENT\b/i.test(`${cliErrorText(result)}\n${result.error || ""}`);
}

/**
 * Every CLI the factory may use: the four built in, plus Codex and Gemini once signed in and listed in
 * FACTORY_EXTRA_DRIVERS (e.g. "codex,gemini"), so a CLI that is not set up is never tried.
 */
export function knownDrivers(env = process.env) {
  const extra = String(env.FACTORY_EXTRA_DRIVERS || "").split(",").map((d) => normalizeDriverName(d)).filter((d) => d === "codex" || d === "gemini");
  return [...new Set(["claude", "antigravity", "cursor", "devin", ...extra])];
}

function normalizeDriverName(name) {
  const trimmed = String(name || "").trim().toLowerCase();
  if (trimmed === "agy") return "antigravity";
  if (trimmed === "openai" || trimmed === "codex-cli") return "codex";
  if (trimmed === "gemini-cli") return "gemini";
  return trimmed;
}

export function buildDriverInvocation(driverName, params) {
  const normalized = normalizeDriverName(driverName);
  if (normalized === "claude") return buildClaudeInvocation(params);
  if (normalized === "cursor") return buildCursorInvocation(params);
  if (normalized === "antigravity") return buildAntigravityInvocation(params);
  if (normalized === "devin") return buildDevinInvocation(params);
  if (normalized === "codex") return buildCodexInvocation(params);
  if (normalized === "gemini") return buildGeminiInvocation(params);
  throw new Error(
    `Unsupported driver "${driverName}". Expected "claude", "cursor", "antigravity", "devin", "codex", or "gemini".`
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
  evalScorecards = null,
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
    // Rate-limited / auth_error stay out until a probe or successful run marks them healthy.
    // (Previously rate_limited was allowed back after a short cooldown, which re-claimed work
    // every few seconds, paused again, and interrupted the live pipeline.)
    if (healthStatus && unhealthyStatuses.has(healthStatus)) return false;
    // Devin joins the pool only after a CLI login probe marks it healthy.
    if (name === "devin" && healthStatus !== "healthy") return false;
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

  // Optional eval-driven tie-breaker: map driver -> empirical score (shipRate*0.6 + firstPass*0.4)
  // only when a driver has >= 2 recorded runs so cold-start drivers aren't penalized.
  const driverEvalScore = new Map();
  const driverEvalRuns = new Map();
  if (Array.isArray(evalScorecards)) {
    for (const card of evalScorecards) {
      const drv = normalizeDriverName(card?.driver);
      if (!drv || (card?.runs || 0) < 2) continue;
      const ship = Number(card.shipRatePct ?? card.firstPassRatePct ?? 0);
      const fp = Number(card.firstPassRatePct ?? 0);
      const score = ship * 0.6 + fp * 0.4;
      if (!driverEvalScore.has(drv) || score > driverEvalScore.get(drv)) {
        driverEvalScore.set(drv, score);
        driverEvalRuns.set(drv, card.runs || 0);
      }
    }
  }

  // Eval routing: with enough runs to judge, a driver scoring far below the best is not picked as primary
  // (it stays in the failover chain). FACTORY_EVAL_ROUTING=false turns this off.
  const minRuns = Number(process.env.FACTORY_EVAL_ROUTING_MIN_RUNS) || 8;
  const judged = [...driverEvalScore].filter(([d]) => (driverEvalRuns.get(d) || 0) >= minRuns);
  const bestJudged = judged.length ? Math.max(...judged.map(([, sc]) => sc)) : null;
  const clearlyWorse = new Set(
    process.env.FACTORY_EVAL_ROUTING === "false" || bestJudged === null ? [] : judged.filter(([, sc]) => sc <= bestJudged - 25).map(([d]) => d)
  );
  // Empty healthy pool: do not fall back to cooled-down / rate-limited CLIs (that caused claim→pause thrash).
  if (healthy.length === 0) {
    return { healthyPool: [], assignments: [] };
  }
  // Quality floor (as in rankDriversByEvidence): a CLI that ships under FACTORY_MIN_SHIP_RATE (20%) over at least
  // FACTORY_MIN_SHIP_RUNS (15) runs is not picked as primary while another healthy CLI is available, even when it is
  // the only one with a record. It stays in the failover chain.
  const floorPct = Number(process.env.FACTORY_MIN_SHIP_RATE ?? 0.2) * 100;
  const floorRuns = Number(process.env.FACTORY_MIN_SHIP_RUNS) || 15;
  if (process.env.FACTORY_EVAL_ROUTING !== "false" && Array.isArray(evalScorecards)) {
    const byDriver = new Map();
    for (const card of evalScorecards) {
      const drv = normalizeDriverName(card?.driver);
      if (!drv) continue;
      const cur = byDriver.get(drv) || { runs: 0, shipped: 0 };
      const runs = Number(card.runs) || 0;
      byDriver.set(drv, { runs: cur.runs + runs, shipped: cur.shipped + (Number(card.shipped) || (runs * (Number(card.shipRatePct) || 0)) / 100) });
    }
    for (const [drv, t] of byDriver) if (t.runs >= floorRuns && (t.shipped / t.runs) * 100 < floorPct) clearlyWorse.add(drv);
  }
  const basePool = healthy;
  const pool = basePool.filter((d) => !clearlyWorse.has(d)).length > 0 ? basePool.filter((d) => !clearlyWorse.has(d)) : basePool;
  const assignments = [];
  for (let i = 0; i < Math.max(1, count); i++) {
    // Pick the healthy provider with the fewest currently active workers;
    // break load ties by empirical eval score (if available), then pool priority.
    let chosen = pool[0];
    let minLoad = busyCounts.get(chosen) || 0;
    // The score only breaks a tie between two CLIs that both have a record. A CLI with no record yet keeps its
    // configured place: ranking it below every tried CLI meant the configured primary was never given a run.
    let bestScore = driverEvalScore.get(chosen);
    for (const candidate of pool) {
      const load = busyCounts.get(candidate) || 0;
      const score = driverEvalScore.get(candidate);
      if (load < minLoad || (load === minLoad && score !== undefined && bestScore !== undefined && score > bestScore)) {
        chosen = candidate;
        minLoad = load;
        bestScore = score;
      }
    }
    busyCounts.set(chosen, minLoad + 1);
    const fallbackChain = [...ordered]
      .sort((a, b) => (driverEvalScore.has(a) && driverEvalScore.has(b) ? driverEvalScore.get(b) - driverEvalScore.get(a) : 0))
      .filter((d) => {
        if (d === chosen) return false;
        const hs = state?.data?.driverHealth?.[d]?.status;
        if (hs === "unconfigured") return false;
        if (d === "devin" && hs !== "healthy") return false;
        return true;
      })
      .join(",");
    assignments.push({ primary: chosen, failover: fallbackChain });
  }
  return { healthyPool: healthy, assignments };
}

/** Earliest `driverCooldowns.*.until` across the implementer chain (ms), or null if none. */
export function earliestImplementerReadyAt(config, state, nowMs = Date.now()) {
  state?.pruneExpiredCooldowns?.(nowMs);
  const names = [
    ...String(config?.runtime?.implementerDriver || "").split(","),
    ...String(config?.runtime?.implementerFailover || "").split(","),
  ]
    .map(normalizeDriverName)
    .filter((name, idx, arr) => Boolean(name) && arr.indexOf(name) === idx);
  let soonest = null;
  for (const name of names) {
    const until = state?.data?.driverCooldowns?.[name]?.until;
    const ms = until ? Date.parse(until) : NaN;
    if (!Number.isFinite(ms) || ms <= nowMs) continue;
    if (soonest === null || ms < soonest) soonest = ms;
  }
  return soonest;
}

/**
 * Invoke an agent role (implementer, fixer, verifier, review-shepherd) with automatic
 * subscription rate-limit detection and transparent failover across Claude, Cursor,
 * and Google Antigravity Pro.
 */
/** Runs an agent and keeps the tail of its output on the state volume (for debugging loops, failures, bad answers). */
export async function invokeAgent(params) {
  const res = await invokeAgentInner(params);
  try {
    const issue = params?.logger?.fields?.issue;
    if (issue !== undefined && issue !== null && res) {
      const file = saveAgentOutput({ issue, role: params.role, driver: res.driver, stdout: res.stdout, stderr: res.stderr, code: res.code, stopDetail: res.stopDetail || "" });
      if (file) params.logger?.debug?.("agent_output_saved", { role: params.role, driver: res.driver, file });
      // Papercuts: problems with the factory itself that the agent reported in its final JSON.
      const cuts = res.ok ? extractPapercuts(extractFinalJson(res.stdout)) : [];
      if (cuts.length > 0 && params.config?.runtime?.stateFile) {
        recordPapercuts(params.config.runtime.stateFile, { repo: params.logger?.fields?.repo || "", issue, role: params.role, driver: res.driver, papercuts: cuts });
        params.logger?.warn?.("agent_papercuts", { role: params.role, driver: res.driver, papercuts: cuts.map((c) => `${c.kind}: ${c.detail}`.slice(0, 160)) });
      }
    }
  } catch {
    // never fatal
  }
  return res;
}

async function invokeAgentInner(params) {
  const {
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
    resumeSessionId = null,
  } = params;
  // Paused by the owner: no agent starts for pipeline work (a chat with the planner has no issue and still runs).
  const pauseApplies = logger?.fields?.issue !== undefined && logger?.fields?.issue !== null;
  if (pauseApplies && isPaused(config?.runtime?.stateFile)) throw pausedError();
  const isVerifier = role === "verifier";
  const primary = isVerifier ? config.runtime.verifierDriver : config.runtime.implementerDriver;
  const failover = isVerifier
    ? config.runtime.verifierFailover
    : config.runtime.implementerFailover;

  // Helper tasks (summaries, suggestions, decision reading) may pass their own order: any configured CLI will do.
  const rawCandidates = (
    Array.isArray(params.driverOrder) && params.driverOrder.length
      ? params.driverOrder
      : [...String(primary || "").split(","), ...String(failover || "").split(",")]
  ).map(normalizeDriverName);

  const unique = rawCandidates.filter((name, idx, arr) => Boolean(name) && arr.indexOf(name) === idx);
  // CLIs known to be unhealthy (failed login, errors, missing) go last: a healthy CLI gets the work first instead
  // of waiting behind one that hangs at a login prompt until a timeout.
  const isUnhealthy = (d) => ["auth_error", "error", "cli_missing"].includes(state?.data?.driverHealth?.[d]?.status);
  const candidates = [...unique.filter((d) => !isUnhealthy(d)), ...unique.filter(isUnhealthy)];
  if (candidates.join() !== unique.join()) logger?.info?.("driver_unhealthy_last", { role, order: candidates.join(","), unhealthy: unique.filter(isUnhealthy).join(",") });

  let rateLimitedAll = true;
  let lastResult = null;
  // When a run is stopped (loop, stuck, silent, safety limit), the next CLI continues from the partial work.
  let continuationNote = "";
  let firstFailure = null;

  for (const driverName of candidates) {
    if (state?.data?.driverHealth?.[driverName]?.status === "unconfigured") {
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
    const resumeForDriver = driverName === "claude" ? resumeSessionId : null;
    const taskPrompt = resumeForDriver ? prompt : (params.freshPrompt ?? prompt);
    const inv = buildDriverInvocation(driverName, {
      prompt: continuationNote ? `${taskPrompt}\n\n${continuationNote}` : taskPrompt,
      model,
      readOnly,
      allowGithubCli,
      streamJson: useStreamJson,
      resumeSessionId: resumeForDriver,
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
    // Keep the issue's pipeline card on the model actually running (also after a failover),
    // whichever role started it.
    if (logger?.fields?.repo && logger?.fields?.issue) {
      updateIssuePipeline(logger.fields.repo, logger.fields.issue, { activeDriver: driverName, activeModel: model || "default" });
    }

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
    let idleTimedOut = false;
    const idleTimeoutSec = Math.max(
      60,
      Number.parseInt(process.env.FACTORY_WORKER_IDLE_TIMEOUT_SEC || "600", 10) || 600
    );
    const idleTimeoutMs = idleTimeoutSec * 1000;
    let idleTimer = null;
    // Progress monitor instead of a work timer: the agent keeps going while it produces new activity
    // (new output or tool calls) or changes the worktree; it is stopped only when looping, silent, or with
    // no progress for FACTORY_AGENT_NO_PROGRESS_MIN minutes (default 20).
    const noProgressMs = Math.max(5, Number.parseInt(process.env.FACTORY_AGENT_NO_PROGRESS_MIN || "20", 10) || 20) * 60_000;
    let stopReason = "";
    let lastProgressAt = Date.now();
    let lastTreeSig = "";
    // Until the worker container has a slot the agent has not started: time spent queued is not silence. An agent
    // that waited more than ten minutes for a slot used to be stopped as "silent" and failed over.
    let waitingForSlot = sandboxRunner === runInSandbox;
    let sessionReported = false;
    const seenSignals = new Set();
    const noteProgressLine = (line) => {
      if (/"type"\s*:\s*"thinking"/.test(line)) return;
      const sig = line.length > 400 ? `${line.slice(0, 200)}~${line.length}` : line;
      if (seenSignals.has(sig)) return;
      if (seenSignals.size > 5000) seenSignals.clear();
      seenSignals.add(sig);
      lastProgressAt = Date.now();
    };
    const progressTimer = setInterval(async () => {
      if (waitingForSlot) {
        lastProgressAt = Date.now();
        return;
      }
      if (!readOnly && worktreePath) {
        const st = await runGitCmd("git", ["-C", worktreePath, "status", "--porcelain"], { timeoutMs: 15_000 }).catch(() => null);
        const diff = st ? await runGitCmd("git", ["-C", worktreePath, "diff", "--shortstat"], { timeoutMs: 15_000 }).catch(() => null) : null;
        const sig = `${st?.stdout || ""}|${diff?.stdout || ""}`;
        if (st && sig !== lastTreeSig) {
          lastTreeSig = sig;
          lastProgressAt = Date.now();
        }
      }
      if (Date.now() - lastProgressAt > noProgressMs) {
        stopReason ||= "no_progress";
        logger?.warn("worker_no_progress", { driver: driverName, role, workerId, minutes: Math.round(noProgressMs / 60_000) });
        abortController.abort();
      }
    }, 2 * 60_000);
    progressTimer.unref?.();
    const resetIdleTimer = () => {
      if (!useStreamJson) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        stopReason ||= "silent";
        logger?.warn("worker_idle_timeout", {
          driver: driverName,
          role,
          workerId,
          idleTimeoutSec,
        });
        abortController.abort();
      }, idleTimeoutMs);
      idleTimer.unref?.();
    };

    const capturedLines = [];
    const tracker = createWorkerStreamTracker({
      workerId,
      driver: driverName,
      model,
      role,
      readOnly,
      logger,
      onDoomLoop: (info) => {
        doomLoopInfo = info;
        stopReason ||= "loop";
        abortController.abort();
      },
    });

    // No work timer: only a high safety ceiling against runaway subscription use (0 = none). Loops and stuck
    // runs are stopped by the progress monitor above.
    const isShortRole = role === "fixer" || role === "verifier";
    const ceilingMin = Number.parseInt(isShortRole ? (process.env.FACTORY_AGENT_MAX_MIN_SHORT ?? "120") : (process.env.FACTORY_AGENT_MAX_MIN ?? "240"), 10);
    const stepTimeoutMs = (ceilingMin > 0 ? ceilingMin : 24 * 60) * 60 * 1000;

    let result;
    if (!waitingForSlot) resetIdleTimer();
    try {
      result = await sandboxRunner({
        onSlotAcquired: () => {
          waitingForSlot = false;
          lastProgressAt = Date.now();
          resetIdleTimer();
        },
        runtime: config.runtime,
        worktreePath,
        baseRepoPath,
        command: inv.command,
        args: inv.args,
        stdin: inv.stdin,
        readOnly,
        allowGithubCli,
        // Opt-in: an implementer or fixer run survives a restart of the factory and is re-attached afterwards.
        survivable: process.env.FACTORY_SURVIVABLE_AGENTS === "true" && !readOnly && (role === "implementer" || role === "fixer") ? { key: role } : null,
        timeoutMs: stepTimeoutMs,
        onStdoutLine: useStreamJson
          ? (line) => {
              // Ignore thinking-delta heartbeats so a stalled "thinking" stream still
              // trips the 3-min idle watchdog and auto-fails over to a healthy driver.
              if (!/"type"\s*:\s*"thinking"/.test(line)) {
                resetIdleTimer();
              }
              noteProgressLine(line);
              if (!stopReason && streamLineIsCliAuthFailure(line)) {
                stopReason = "auth";
                logger?.warn?.("driver_auth_failure", { driver: driverName, role, evidence: String(line).replace(/\s+/g, " ").slice(0, 240) });
                abortController.abort();
              }
              tracker.handleLine(line);
              if (!sessionReported && params.onSessionId) {
                const sid = tracker.getSessionId();
                if (sid) {
                  sessionReported = true;
                  try {
                    params.onSessionId({ id: sid, driver: driverName });
                  } catch {
                    // reporting the session must never stop the run
                  }
                }
              }
              if (capturedLines.length < 20_000) capturedLines.push(line);
            }
          : null,
        signal: abortController.signal,
      });
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      clearInterval(progressTimer);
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

    // The CLI's own verdict beats its exit code: an error turn that exits 0 is not a success,
    // and a rejected rate_limit_event is a hit limit (with the real reset time).
    const signals = useStreamJson ? tracker.getRunSignals() : {};
    if (signals.rateLimitRejected && (result.code !== 0 || signals.resultError)) {
      result = { ...result, code: result.code || 1, stderr: `${result.stderr || ""}\nusage limit reached (rate_limit_event rejected)`.trim() };
    } else if (signals.resultError) {
      result = { ...result, code: result.code || 1, stderr: `${result.stderr || ""}\n${signals.resultError}`.trim() };
    }
    const structuredResetIso = signals.rateLimitRejected?.resetsAt ? new Date(signals.rateLimitRejected.resetsAt * 1000).toISOString() : null;

    const normalizedStdout = useStreamJson
      ? tracker.extractFinalText(result.stdout)
      : result.stdout;
    if (result.timedOut) stopReason ||= "ceiling";
    const usageWarning = tracker.getRunSignals?.().rateLimitWarning;
    if (usageWarning && state?.data) {
      const until = usageWarning.resetsAt ? new Date(usageWarning.resetsAt * (usageWarning.resetsAt < 1e12 ? 1000 : 1)).toISOString() : new Date(Date.now() + 3_600_000).toISOString();
      state.data.driverHealth ||= {};
      state.data.driverHealth[driverName] = { ...(state.data.driverHealth[driverName] || {}), nearLimitUntil: until };
      logger?.warn?.("driver_near_limit", { driver: driverName, until });
    }
    if (!stopReason && result.code !== 0 && AUTH_FAILURE.test(cliErrorText(result))) stopReason = "auth";
    if (stopReason === "auth") {
      state?.setDriverCooldown?.(driverName, new Date(Date.now() + 60 * 60 * 1000).toISOString(), "auth_error");
      if (state?.data) {
        state.data.driverHealth ||= {};
        state.data.driverHealth[driverName] = { ...(state.data.driverHealth[driverName] || {}), status: "auth_error", checkedAt: new Date().toISOString() };
      }
    }
    const stopDetail = {
      loop: "the same tool call kept repeating (a loop)",
      silent: `there was no output for ${Math.round(idleTimeoutSec / 60)} minutes`,
      no_progress: `there were no new changes or activity for ${Math.round(noProgressMs / 60_000)} minutes`,
      ceiling: `the ${ceilingMin}-minute safety limit was reached`,
      auth: "the CLI is not logged in (it is skipped for an hour; sign it in again)",
    }[stopReason] || "";
    lastResult = {
      ...result,
      stopReason,
      stopDetail,
      stdout: normalizedStdout,
      driver: driverName,
      model,
      sessionId: tracker.getSessionId(),
      usage: tracker.getResultMeta(),
    };

    // Eval telemetry for issue work: per-role run record + redacted transcript. Never fatal.
    if (state?.db && logger?.fields?.repo && logger?.fields?.issue) {
      try {
        const ok = result.code === 0;
        recordAgentRun(state, logger.fields.repo, logger.fields.issue, { role, driver: driverName, model, ok, usage: lastResult.usage });
        saveTranscript(transcriptsDir(state), { repo: logger.fields.repo, issueNumber: logger.fields.issue, role, driver: driverName, ok, lines: capturedLines });
      } catch {
        // Telemetry must never break an agent run
      }
    }

    if (
      resumeForDriver &&
      result.code !== 0 &&
      /no conversation found|session[^\n]*not found/i.test(`${result.stderr || ""}\n${result.stdout || ""}`)
    ) {
      // The saved session is gone (new auth volume, pruned history): run the same task fresh.
      logger?.warn("driver_resume_unavailable_retry_fresh", { driver: driverName, role });
      // A turn-cap continuation carries only "carry on": without its session there is no task to rerun.
      if (params.turnCapContinuesDone) return { ok: false, rateLimited: false, ...lastResult };
      return invokeAgent({ ...params, resumeSessionId: null, prompt: params.freshPrompt ?? params.prompt, freshPrompt: undefined });
    }

    const capDone = Number(params.turnCapContinuesDone) || 0;
    if (!stopReason && shouldContinueAfterTurnCap({ signals, result, driver: driverName, sessionId: lastResult.sessionId, done: capDone })) {
      logger?.info?.("driver_turn_cap_continue", { driver: driverName, role, round: capDone + 1 });
      // Only this CLI holds the session: another one would get "carry on" without the task.
      const pinned = isVerifier ? { verifierDriver: driverName, verifierFailover: "" } : { implementerDriver: driverName, implementerFailover: "" };
      const next = await invokeAgentInner({
        ...params,
        driverOrder: [driverName],
        resumeSessionId: lastResult.sessionId,
        turnCapContinuesDone: capDone + 1,
        config: { ...config, runtime: { ...config.runtime, ...pinned } },
        prompt: "You reached the turn limit for one run; this is the same session continuing. Carry on with the task from where you stopped, without redoing finished steps. Every instruction from the original task still applies, including the required final answer format.",
      });
      // A continuation that could not run (limit hit meanwhile) is reported as that; the work so far is in the worktree.
      return next;
    }

    if (result.code === 0) {
      logger?.info("agent_invoke_complete", {
        driver: driverName,
        role,
        durationMs: result.durationMs,
      });
      if (state?.data?.driverBreaker?.[driverName]) state.data.driverBreaker[driverName] = { fails: [], level: 0 };
      // It works again: clear a stale rate-limit/auth mark so parallel scheduling uses it again.
      const health = state?.data?.driverHealth?.[driverName];
      if (health && ["rate_limited", "auth_error", "error"].includes(health.status)) {
        state.data.driverHealth[driverName] = { ...health, status: "healthy", checkedAt: new Date().toISOString(), detail: "Recovered: last run succeeded" };
        state.save();
      }
      if (params.expectJson && !extractFinalJson(lastResult.stdout)) {
        logger?.warn?.("agent_json_missing", { driver: driverName, role });
        const pinned = isVerifier ? { verifierDriver: driverName, verifierFailover: "" } : { implementerDriver: driverName, implementerFailover: "" };
        const repair = await invokeAgent({
          ...params,
          expectJson: false,
          readOnly: true,
          resumeSessionId: lastResult.sessionId || null,
          config: { ...config, runtime: { ...config.runtime, ...pinned } },
          prompt: `Your previous answer did not end with the required fenced JSON block. Reply with only that JSON block, nothing else.\n\nYour previous answer (end):\n${String(lastResult.stdout || "").slice(-6000)}`,
        }).catch(() => null);
        if (repair?.ok && extractFinalJson(repair.stdout)) lastResult = { ...lastResult, stdout: `${lastResult.stdout}\n\n${repair.stdout}`, jsonRepaired: true };
      }
      return { ok: true, rateLimited: false, ...lastResult };
    }

    // The factory is shutting down and has removed (or is removing) the worker container: exit 137 or 143 here says
    // nothing about the CLI or the issue. Stop at once, without trying the next CLI and without any cooldown. Each
    // redeploy used to turn this into "Every implementer CLI failed (exit 137)" and block the issue.
    // The same for a pause: its container was stopped on purpose. The throw unwinds whatever loop called this
    // (fixer rounds, review cycles) without counting anything against the issue or the CLI.
    if (pauseApplies && result.code !== 0 && isPaused(config?.runtime?.stateFile)) {
      logger?.info?.("agent_stopped_by_pause", { driver: driverName, role, code: result.code });
      throw pausedError();
    }
    if (factoryStopping && result.code !== 0) {
      logger?.info?.("agent_interrupted_by_shutdown", { driver: driverName, role, code: result.code });
      return { ok: false, rateLimited: false, interrupted: true, ...lastResult };
    }

    if (stopReason && !readOnly) {
      continuationNote = `Note: the previous agent (${driverName}) was stopped because ${stopDetail}. Its partial changes are already in this worktree (see \`git status\` and \`git diff\`). Continue from them instead of starting over${stopReason === "loop" ? ", and change approach rather than repeating the same step" : ""}.`;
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

    if (idleTimedOut || result.timedOut || stopReason === "no_progress" || stopReason === "auth") {
      logger?.warn(idleTimedOut ? "driver_idle_timeout_failover" : "driver_timeout_failover", {
        driver: driverName,
        role,
        idleTimeoutSec: idleTimedOut ? idleTimeoutSec : undefined,
        stepTimeoutMin: Math.round(stepTimeoutMs / 60_000),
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
      logger?.warn("driver_missing_cli_failover", { driver: driverName, role, code: result.code, evidence: cliErrorText(result).replace(/\s+/g, " ").trim().slice(-240) });
      continue;
    }

    if (result.error && result.code === -1) {
      // The CLI never started (e.g. E2BIG for an oversized argv prompt, EMFILE). That says
      // nothing about the code or the subscription, so try the next driver.
      logger?.warn("driver_spawn_failed_failover", { driver: driverName, role, error: result.error });
      rateLimitedAll = false;
      continue;
    }

    // Failures are classified from structured signals first (rate_limit_event, the result's API error fields, the
    // CLI's own retry events), text only as a fallback. Overload and ambiguous text do not pause a CLI at once.
    const failure = classifyFailure(result, signals);
    if (failure.kind === "context_window") {
      rateLimitedAll = false;
      logger?.warn?.("driver_failover", { driver: driverName, role, reason: "context_window" });
      firstFailure ??= { ok: false, rateLimited: false, ...lastResult, failureKind: "context_window" };
      continue;
    }
    if (failure.kind === "overloaded" || (failure.kind === "rate_limit" && !failure.structured && !breakerTrips(state, driverName))) {
      if (failure.kind === "overloaded") {
        const level = bumpBreaker(state, driverName);
        state?.setDriverCooldown(driverName, new Date(Date.now() + Math.min(30, 2 * 2 ** level) * 60_000).toISOString(), "overloaded");
      }
      logger?.warn?.("driver_failover", { driver: driverName, role, reason: failure.kind, structured: failure.structured });
      continue;
    }
    if (failure.kind === "credits") {
      const until = structuredResetIso && Date.parse(structuredResetIso) > Date.now() ? structuredResetIso : new Date(Date.now() + 6 * 3_600_000).toISOString();
      state?.setDriverCooldown(driverName, until, "credits");
      if (state?.data) {
        state.data.driverHealth ||= {};
        state.data.driverHealth[driverName] = { ...(state.data.driverHealth[driverName] || {}), status: "credits", cooldownUntil: until, checkedAt: new Date().toISOString(), detail: "Out of credits or spend cap reached; retrying will not help until it resets." };
        state.save();
      }
      logger?.warn?.("driver_failover", { driver: driverName, role, reason: "credits", cooldownUntil: until });
      continue;
    }
    if (failure.kind === "rate_limit" || failure.kind === "auth") {
      const isLimit = failure.kind === "rate_limit";
      if (isLimit) bumpBreaker(state, driverName);
      const reason = isLimit ? "subscription_rate_limit" : "auth_or_credit_error";
      const combinedErr = `${result.stderr || ""}\n${result.stdout || ""}`;
      const isWeeklyCap = /weekly\s+limit/i.test(combinedErr);
      const fallbackMin = isWeeklyCap
        ? Math.max(config.budgets.rateLimitCooldownMin, 360)
        : config.budgets.rateLimitCooldownMin;
      const until = isLimit
        ? structuredResetIso && Date.parse(structuredResetIso) > Date.now()
          ? structuredResetIso
          : quotaCooldownUntil(combinedErr, Date.now(), Math.max(fallbackMin, Math.min(120, 5 * 2 ** ((state?.data?.driverBreaker?.[driverName]?.level || 1) - 1))) * 60 * 1000)
        : new Date(Date.now() + config.budgets.rateLimitCooldownMin * 60 * 1000).toISOString();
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
    // Keep going: one CLI failing (or failing in a way we don't recognise) must not stop the
    // remaining healthy CLIs from getting the task. Report the first failure if all of them fail.
    firstFailure ??= { ok: false, rateLimited: false, ...lastResult };
  }

  if (firstFailure) return firstFailure;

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
  drivers = knownDrivers(),
  sandboxRunner = runInSandbox,
}) {
  const checkedAt = new Date().toISOString();
  const results = {};

  await Promise.all(
    drivers.map(async (driverName) => {
      if (driverName === "devin") {
        const auth = await sandboxRunner({
          runtime: config.runtime,
          worktreePath,
          baseRepoPath,
          command: process.env.DEVIN_CLI_BIN || "devin",
          args: ["auth", "status", "--process-model", "in-process"],
          stdin: null,
          readOnly: true,
          timeoutMs: 20_000,
        });
        const authText = `${auth.stdout || ""}\n${auth.stderr || ""}`;
        if (isDriverMissingError(auth) || /not logged in/i.test(authText)) {
          results[driverName] = {
            status: "unconfigured",
            model: config.runtime.models[driverName]?.fast ?? "default",
            durationMs: auth.durationMs ?? 0,
            checkedAt,
            detail: isDriverMissingError(auth)
              ? "Devin CLI is not installed in the worker image"
              : "Not logged in. Use Login with Devin CLI in Subscriptions.",
          };
          return;
        }
        const quota = await readDevinQuota({
          sandboxRunner,
          runtime: config.runtime,
          worktreePath,
          baseRepoPath,
        }).catch(() => null);
        const assessment = assessDevinQuota(quota);
        if (assessment.limited) {
          const resetMs = assessment.resetUnix ? assessment.resetUnix * 1000 : 0;
          const fallbackMs = config.budgets.rateLimitCooldownMin * 60 * 1000;
          const until = new Date(resetMs > Date.now() ? resetMs : Date.now() + fallbackMs).toISOString();
          state?.setDriverCooldown(driverName, until, "subscription_rate_limit");
          results[driverName] = {
            status: "rate_limited",
            model: config.runtime.models[driverName]?.fast ?? "default",
            durationMs: auth.durationMs ?? 0,
            checkedAt,
            cooldownUntil: until,
            detail: devinQuotaDetail(assessment),
          };
          return;
        }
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
          detail: driverName === "devin" ? "Logged in" : "Valid auth & quota",
        };
      } else if (isRateLimitError(res)) {
        const detail = (res.stderr || res.stdout || "Rate limit reached").trim().slice(0, 500);
        const until = quotaCooldownUntil(detail, Date.now(), config.budgets.rateLimitCooldownMin * 60 * 1000);
        state?.setDriverCooldown(driverName, until, "subscription_rate_limit");
        results[driverName] = {
          status: "rate_limited",
          model,
          durationMs: res.durationMs,
          checkedAt,
          cooldownUntil: until,
          detail: detail.slice(0, 220),
        };
      } else if (isDriverMissingError(res)) {
        results[driverName] = {
          status: "unconfigured",
          model,
          durationMs: res.durationMs,
          checkedAt,
          detail: (res.stderr || res.stdout || `${driverName} CLI is not installed in the worker image`).trim().slice(0, 220),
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

/** Every configured CLI, verifier chain first: for helper tasks that are not independent verification. */
export function helperDriverOrder(config) {
  const r = config?.runtime || {};
  const all = [r.verifierDriver, r.verifierFailover, r.implementerDriver, r.implementerFailover].flatMap((x) => String(x || "").split(",")).map(normalizeDriverName).filter(Boolean);
  return [...new Set(all)];
}

/** Why each CLI is (not) available right now, in plain words (for error messages). */
export function driverAvailability(state, drivers) {
  return drivers
    .map((d) => {
      const health = state?.data?.driverHealth?.[d]?.status;
      if (state?.isDriverCoolingDown?.(d)) return `${d}: paused for ${Math.ceil(state.getDriverCooldownRemainingMs(d) / 60_000)} min (${health === "auth_error" ? "not logged in" : "rate limit"})`;
      if (health === "unconfigured") return `${d}: not configured`;
      if (health === "auth_error") return `${d}: not logged in`;
      return `${d}: ${health || "unknown"}`;
    })
    .join("; ");
}

/**
 * What kind of failure this was, from structured signals first: a rejected rate_limit_event, the result's API error
 * fields (status, typed kind, server code), the CLI's own api_retry events; then, as a fallback, the CLI's error
 * text (never the model's answer).
 * @returns {{ kind: "rate_limit" | "overloaded" | "credits" | "auth" | "context_window" | "agent_error", structured: boolean }}
 */
export function classifyFailure(result, signals = {}) {
  const api = signals.apiError || {};
  const retry = signals.lastApiRetry || {};
  const status = Number(api.status || retry.status || 0);
  const kinds = `${api.kind || ""} ${api.code || ""} ${retry.error || ""}`.toLowerCase();
  if (signals.rateLimitRejected) return { kind: "rate_limit", structured: true };
  if (/credit|spend_limit|billing|usage_credits/.test(kinds)) return { kind: "credits", structured: true };
  if (status === 429 || /rate_limit/.test(kinds)) return { kind: "rate_limit", structured: true };
  if (status === 529 || /overloaded/.test(kinds)) return { kind: "overloaded", structured: true };
  if (status === 401 || status === 403 || /authentication|permission/.test(kinds)) return { kind: "auth", structured: true };
  if (/context|prompt_too_long/.test(kinds)) return { kind: "context_window", structured: true };
  // Text fallback: the CLI's error output counts as definite; a match only in plain stdout needs a second strike.
  const stderrText = String(result?.stderr || "");
  const text = cliErrorText(result);
  const hit = (test) => (test(stderrText) ? { structured: true } : test(text) ? { structured: false } : null);
  const checks = [
    ["credits", (t) => /credit balance is too low|insufficient[_\s-]?quota|out of (?:credits|acus?)\b|spend (?:cap|limit)/i.test(t)],
    ["overloaded", (t) => /overloaded/i.test(t)],
    ["rate_limit", (t) => RATE_LIMIT_PATTERNS.some((re) => re.test(t))],
    ["auth", (t) => AUTH_OR_CREDIT_PATTERNS.some((re) => re.test(t))],
    ["context_window", (t) => /context (?:window|length)|prompt is too long|maximum context/i.test(t)],
  ];
  for (const [kind, test] of checks) {
    const h = hit(test);
    if (h) return { kind, ...h };
  }
  return { kind: "agent_error", structured: false };
}

/** Record one limit-type failure; returns the breaker level (consecutive openings, for growing cooldowns). */
function bumpBreaker(state, driver) {
  if (!state?.data) return 0;
  state.data.driverBreaker ||= {};
  const b = state.data.driverBreaker[driver] || { fails: [], level: 0 };
  b.level = Math.min(6, (b.level || 0) + 1);
  state.data.driverBreaker[driver] = b;
  return b.level - 1;
}

/** An ambiguous (text-only) rate limit pauses a CLI only on the second one within 10 minutes. */
function breakerTrips(state, driver, now = Date.now()) {
  if (!state?.data) return true;
  state.data.driverBreaker ||= {};
  const b = state.data.driverBreaker[driver] || { fails: [], level: 0 };
  b.fails = [...(b.fails || []).filter((t) => now - t < 10 * 60_000), now];
  state.data.driverBreaker[driver] = b;
  return b.fails.length >= 2;
}
