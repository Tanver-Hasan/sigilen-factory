import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { extractFinalJson } from "./gates.mjs";
import { createIssue, fetchRepoIssuesSnapshot, linkSubIssue } from "./github.mjs";
import { ensureBaseRepo } from "./worktree.mjs";

const OWNER_INSTRUCTION_RE =
  /\b(do not|don't|dont|never|ensure|must not|do not worry|not worry|upper limit)\b/i;

export function isOwnerInstruction(text) {
  const value = String(text || "").trim();
  return value.length >= 8 && value.length <= 600 && OWNER_INSTRUCTION_RE.test(value);
}

export function instructionConfirmation(text) {
  const value = String(text || "").trim();
  return `Recorded. I will follow this instruction:\n\n> ${value}`;
}

/** Append a visible confirmation for owner instructions that never received a reply. */
export function confirmUnansweredInstructions(messages = []) {
  const next = messages.map((message) => ({ ...message }));
  let changed = false;
  let index = next.length - 1;
  const pending = [];
  while (index >= 0 && next[index].role === "user") {
    pending.unshift(next[index]);
    index -= 1;
  }
  for (const message of pending) {
    if (!isOwnerInstruction(message.text)) continue;
    const quoted = message.text.trim();
    const already = next.some(
      (item) => item.role === "assistant" && item.model === "instruction" && String(item.text || "").includes(quoted)
    );
    if (already) continue;
    next.push({
      ts: new Date().toISOString(),
      role: "assistant",
      text: instructionConfirmation(quoted),
      driver: "system",
      model: "instruction",
    });
    changed = true;
  }
  return { messages: next, changed };
}

export function formatGithubSnapshotForPlanner(snapshot) {
  if (!snapshot) return "";
  const lines = [
    `## Live GitHub Epics & Issues Snapshot (fetched ${snapshot.fetchedAt})`,
    `- **Parenting style used in this repo:** ${snapshot.parentingStyle}`,
    `- **GitHub CLI (\`gh\`) enabled:** You also have authenticated \`gh\` CLI access (\`gh issue list/view/create/edit/close/delete\`, \`gh api .../sub_issues\`) for this interactive owner session. Ask for owner confirmation before executing bulk writes/closes/deletes, then run \`gh\` directly once approved.`,
    "",
    `### Open Epics (${snapshot.epics.length})`,
  ];
  if (snapshot.epics.length === 0) {
    lines.push("- (None)");
  } else {
    for (const ep of snapshot.epics) {
      const lbls = ep.labels.length ? ` [${ep.labels.join(", ")}]` : "";
      lines.push(
        `- **#${ep.number}** ${ep.title} (${ep.progress.completed}/${ep.progress.total}, ${ep.progress.percentCompleted}%)${lbls}`
      );
    }
  }

  lines.push("", `### Open Issues WITHOUT a Parent Epic (${snapshot.orphanOpenIssues.length})`);
  if (snapshot.orphanOpenIssues.length === 0) {
    lines.push("- (None — all open issues have a parent Epic)");
  } else {
    for (const iss of snapshot.orphanOpenIssues.slice(0, 80)) {
      const lbls = iss.labels.length ? ` [${iss.labels.join(", ")}]` : "";
      lines.push(`- **#${iss.number}** ${iss.title}${lbls}`);
    }
  }

  const parentedOpen = snapshot.openIssues.filter((i) => i.parentEpic);
  lines.push("", `### Open Issues WITH a Parent Epic (${parentedOpen.length})`);
  for (const iss of parentedOpen.slice(0, 60)) {
    const lbls = iss.labels.length ? ` [${iss.labels.join(", ")}]` : "";
    lines.push(`- **#${iss.number}** (parent: #${iss.parentEpic}) ${iss.title}${lbls}`);
  }

  if (snapshot.recentClosedOrphans.length > 0) {
    lines.push("", `### Recently Closed Issues WITHOUT a Parent Epic (${snapshot.recentClosedOrphans.length})`);
    for (const iss of snapshot.recentClosedOrphans.slice(0, 20)) {
      const lbls = iss.labels.length ? ` [${iss.labels.join(", ")}]` : "";
      lines.push(`- **#${iss.number}** (CLOSED) ${iss.title}${lbls}`);
    }
  }

  return lines.join("\n").slice(0, 14_000);
}

/**
 * Deterministic Phase 2 Issue Readiness Gate.
 * Checks whether an issue has clear acceptance criteria and no unresolved open questions
 * before burning an implementer turn.
 */
export function checkIssueReadiness(issue) {
  const body = String(issue?.body || "");
  const warnings = [];

  const hasCriteriaHeading = /##\s*acceptance\s+criteria/i.test(body);
  const hasCheckboxes = /- \[[ xX]\]\s+\S/.test(body);
  if (!hasCriteriaHeading && !hasCheckboxes) {
    warnings.push("missing_acceptance_criteria");
  }

  const openQuestionMarkers = [
    /\bTBD\b/,
    /\bTODO:\s*decide\b/i,
    /open\s+questions?\s*:/i,
    /please\s+decide\s*:/i,
  ];
  if (openQuestionMarkers.some((re) => re.test(body))) {
    warnings.push("unresolved_design_questions");
  }

  if (body.trim().length < 60) {
    warnings.push("body_too_brief");
  }

  return {
    ready: warnings.length === 0,
    warnings,
  };
}

/**
 * Build the planner runtime config with frontier model overrides and failover chain.
 * Defaults to primary `FACTORY_PLANNER_DRIVER` (claude / claude-fable-5-2) with
 * `cursor` (`grok-4.7-xhigh` extra-high/max) as the immediate fallback if Claude is in cooldown.
 */
export function buildPlannerRuntimeConfig(config, driver = "auto") {
  const defaultDriver =
    process.env.FACTORY_PLANNER_DRIVER || config.runtime.implementerDriver || "claude";
  const plannerDriver = driver && driver !== "auto" ? String(driver).toLowerCase() : defaultDriver;
  const plannerModel = process.env.FACTORY_PLANNER_MODEL || null;
  const cursorPlannerModel = process.env.FACTORY_PLANNER_CURSOR_MODEL || "grok-4.7-xhigh";

  const configuredFailover = String(
    process.env.FACTORY_PLANNER_FAILOVER || "cursor,antigravity,claude,devin"
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const allDrivers = ["cursor", "antigravity", "claude", "devin"];
  const failoverChain = [...configuredFailover, ...allDrivers].filter(
    (d, idx, arr) => d !== plannerDriver && arr.indexOf(d) === idx
  );

  const modelsOverride = {
    ...config.runtime.models,
    cursor: {
      ...(config.runtime.models?.cursor || {}),
      high: cursorPlannerModel,
    },
  };
  if (plannerModel && plannerDriver === defaultDriver) {
    modelsOverride[plannerDriver] = {
      ...(modelsOverride[plannerDriver] || {}),
      high: plannerModel,
    };
  }

  return {
    plannerDriver,
    plannerModel: modelsOverride[plannerDriver]?.high || "default",
    fallbackDriver: failoverChain[0] || "cursor",
    fallbackModel: modelsOverride[failoverChain[0] || "cursor"]?.high || cursorPlannerModel,
    plannerConfig: {
      ...config,
      runtime: {
        ...config.runtime,
        models: modelsOverride,
        verifierDriver: plannerDriver,
        verifierFailover: failoverChain.join(","),
      },
    },
  };
}

/**
 * Phase 1 & 2 Frontier Research & Planning workflow:
 * Runs a read-only frontier planner agent (defaults to Claude frontier model / opus or FACTORY_PLANNER_MODEL,
 * failing over to Cursor grok-4.7-xhigh if Claude is in cooldown) against the latest repo checkout,
 * synthesizes intent.md + spec.md, and optionally publishes the GitHub Epic and dependency-linked Sub-Issues.
 *
 * @param {{
 *   config: any, repoConfig: any, goal: string, constraints?: string, driver?: string, publish?: boolean,
 *   state?: any, logger?: any, sandboxRunner?: any, signal?: AbortSignal | null
 * }} params
 * @returns {Promise<{
 *   aborted?: boolean, driver: string, model: string | null, reply?: string, draftPlan?: null, planUpdated?: boolean,
 *   intent_md?: string, spec_md?: string, epic?: any, subtasks?: any[], created?: PublishedPlan
 * }>}
 */
export async function runResearchAndPlan({
  config,
  repoConfig,
  goal,
  constraints = "",
  driver = "auto",
  publish = true,
  state,
  logger,
  sandboxRunner,
  signal = null,
}) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);

  const { plannerDriver, plannerModel, plannerConfig } = buildPlannerRuntimeConfig(config, driver);

  const prompt = renderPrompt("planner", {
    REPO_FULL: repoFull,
    GOAL: String(goal || "").trim(),
    CONSTRAINTS: String(constraints || "None").trim(),
  });

  logger?.info("planner_start", {
    repo: repoFull,
    driver: plannerDriver,
    model: plannerModel,
    publish: Boolean(publish),
  });

  const res = await invokeAgent({
    config: plannerConfig,
    state,
    logger,
    role: "verifier",
    tier: "high",
    prompt,
    worktreePath: basePath,
    baseRepoPath: basePath,
    readOnly: true,
    allowGithubCli: true,
    ...(signal ? { signal } : {}),
    ...(sandboxRunner ? { sandboxRunner } : {}),
  });

  if (res.aborted) {
    return {
      aborted: true,
      driver: res.driver || plannerDriver,
      model: res.model || plannerModel,
      reply: "",
      draftPlan: null,
      planUpdated: false,
    };
  }

  if (!res.ok) {
    throw new Error(
      `Planner agent failed (${res.driver || plannerDriver}, exit ${res.code}): ${(res.stderr || res.stdout || "unknown error").slice(0, 600)}`
    );
  }

  const plan = extractFinalJson(res.stdout);
  if (!plan || !plan.epic?.title || !Array.isArray(plan.subtasks) || plan.subtasks.length === 0) {
    throw new Error("Planner output could not be parsed as a valid Epic + subtasks JSON plan.");
  }

  const created = publish
    ? await publishPlanToGitHub({
        repoConfig,
        plan,
        driver: res.driver,
        model: res.model,
        logger,
      })
    : { epic: null, subtasks: [] };

  return {
    driver: res.driver,
    model: res.model,
    intent_md: plan.intent_md || "",
    spec_md: plan.spec_md || "",
    epic: plan.epic,
    subtasks: plan.subtasks,
    created,
  };
}

/**
 * @typedef {{
 *   epic: { number: number | null, url: string } | null,
 *   subtasks: Array<{ id: string | null, number: number | null, title: string, url: string }>
 * }} PublishedPlan
 */

/**
 * Publish an owner-approved plan (Epic + dependency-linked Sub-Issues) to GitHub.
 *
 * @param {{ repoConfig: any, plan: any, driver?: string, model?: string | null, logger?: any }} params
 * @returns {Promise<PublishedPlan>}
 */
export async function publishPlanToGitHub({ repoConfig, plan, driver = "claude", model = null, logger }) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  if (!plan || !plan.epic?.title || !Array.isArray(plan.subtasks) || plan.subtasks.length === 0) {
    throw new Error("Cannot publish: plan must contain an epic title and at least one subtask.");
  }

  const created = { epic: null, subtasks: [] };
  const epicLabels = Array.isArray(plan.epic.labels) && plan.epic.labels.length > 0
    ? [...plan.epic.labels]
    : ["epic"];
  if (!epicLabels.includes("epic")) epicLabels.unshift("epic");

  const epicBody = [
    plan.epic.body || "",
    plan.intent_md ? `\n\n## Intent (\`intent.md\`)\n${plan.intent_md}` : "",
    plan.spec_md ? `\n\n## Technical Spec (\`spec.md\`)\n${plan.spec_md}` : "",
    `\n\n---\n_Approved by owner & generated by VerifyX AI-Native SDLC Planner (${driver}/${model || "default"})._`,
  ]
    .filter(Boolean)
    .join("");

  created.epic = await createIssue(repoConfig.owner, repoConfig.name, {
    title: plan.epic.title,
    body: epicBody,
    labels: epicLabels,
  });

  const idToIssueNum = new Map();
  for (const st of plan.subtasks) {
    let body = String(st.body || "");
    for (const [symId, num] of idToIssueNum.entries()) {
      body = body.replaceAll(new RegExp(`\\b${symId}\\b`, "g"), `#${num}`);
    }
    if (Array.isArray(st.depends_on) && st.depends_on.length > 0) {
      const depNums = st.depends_on
        .map((d) => idToIssueNum.get(d))
        .filter(Boolean);
      if (depNums.length > 0 && !/##\s*Dependencies/i.test(body)) {
        body += `\n\n## Dependencies\n${depNums.map((n) => `- #${n}`).join("\n")}`;
      }
    }
    body += `\n\nParent Epic: #${created.epic.number}`;

    const issue = await createIssue(repoConfig.owner, repoConfig.name, {
      title: st.title,
      body,
      labels: Array.isArray(st.labels) ? st.labels : ["enhancement", "priority:P2"],
    });
    if (st.id) idToIssueNum.set(st.id, issue.number);

    try {
      await linkSubIssue(repoConfig.owner, repoConfig.name, created.epic.number, issue.number);
    } catch (err) {
      logger?.warn("planner_subissue_link_failed", {
        epic: created.epic.number,
        subIssue: issue.number,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    created.subtasks.push({
      id: st.id || null,
      number: issue.number,
      title: st.title,
      url: issue.url,
    });
  }

  logger?.info("planner_published", {
    repo: repoFull,
    epic: created.epic.number,
    subtaskCount: created.subtasks.length,
  });

  return created;
}

/**
 * Interactive multi-turn Research & Planning conversation against a read-only checkout.
 * Explains research findings, compares architectural options, answers owner questions,
 * and emits an optional fenced JSON draft plan for explicit human approval before publishing.
 *
 * @param {{
 *   config: any, repoConfig: any, messages?: Array<{ role: string, text: string, ts?: string, driver?: string, model?: string }>,
 *   draftPlan?: any, driver?: string, state?: any, logger?: any, sandboxRunner?: any, signal?: AbortSignal | null
 * }} params
 */
export async function runPlannerChatTurn({
  config,
  repoConfig,
  messages = [],
  draftPlan = null,
  driver = "auto",
  state,
  logger,
  sandboxRunner,
  signal = null,
}) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);

  const { plannerDriver, plannerModel, plannerConfig } = buildPlannerRuntimeConfig(config, driver);

  const transcript = messages
    .slice(-16)
    .map((m) => `### ${m.role === "user" ? "Owner" : "Research Planner"}\n${m.text}`)
    .join("\n\n");

  const draftContext = draftPlan
    ? `\n\n## Current Draft Plan (awaiting owner approval)\nEpic: ${draftPlan.epic?.title || "Untitled"}\nSubtasks (${draftPlan.subtasks?.length || 0}):\n${(draftPlan.subtasks || []).map((s, i) => `${i + 1}. [${s.id || `S${i + 1}`}] ${s.title}`).join("\n")}`
    : "";

  const githubSnapshot = await fetchRepoIssuesSnapshot(repoConfig.owner, repoConfig.name).catch(
    () => null
  );
  const githubContext = githubSnapshot ? `\n\n${formatGithubSnapshotForPlanner(githubSnapshot)}` : "";
  const ownerInstructions = [
    ...new Set(
      messages
        .filter((message) => message.role === "user" && isOwnerInstruction(message.text))
        .map((message) => message.text.trim())
    ),
  ];
  const instructionContext = ownerInstructions.length
    ? `\n\n## Binding owner instructions\nFollow every item below. Do not drop or narrow the work because of Cloudflare subscription or quota limits unless the owner says to.\n${ownerInstructions.map((line) => `- ${line}`).join("\n")}`
    : "";

  const prompt = [
    `You are the Frontier Research & Architecture Planner for **${repoFull}** (AI-Native SDLC Phase 1 & 2).`,
    `You have **read-only** access to the live repository checkout mounted at the workspace root, AND **full authenticated GitHub CLI (\`gh\`) read/write/update/delete access** (\`gh issue list/view/create/edit/close/delete\`, \`gh api .../sub_issues\`) against **${repoFull}** (plus a pre-loaded live GitHub Epics & Issues snapshot below). Before making claims or proposals, inspect root \`AGENTS.md\` / \`CLAUDE.md\`, relevant \`packages/*/AGENTS.md\`, \`architecture/\` (including threat-model docs), \`migrations/\`, source code, routes, schemas, and tests.`,
    "",
    "## Your Role in This Interactive Session",
    "1. Research the codebase thoroughly and explain findings clearly to the owner.",
    "2. Compare architectural options and trade-offs (pros, cons, risks, affected files) and give a clear recommendation.",
    "3. Ask clarifying questions or wait for owner approval before finalizing.",
    "4. **When the owner asks for a draft plan (or revisions to the draft plan)**, provide a concise explanation AND include a final fenced ```json block with this exact schema so the UI can populate the Approval Review panel:",
    "```json",
    '{',
    '  "intent_md": "Concise markdown problem statement, goals, non-goals, and chosen approach",',
    '  "spec_md": "Technical spec with exact file paths, data models, APIs, edge cases, and test plan",',
    '  "epic": { "title": "Epic title", "body": "High-level summary", "labels": ["epic"] },',
    '  "subtasks": [',
    '    { "id": "S1", "title": "Atomic subtask title", "labels": ["enhancement", "priority:P2"], "depends_on": [], "body": "## Context\\n...\\n## Files to Modify\\n...\\n## Acceptance Criteria\\n- [ ] ...\\n## Verification\\n..." }',
    '  ]',
    '}',
    "```",
    "5. If the owner is only asking research questions or exploring options, respond in crisp Markdown WITHOUT needing to emit the JSON block yet.",
    githubContext,
    instructionContext,
    draftContext,
    "",
    "## Conversation History",
    transcript,
    "",
    "Respond to the Owner's latest message now.",
  ].join("\n");

  logger?.info("planner_chat_turn_start", {
    repo: repoFull,
    driver: plannerDriver,
    model: plannerModel,
    turns: messages.length,
  });

  const res = await invokeAgent({
    config: plannerConfig,
    state,
    logger,
    role: "verifier",
    tier: "high",
    prompt,
    worktreePath: basePath,
    baseRepoPath: basePath,
    readOnly: true,
    allowGithubCli: true,
    ...(signal ? { signal } : {}),
    ...(sandboxRunner ? { sandboxRunner } : {}),
  });

  if (res.aborted) {
    return {
      aborted: true,
      driver: res.driver || plannerDriver,
      model: res.model || plannerModel,
      reply: "",
      draftPlan,
      planUpdated: false,
    };
  }

  if (!res.ok) {
    throw new Error(
      `Research planner failed (${res.driver || plannerDriver}, exit ${res.code}): ${(res.stderr || res.stdout || "unknown error").slice(0, 600)}`
    );
  }

  const rawText = String(res.stdout || "").trim();
  const parsedPlan = extractFinalJson(rawText);
  const hasValidPlan = Boolean(
    parsedPlan && parsedPlan.epic?.title && Array.isArray(parsedPlan.subtasks) && parsedPlan.subtasks.length > 0
  );

  // Strip the trailing JSON block from the chat bubble when a valid draft plan was extracted
  const displayReply = hasValidPlan
    ? rawText.replace(/```json\s*[\s\S]*?```\s*$/i, "").trim() ||
      `Draft plan updated: **${parsedPlan.epic.title}** (${parsedPlan.subtasks.length} subtasks). Review it in the Approval panel on the right and click **Approve & Publish to GitHub** when ready.`
    : rawText;

  return {
    driver: res.driver || plannerDriver,
    model: res.model || plannerModel,
    reply: displayReply,
    draftPlan: hasValidPlan
      ? {
          driver: res.driver || plannerDriver,
          model: res.model || plannerModel,
          intent_md: parsedPlan.intent_md || "",
          spec_md: parsedPlan.spec_md || "",
          epic: parsedPlan.epic,
          subtasks: parsedPlan.subtasks,
        }
      : draftPlan,
    planUpdated: hasValidPlan,
  };
}

/**
 * Auto-Clarify an unclear/underspecified GitHub issue using the Frontier Research & Plan Agent
 * (read-only against the live repo) before burning an implementer turn.
 */
export async function clarifyUnclearIssue({
  config,
  repoConfig,
  issue,
  readinessWarnings = [],
  state,
  logger,
  sandboxRunner,
}) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);

  const { plannerDriver, plannerModel, plannerConfig } = buildPlannerRuntimeConfig(config, "auto");

  const prompt = [
    `# Role: Frontier Research & Plan Issue Clarifier (Read-Only) — ${repoFull}`,
    `GitHub issue #${issue.number} failed the Issue Readiness pre-check (${readinessWarnings.join(", ") || "underspecified"}).`,
    "",
    "Inspect `AGENTS.md`, relevant `packages/*/AGENTS.md`, existing routes, schemas, migrations, and tests in this read-only checkout.",
    "Resolve technical ambiguities using the repo's established conventions so the autonomous coding agent can implement the issue cleanly WITHOUT stalling.",
    "ONLY set `status: \"needs_owner_approval\"` if there is a genuine breaking product/security/API decision that cannot be inferred from the codebase.",
    "",
    `## Target Issue (#${issue.number})`,
    `**Title:** ${issue.title}`,
    `**Labels:** ${(issue.labels || []).join(", ")}`,
    "",
    issue.body || "(empty body)",
    "",
    "End your response with a single fenced ```json block:",
    "```json",
    "{",
    '  "status": "clarified | needs_owner_approval",',
    '  "clarified_markdown": "## Resolved Technical Decisions\\n- ...\\n\\n## Files to Modify\\n- `path/to/file.ts`\\n\\n## Acceptance criteria\\n- [ ] ...\\n\\n## Verification\\n- ...",',
    '  "decision_needed": "Only populated if status is needs_owner_approval"',
    "}",
    "```",
  ].join("\n");

  logger?.info("planner_auto_clarify_start", {
    repo: repoFull,
    issue: issue.number,
    warnings: readinessWarnings,
    driver: plannerDriver,
    model: plannerModel,
  });

  const res = await invokeAgent({
    config: plannerConfig,
    state,
    logger,
    role: "verifier",
    tier: "high",
    prompt,
    worktreePath: basePath,
    baseRepoPath: basePath,
    readOnly: true,
    allowGithubCli: false,
    ...(sandboxRunner ? { sandboxRunner } : {}),
  });

  if (!res.ok) {
    return { clarified: false, needsApproval: false, error: (res.stderr || res.stdout || "planner failed").slice(0, 300) };
  }

  const parsed = extractFinalJson(res.stdout);
  if (!parsed) {
    return { clarified: false, needsApproval: false, error: "malformed_clarifier_json" };
  }

  if (parsed.status === "needs_owner_approval") {
    return {
      clarified: false,
      needsApproval: true,
      decisionNeeded: String(parsed.decision_needed || "Issue requires owner product/architecture decision."),
      driver: res.driver || plannerDriver,
      model: res.model || plannerModel || "default",
    };
  }

  return {
    clarified: Boolean(parsed.clarified_markdown),
    needsApproval: false,
    markdown: String(parsed.clarified_markdown || "").trim(),
    driver: res.driver || plannerDriver,
    model: res.model || plannerModel || "default",
  };
}

