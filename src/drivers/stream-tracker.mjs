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

const activeWorkers = new Map();
const activePipelines = new Map();
const recentSubagents = [];
const MAX_RECENT_SUBAGENTS = 40;

export function getLiveAgentsSnapshot() {
  return {
    workers: [...activeWorkers.values()],
    pipelines: [...activePipelines.values()],
    recentSubagents: recentSubagents.slice(-20),
  };
}

export function startIssuePipeline({ repo, issueNumber, title, tier }) {
  const key = `${repo}#${issueNumber}`;
  activePipelines.set(key, {
    key,
    repo,
    issueNumber,
    title,
    tier,
    phase: "implementing",
    currentStep: "Preparing worktree & starting implementer",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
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
export function createDoomLoopDetector({ threshold = 4 } = {}) {
  let lastSig = "";
  let streak = 0;
  const ignoreTools = new Set(["read_file", "read", "glob", "grep", "list_dir", "find_by_name"]);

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
      return {
        tripped: streak >= threshold,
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
  const textFragments = [];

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
        textFragments.push(su.text_delta);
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
        textFragments.push(block.text);
        pushActivity("text", block.text, "", true);
        if (block.text.trim()) {
          logger?.info("worker_text", {
            workerId,
            driver,
            model,
            role,
            text: block.text.trim().slice(0, 280),
          });
        }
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
    if (textFragments.length > 0) return textFragments.join("\n");
    return rawStdout;
  }

  return { handleLine, finish, extractFinalText };
}

