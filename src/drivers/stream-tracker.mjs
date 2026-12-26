/**
 * Live worker & subagent registry + NDJSON (`--output-format stream-json`) parser.
 * Tracks active top-level workers and any nested subagents / tool calls they spawn
 * inside Claude Code, Antigravity CLI, or Cursor CLI containers.
 */

const SUBAGENT_TOOL_NAMES = new Set([
  "agent",
  "task",
  "subagent",
  "invoke_subagent",
  "dispatch_agent",
  "run_subagent",
]);

/**
 * @typedef {{ ts: string, kind: string, text: string, detail: string }} WorkerActivity
 * @typedef {Record<string, any> & { id: string, driver: string, model: string, role: string, readOnly: boolean, issueNumber: number | null, startedAt: string, currentAction: string, activity: WorkerActivity[] }} LiveWorker
 * @typedef {Record<string, any> & { key: string, repo: string, issueNumber: number }} LivePipeline
 */

/** @type {Map<string, LiveWorker>} */
const activeWorkers = new Map();
/** @type {Map<string, LivePipeline>} */
const activePipelines = new Map();
/** @type {Array<Record<string, any>>} */
const recentSubagents = [];
const MAX_RECENT_SUBAGENTS = 40;

/** @returns {{ workers: LiveWorker[], pipelines: LivePipeline[], recentSubagents: Array<Record<string, any>> }} */
export function getLiveAgentsSnapshot() {
  return {
    workers: [...activeWorkers.values()],
    pipelines: [...activePipelines.values()],
    recentSubagents: recentSubagents.slice(-20),
  };
}

/**
 * Build slots in use. A pass that runs several issues is one entry in the server's run list, and a step the
 * workflow engine resumed after a restart is not in that list at all, so the list alone under-counts: the next
 * trigger then started more work than there are slots. Pipelines still writing or checking code are counted here;
 * the larger of the two numbers is used.
 * A card whose issue is already at the pull request stage or finished (per `stageOf`) is never counted, whatever its
 * phase says: PR Pilot re-runs the gates on such a card, and a phase left at "gate_a" must not hold a slot for good.
 * @param {{ activeRuns?: number, pipelines?: any[], stageOf?: ((p: any) => string | undefined) | null }} input
 */
export function usedBuildSlots({ activeRuns = 0, pipelines = [], stageOf = null } = {}) {
  const coding = pipelines.filter((p) => {
    if (POST_PR_PHASES.has(String(p?.phase || "")) || p?.phase === "pr_gate_b") return false;
    const stage = stageOf ? stageOf(p) : undefined;
    return !(stage && (PIPELINE_HOLD_STAGES.has(stage) || PIPELINE_RELEASE_STAGES.has(stage)));
  }).length;
  return Math.max(Number(activeRuns) || 0, coding);
}

/**
 * What a redeploy has to wait for: anything that would be cut off mid-turn.
 * @param {{ activeRuns?: number, pipelines?: any[], workers?: number, containers?: number, stageOf?: ((p: any) => string | undefined) | null }} input
 */
export function drainLoad({ activeRuns = 0, pipelines = [], workers = 0, containers = 0, stageOf = null } = {}) {
  return Math.max(usedBuildSlots({ activeRuns, pipelines, stageOf }), Number(workers) || 0, Number(containers) || 0);
}

export function startIssuePipeline({ repo, issueNumber, title, tier }) {
  const key = `${repo}#${issueNumber}`;
  const existing = activePipelines.get(key);
  const now = new Date().toISOString();
  activePipelines.set(key, {
    key,
    repo,
    issueNumber,
    title,
    tier,
    phase: "implementing",
    currentStep: "Preparing worktree & starting implementer",
    startedAt: existing?.startedAt || now,
    updatedAt: now,
    checks: [],
  });
}

export function updateIssuePipeline(repo, issueNumber, patch) {
  const key = `${repo}#${issueNumber}`;
  const cur = activePipelines.get(key);
  if (!cur) return;
  Object.assign(cur, patch, { updatedAt: new Date().toISOString() });
}

export function upsertPipelineCheck(repo, issueNumber, check) {
  const key = `${repo}#${issueNumber}`;
  const cur = activePipelines.get(key);
  if (!cur) return;
  const idx = cur.checks.findIndex((c) => c.name === check.name);
  if (idx >= 0) {
    cur.checks[idx] = { ...cur.checks[idx], ...check };
  } else {
    cur.checks.push(check);
  }
  cur.updatedAt = new Date().toISOString();
}

export function finishIssuePipeline(repo, issueNumber) {
  activePipelines.delete(`${repo}#${issueNumber}`);
}

const PIPELINE_HOLD_STAGES = new Set(["pr_open", "ready_for_review", "merged", "monitoring_deploy"]);
// deploy_skipped: no Deploy workflow started (path filter) within FACTORY_NO_DEPLOY_RELEASE_MIN — drop the card
// the same way a finished deploy does, or Mission Control keeps "deploying" forever (#1165 / PR #1332).
const PIPELINE_RELEASE_STAGES = new Set(["deployed", "deploy_failed", "deploy_skipped", "completed", "blocked"]);
const POST_PR_PHASES = new Set([
  "creating_pr",
  "pr_review",
  "deploying",
  "monitoring_deploy",
  "awaiting_deploy",
  "deployed",
]);

export function pipelinePhaseForTrackedItem(item) {
  if (item?.stage === "deployed") return "deployed";
  if (item?.stage === "monitoring_deploy") return "monitoring_deploy";
  if (item?.stage === "merged") return "deploying";
  return "pr_review";
}

export function pipelineStepForTrackedItem(item) {
  const pr = item?.prNumber ? `PR #${item.prNumber}` : "PR";
  if (item?.stage === "deployed") return `${pr} deployed and verified`;
  if (item?.stage === "monitoring_deploy") return `${pr} deployed — monitoring live post-deploy probes`;
  if (item?.stage === "merged") return `${pr} merged — deploying to production`;
  if (item?.stage === "ready_for_review") return `${pr} in review — waiting to merge and deploy`;
  if (item?.devinReview?.cleared === false) {
    return `${pr} opened — PR review comments must be resolved`;
  }
  if (item?.devinReview?.cleared === true) {
    return `${pr} opened — PR review clear (no comments), ready to merge & deploy`;
  }
  return `${pr} opened — waiting for a Devin review with no comments`;
}

/**
 * Keep a pipeline card for issues whose PR is open, in review, merged, or
 * monitoring post-deploy probes. Drop the card once deploy finishes or the item is blocked.
 * A Gate A or Gate B card is left alone only while the pull request is still open: a re-check
 * runs on that card. Once the issue is merged, that card is stale and must show deploy.
 */
export function syncPipelinesWithTrackedItems(items = []) {
  for (const item of items) {
    if (!item?.repo || !Number.isInteger(item.issueNumber)) continue;
    const existing = activePipelines.get(`${item.repo}#${item.issueNumber}`);
    if (PIPELINE_RELEASE_STAGES.has(item.stage) && existing) {
      finishIssuePipeline(item.repo, item.issueNumber);
      continue;
    }
    if (PIPELINE_HOLD_STAGES.has(item.stage)) {
      const prStillOpen = item.stage === "pr_open" || item.stage === "ready_for_review";
      const coding = existing && !POST_PR_PHASES.has(existing.phase);
      if (coding && prStillOpen) continue;
      if (!existing) {
        startIssuePipeline({
          repo: item.repo,
          issueNumber: item.issueNumber,
          title: item.title || "",
          tier: item.tier || "standard",
        });
      }
      updateIssuePipeline(item.repo, item.issueNumber, {
        phase: pipelinePhaseForTrackedItem(item),
        currentStep: pipelineStepForTrackedItem(item),
        activeDriver: item.lastDriver || existing?.activeDriver || null,
        activeModel: item.lastModel || existing?.activeModel || null,
      });
      continue;
    }
  }
}

const PASSIVE_STAGES = new Set(["new", "queued", "approved", "waiting_dependency", "needs_owner_approval", "blocked"]);

/**
 * Drop cards that show running work for an issue nothing is working on: the issue's record says it is waiting to
 * start (or stopped), no agent is running for it, nothing holds a claim on it, and the card has not changed for
 * `quietMs`. PR Pilot re-runs the gates on an issue's card; when it then closed the pull request and put the issue
 * back in the queue, the card stayed at "Gate B". An issue with a card is treated as taken, so #1093 was not
 * started again for nine hours.
 * @param {{ stageOf: (repo: string, issueNumber: number) => string | undefined, isHeld?: (repo: string, issueNumber: number) => boolean, quietMs?: number, now?: number }} input
 * @returns {Array<{ repo: string, issueNumber: number, step: string, quietMin: number }>} the cards dropped
 */
export function dropQuietCards({ stageOf, isHeld = () => false, quietMs = 30 * 60_000, now = Date.now() }) {
  const dropped = [];
  for (const [key, card] of activePipelines) {
    if (!PASSIVE_STAGES.has(String(stageOf(card.repo, card.issueNumber) || ""))) continue;
    if ([...activeWorkers.values()].some((w) => w.issueNumber === card.issueNumber && (!w.repo || w.repo === card.repo))) continue;
    if (isHeld(card.repo, card.issueNumber)) continue;
    const quiet = now - (Date.parse(card.updatedAt || card.startedAt || "") || 0);
    if (quiet < quietMs) continue;
    activePipelines.delete(key);
    dropped.push({ repo: card.repo, issueNumber: card.issueNumber, step: String(card.currentStep || card.phase || ""), quietMin: Math.round(quiet / 60_000) });
  }
  return dropped;
}

function summarizeToolInput(toolName, input) {
  if (!input || typeof input !== "object") return "";
  if (input.focus) return String(input.focus);
  if (input.file_path) return String(input.file_path);
  if (input.Path) return String(input.Path);
  if (input.AbsolutePath) return String(input.AbsolutePath);
  if (input.TargetFile) return String(input.TargetFile);
  if (input.DirectoryPath) return String(input.DirectoryPath);
  if (input.SearchPath) return String(input.SearchPath);
  if (input.path) return String(input.path);
  if (input.toolSummary && input.CommandLine) {
    return `${input.toolSummary}: ${String(input.CommandLine).slice(0, 140)}`;
  }
  if (input.command) return String(input.command).slice(0, 180);
  if (input.CommandLine) return String(input.CommandLine).slice(0, 180);
  if (input.pattern || input.Pattern) {
    const pat = String(input.pattern || input.Pattern);
    const loc = input.path || input.SearchPath || "";
    return `${pat}${loc ? ` in ${loc}` : ""}`.slice(0, 160);
  }
  if (input.description) return String(input.description).slice(0, 160);
  if (input.query || input.Query) return String(input.query || input.Query).slice(0, 140);
  if (input.Url || input.url) return String(input.Url || input.url).slice(0, 140);
  return "";
}

function summarizeToolOutput(raw) {
  if (!raw) return "";
  const lines = String(raw)
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  const exitLine = lines.find((l) => /exited with code/i.test(l));
  const tail = lines[lines.length - 1];
  const combined = exitLine && exitLine !== tail ? `${exitLine} | ${tail}` : tail;
  return combined.slice(0, 180);
}

/**
 * In-flight Doom-Loop Circuit Breaker: detects when a worker repeats the exact same
 * shell/edit tool call N consecutive times without making progress.
 */
export function createDoomLoopDetector({ threshold = 4, editThreshold = 8 } = {}) {
  let lastSig = "";
  let streak = 0;
  const ignoreTools = new Set(["read_file", "read", "glob", "grep", "list_dir", "find_by_name"]);
  const editTools = new Set([
    "edit",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "str_replace_editor",
  ]);

  return {
    record(toolName, target = "") {
      const normTool = String(toolName || "").trim().toLowerCase();
      if (!normTool || ignoreTools.has(normTool)) {
        lastSig = "";
        streak = 0;
        return { tripped: false, count: 0, signature: "" };
      }
      const sig = `${normTool}:${String(target || "").trim().slice(0, 140)}`;
      if (sig === lastSig) {
        streak += 1;
      } else {
        lastSig = sig;
        streak = 1;
      }
      const limit = editTools.has(normTool) ? Math.max(threshold, editThreshold) : threshold;
      return {
        tripped: streak >= limit,
        count: streak,
        signature: sig,
      };
    },
  };
}

export function createWorkerStreamTracker({
  workerId,
  driver,
  model,
  role,
  readOnly,
  logger,
  onDoomLoop = null,
}) {
  const worker = {
    id: workerId,
    driver,
    model: model || "default",
    role,
    readOnly: Boolean(readOnly),
    issueNumber: logger?.fields?.issue ?? null,
    // e.g. "planner": lets the UI show what the Research & Plan agent is doing right now
    purpose: logger?.fields?.purpose ?? null,
    repo: logger?.fields?.repo ?? null,
    startedAt: new Date().toISOString(),
    status: "running",
    currentAction: "initializing",
    subagents: [],
    activity: [],
  };
  activeWorkers.set(workerId, worker);

  function pushActivity(kind, text, detail = "", coalesce = false) {
    const raw = String(text || "");
    if (!raw.trim()) return;
    const last = worker.activity[worker.activity.length - 1];
    if (coalesce && last && last.kind === kind && last.text.length < 360) {
      last.text = `${last.text}${raw}`.slice(0, 420);
      last.ts = new Date().toISOString();
      return;
    }
    worker.activity.push({
      ts: new Date().toISOString(),
      kind,
      text: raw.trim().slice(0, 420),
      detail: String(detail || "").slice(0, 200),
    });
    if (worker.activity.length > 60) {
      worker.activity.splice(0, worker.activity.length - 60);
    }
  }

  const openSubagentsByToolId = new Map();
  const seenAgyToolStarts = new Set();
  const doomLoop = createDoomLoopDetector({
    threshold: Math.max(2, Number(process.env.FACTORY_DOOM_LOOP_THRESHOLD || 4)),
  });
  let doomLoopTripped = null;
  let agyStepTextBuf = "";
  let agyStepThinkBuf = "";
  let finalResultText = null;
  let sessionId = null;
  let resultMeta = null;
  // How the CLI said the turn ended, independent of its exit code (Claude can exit 0 on an error turn).
  let resultError = null;
  let rateLimitRejected = null;
  let rateLimitWarning = null;
  let apiError = null;
  let lastApiRetry = null;
  const textFragments = [];
  // Text arrives as whole blocks (Claude) or as token deltas (Cursor, Antigravity). Consecutive deltas extend
  // one segment (tokens carry their own spaces); segments are joined with blank lines and logged once each,
  // not token by token, so comments and the live stream show readable text.
  const streamsTokenDeltas = driver === "cursor" || driver === "antigravity";
  let textSegmentOpen = false;
  let pendingLogText = "";
  const addText = (text, { delta = false, log = true } = {}) => {
    if (delta && textSegmentOpen && textFragments.length) textFragments[textFragments.length - 1] += text;
    else textFragments.push(text);
    textSegmentOpen = delta;
    if (log) pendingLogText += text;
    worker.partialText = textFragments.join("\n\n").slice(-20000);
  };
  const endTextSegment = () => {
    textSegmentOpen = false;
    const t = pendingLogText.replace(/[ \t]+\n/g, "\n").trim();
    pendingLogText = "";
    if (t) logger?.info("worker_text", { workerId, driver, model, role, text: t.slice(0, 600) });
  };

  function checkDoomLoop(toolName, target) {
    if (doomLoopTripped) return;
    const res = doomLoop.record(toolName, target);
    if (res.tripped) {
      doomLoopTripped = res;
      worker.currentAction = `doom-loop tripped (${res.count}x ${toolName})`;
      pushActivity("warning", `Doom-loop circuit breaker tripped (${res.count}x)`, res.signature);
      logger?.warn("worker_doom_loop_tripped", {
        workerId,
        driver,
        model,
        role,
        tool: toolName,
        count: res.count,
        signature: res.signature,
      });
      try {
        onDoomLoop?.(res);
      } catch {
        // Ignore callback errors
      }
    }
  }

  function handleLine(rawLine) {
    let evt;
    try {
      evt = JSON.parse(rawLine);
    } catch {
      return;
    }
    if (!evt || typeof evt !== "object") return;
    // Anything other than more text closes the current text segment (logged as one piece).
    const textOnly =
      evt.type === "thinking" ||
      (evt.event === "step_update" && typeof evt.step_update?.text_delta === "string" && !evt.step_update?.thinking_delta) ||
      (evt.type === "assistant" && Array.isArray(evt.message?.content) && evt.message.content.length > 0 && evt.message.content.every((b) => b?.type === "text"));
    if (!textOnly) endTextSegment();
    if (typeof evt.session_id === "string" && evt.session_id) sessionId = evt.session_id;
    if (evt.type === "rate_limit_event") {
      const info = evt.rate_limit_info || {};
      // "allowed" events carry the rolling window too; only a rejected request is a hit limit.
      if (String(info.status || "").toLowerCase() === "rejected") {
        rateLimitRejected = { resetsAt: Number(info.resetsAt) || null, type: info.rateLimitType || null };
      } else if (/warning/i.test(String(info.status || ""))) {
        rateLimitWarning = { resetsAt: Number(info.resetsAt) || null };
      }
    }
    if (evt.type === "result" && (evt.is_error === true || /^error/i.test(String(evt.subtype || "")))) {
      resultError = String(evt.error || evt.result || evt.subtype || "CLI reported an error result").slice(0, 600);
      // Structured API error fields (Claude Code): status, typed kind and server error code.
      apiError = { status: Number(evt.api_error_status) || null, kind: evt.api_error || null, code: evt.api_error_code || null, subtype: evt.subtype || null };
    }
    // The CLI is retrying an API call itself (it is waiting, not stuck); remember why.
    if (evt.type === "system" && evt.subtype === "api_retry") {
      lastApiRetry = { error: evt.error || null, status: Number(evt.error_status) || null, attempt: Number(evt.attempt) || null };
    }
    if (evt.type === "result") {
      // Claude's end-of-run report: turns, tokens (incl. cache reads), duration, estimated cost.
      const usage = evt.usage || {};
      resultMeta = {
        turns: Number(evt.num_turns) || 0,
        durationMs: Number(evt.duration_ms) || 0,
        costUsd: Number(evt.total_cost_usd) || 0,
        inputTokens: Number(usage.input_tokens) || 0,
        outputTokens: Number(usage.output_tokens) || 0,
        cacheReadTokens: Number(usage.cache_read_input_tokens) || 0,
      };
    }

    // 1. Final result event (Claude: {type:"result", result:"..."} | Antigravity: {event:"result", result:{response:"..."}})
    if (evt.type === "result" && typeof evt.result === "string") {
      finalResultText = evt.result;
      worker.currentAction = "completing";
      if (evt.result.trim()) {
        logger?.info("worker_result", {
          workerId,
          driver,
          model,
          role,
          text: evt.result.trim().slice(0, 600),
        });
      }
      return;
    }
    if (evt.event === "result" && typeof evt.result?.response === "string") {
      finalResultText = evt.result.response;
      worker.currentAction = "completing";
      if (evt.result.response.trim()) {
        logger?.info("worker_result", {
          workerId,
          driver,
          model,
          role,
          text: evt.result.response.trim().slice(0, 600),
        });
      }
      return;
    }

    // 1b. Antigravity `step_update` streaming events (thinking / text / tool calls + results)
    if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
      const su = evt.step_update;
      if (typeof su.thinking_delta === "string" && su.thinking_delta) {
        worker.currentAction = "thinking";
        agyStepThinkBuf += su.thinking_delta;
        pushActivity("thinking", su.thinking_delta, "", true);
      }
      if (typeof su.text_delta === "string" && su.text_delta) {
        addText(su.text_delta, { delta: true, log: false });
        agyStepTextBuf += su.text_delta;
        pushActivity("text", su.text_delta, "", true);
      }
      if (su.step_type === "agent_response" && su.state === "DONE") {
        if (agyStepThinkBuf.trim()) {
          logger?.info("worker_thinking", {
            workerId,
            driver,
            model,
            role,
            text: agyStepThinkBuf.trim().slice(0, 600),
          });
          agyStepThinkBuf = "";
        }
        if (agyStepTextBuf.trim()) {
          logger?.info("worker_text", {
            workerId,
            driver,
            model,
            role,
            text: agyStepTextBuf.trim().slice(0, 600),
          });
          agyStepTextBuf = "";
        }
      }
      if (su.step_type && su.step_type !== "user_input" && su.step_type !== "agent_response") {
        const toolName = String(su.tool_name || su.tool_info?.name || su.step_type);
        const params = su.tool_info?.parameters || {};
        const target = summarizeToolInput(toolName, params);
        const stepKey = `${su.step_index ?? ""}:${toolName}`;

        if (su.state === "ACTIVE" || !seenAgyToolStarts.has(stepKey)) {
          seenAgyToolStarts.add(stepKey);
          worker.currentAction = target ? `${toolName}: ${target.slice(0, 70)}` : `tool: ${toolName}`;
          pushActivity("tool", toolName, target);
          logger?.info("worker_tool", {
            workerId,
            driver,
            model,
            role,
            tool: toolName,
            ...(target ? { target } : {}),
          });
          checkDoomLoop(toolName, target);
        }
        if (su.state === "DONE") {
          const preview = summarizeToolOutput(su.tool_info?.output);
          const durationMs =
            typeof su.duration_seconds === "number" ? Math.round(su.duration_seconds * 1000) : undefined;
          if (preview || durationMs !== undefined) {
            logger?.info("worker_tool_done", {
              workerId,
              driver,
              tool: toolName,
              ...(target ? { target: target.slice(0, 100) } : {}),
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(preview ? { output: preview } : {}),
            });
          }
        }
      }
      return;
    }

    // 1c. Cursor CLI `stream-json` top-level thinking & tool_call events
    if (evt.type === "thinking") {
      const thinkText = String(evt.text || evt.thinking || evt.delta || "");
      if (thinkText) {
        worker.currentAction = "thinking";
        pushActivity("thinking", thinkText, "", true);
      }
      return;
    }

    if (evt.type === "tool_call" && evt.tool_call && typeof evt.tool_call === "object") {
      const subtype = String(evt.subtype || "started").toLowerCase();
      if (subtype === "started" || subtype === "call" || !evt.subtype) {
        const entryKey = Object.keys(evt.tool_call)[0] || "tool";
        const toolObj = evt.tool_call[entryKey] || {};
        const toolName = entryKey.replace(/ToolCall$/i, "") || "tool";
        const args = toolObj.args && typeof toolObj.args === "object" ? toolObj.args : toolObj;
        const target = summarizeToolInput(toolName, args);
        worker.currentAction = target ? `${toolName}: ${target.slice(0, 70)}` : `tool: ${toolName}`;
        pushActivity("tool", toolName, target);
        logger?.info("worker_tool", {
          workerId,
          driver,
          model,
          role,
          tool: toolName,
          ...(target ? { target } : {}),
        });
        checkDoomLoop(toolName, target);
      }
      return;
    }

    // 2. Assistant message content blocks (tool_use + text)
    const blocks = Array.isArray(evt.message?.content)
      ? evt.message.content
      : Array.isArray(evt.content)
        ? evt.content
        : [];

    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;

      if (block.type === "thinking" && typeof block.thinking === "string") {
        worker.currentAction = "thinking";
        pushActivity("thinking", block.thinking);
        if (block.thinking.trim()) {
          logger?.info("worker_thinking", {
            workerId,
            driver,
            model,
            role,
            text: block.thinking.trim().slice(0, 280),
          });
        }
      }

      if (block.type === "text" && typeof block.text === "string") {
        addText(block.text, { delta: streamsTokenDeltas });
        pushActivity("text", block.text, "", true);
        if (!streamsTokenDeltas) endTextSegment();
      }

      if (block.type === "tool_use") {
        const toolName = String(block.name || "");
        const normalized = toolName.toLowerCase();
        const input = block.input && typeof block.input === "object" ? block.input : {};
        const target = summarizeToolInput(toolName, input);

        if (SUBAGENT_TOOL_NAMES.has(normalized)) {
          const sub = {
            id: String(block.id || `sub-${Date.now()}`),
            parentWorkerId: workerId,
            driver,
            toolName,
            role: String(input.subagent_type || input.role || input.type || "subagent"),
            description: String(input.description || input.prompt || "").slice(0, 180),
            status: "running",
            startedAt: new Date().toISOString(),
            completedAt: null,
          };
          worker.subagents.push(sub);
          openSubagentsByToolId.set(sub.id, sub);
          worker.currentAction = `subagent: ${sub.role}`;
          pushActivity("subagent", `Spawned ${sub.role}`, sub.description);
          logger?.info("subagent_start", {
            workerId,
            driver,
            subagentId: sub.id,
            subagentRole: sub.role,
            description: sub.description,
          });
        } else if (toolName) {
          worker.currentAction = target ? `${toolName}: ${target.slice(0, 60)}` : `tool: ${toolName}`;
          pushActivity("tool", toolName, target);
          logger?.info("worker_tool", {
            workerId,
            driver,
            tool: toolName,
            ...(target ? { target } : {}),
          });
          checkDoomLoop(toolName, target);
        }
      }

      if (block.type === "tool_result" && block.tool_use_id) {
        const sub = openSubagentsByToolId.get(String(block.tool_use_id));
        if (sub) {
          sub.status = block.is_error ? "failed" : "completed";
          sub.completedAt = new Date().toISOString();
          openSubagentsByToolId.delete(sub.id);
          recentSubagents.push({ ...sub });
          if (recentSubagents.length > MAX_RECENT_SUBAGENTS) {
            recentSubagents.splice(0, recentSubagents.length - MAX_RECENT_SUBAGENTS);
          }
          worker.currentAction = "thinking";
          logger?.info("subagent_complete", {
            workerId,
            driver,
            subagentId: sub.id,
            subagentRole: sub.role,
            status: sub.status,
          });
        }
      }
    }
  }

  function finish(exitCode) {
    endTextSegment();
    for (const sub of openSubagentsByToolId.values()) {
      sub.status = exitCode === 0 ? "completed" : "failed";
      sub.completedAt = new Date().toISOString();
      recentSubagents.push({ ...sub });
    }
    openSubagentsByToolId.clear();
    activeWorkers.delete(workerId);
  }

  function extractFinalText(rawStdout) {
    if (finalResultText !== null) return finalResultText;
    if (textFragments.length > 0) return textFragments.join("\n\n");
    return rawStdout;
  }

  return {
    handleLine,
    finish,
    extractFinalText,
    getSessionId: () => sessionId,
    getResultMeta: () => resultMeta,
    getRunSignals: () => ({ resultError, rateLimitRejected, rateLimitWarning, apiError, lastApiRetry }),
  };
}

