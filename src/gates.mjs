import os from "node:os";
import { CRITERIA_FILE, criteriaFromBrief, criteriaGap, mergeStatuses, readBackCriteria } from "./criteria.mjs";
import { captureUiScreenshots, screenshotsSection } from "./ui-screenshots.mjs";
import { appCheckSection, runAppCheck } from "./app-check.mjs";
import { holdoutSection, runHoldoutScenarios } from "./holdout.mjs";
import { acceptMovedCriteria, categorizeFinding, checkFindings, citedSnippets, dropUnfixableFindings, recordFindingStats } from "./finding-check.mjs";
import { findUnwiredExports } from "./wiring-check.mjs";
import { projectRules, semgrepRuleCount } from "./project-rules.mjs";
import { recordRuleActivity, retiredSemgrepIds, semgrepRuleIdsFromOutput, suppressedRuleIds } from "./rule-store.mjs";
import fs from "node:fs";
import { runCmd } from "./exec.mjs";
import path from "node:path";
import { FACTORY_ROOT, renderPrompt } from "./config.mjs";
import { LessonsAndEvalsStore } from "./lessons.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { updateIssuePipeline, upsertPipelineCheck } from "./drivers/stream-tracker.mjs";
import { checkForbiddenGateFiles } from "./policy.mjs";
import { selectModelTier } from "./scheduler.mjs";
import { renderAffectedTestCommand } from "./scoped-tests.mjs";
import {
  buildSecurityReviewInstructions,
  combineSecurityVerdicts,
  resolveSecurityReviewDrivers,
  scanDiffSecurity,
  SecurityAuditLog,
} from "./security-gate.mjs";

/**
 * Extract the last JSON block from model output (prefers fenced ```json ... ``` blocks).
 * Fails closed (returns null) if no valid JSON object is found.
 */
// Criteria only a deployed system can show: live measurements, production metrics, real tenants.
const POST_DEPLOY_HINT = /\b(measur\w*|latency|p\d{2}|throughput|in production|production (?:traffic|metrics|tenants?|data)|after (?:deploy\w*|release|rollout)|post-deploy\w*|live (?:traffic|tenants?|environment|users?|system)|real (?:tenants?|users?|traffic)|dashboards?|monitor\w*|staging|canary|load[- ]test\w*|benchmark\w*)\b/i;
// Stricter: a measurement on a live system (safe to treat as after-deploy even if a verifier said FAIL).
const LIVE_MEASUREMENT = /\b(measur\w+|benchmark\w*|load[- ]test\w*)\b/i;
const LIVE_CONTEXT = /\b(production|tenants?|regions?|before and after|live|real|deployed|staging|canary)\b/i;

export function isPostDeployCriterion(text) {
  return POST_DEPLOY_HINT.test(String(text || ""));
}

export function isLiveMeasurementCriterion(text) {
  const t = String(text || "");
  return LIVE_MEASUREMENT.test(t) && LIVE_CONTEXT.test(t);
}

/**
 * Criterion status: PASS, FAIL, or DEFERRED ("after deploy") for checks only a deployed system can show.
 * DEFERRED is accepted only for such criteria (so code deliverables cannot be deferred), and a live
 * measurement a verifier marked FAIL becomes DEFERRED, because no code change can produce it.
 */
export function criterionStatus(c) {
  const st = String(c?.status || "").toUpperCase();
  if (st === "PASS") return "PASS";
  if (st === "DEFERRED") return isPostDeployCriterion(c?.criterion) ? "DEFERRED" : "FAIL";
  return isLiveMeasurementCriterion(c?.criterion) ? "DEFERRED" : "FAIL";
}

/**
 * The example JSON from a prompt (echoed by a CLI, or copied by a model) is not an answer:
 * enum placeholders like "completed | already_completed | blocked" or the template's own wording.
 */
export function looksLikeSchemaTemplate(obj) {
  return Object.values(obj || {}).some(
    (v) =>
      typeof v === "string" &&
      (/^\s*[A-Za-z_]+(?:\s*\|\s*[A-Za-z_]+){1,}\s*$/.test(v) || /^One concise paragraph describing/.test(v.trim()))
  );
}

export function extractFinalJson(text) {
  if (!text || typeof text !== "string") return null;

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const candidate = fencedMatches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !looksLikeSchemaTemplate(parsed)) {
        return parsed;
      }
    } catch {
      // Keep checking earlier blocks
    }
  }

  // Fallback: try parsing entire output as JSON
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !looksLikeSchemaTemplate(parsed)) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Fail-closed validation of Independent Verifier JSON output.
 * Even if the model wrote verdict="PASS", any FAIL criterion or major/blocker defect
 * overrides the verdict to FAIL.
 */
export function validateVerifierVerdict(parsed) {
  if (!parsed || typeof parsed !== "object") {
    return {
      verdict: "FAIL",
      summary: "Verifier output could not be parsed as valid JSON (fail closed).",
      criteria: [],
      defects: [
        {
          severity: "blocker",
          file: "",
          line: 0,
          issue: "Malformed verifier response",
          required_fix: "Re-run verification",
        },
      ],
    };
  }

  const criteria = (Array.isArray(parsed.criteria) ? parsed.criteria : []).map((c) => {
    const status = criterionStatus(c);
    const wasDeferredByRule = status === "DEFERRED" && String(c?.status || "").toUpperCase() !== "DEFERRED";
    return { ...c, status, ...(wasDeferredByRule ? { evidence: `After deploy (needs a live system): ${String(c?.evidence || "").trim()}`.trim() } : {}) };
  });
  const defects = Array.isArray(parsed.defects) ? parsed.defects : [];

  const hasFailedCriterion = criteria.some((c) => c.status === "FAIL");
  const hasSeriousDefect = defects.some((d) =>
    ["blocker", "major"].includes(String(d?.severity).toLowerCase())
  );
  const rawVerdict = String(parsed.verdict || "").trim().toUpperCase();
  const rawPass = ["PASS", "PASSED", "APPROVED", "CONDITIONAL_PASS", "PASS_WITH_MINOR"].includes(
    rawVerdict
  );
  const passed = rawPass && !hasFailedCriterion && !hasSeriousDefect;
  const summaryText = typeof parsed.summary === "string" ? parsed.summary.trim() : "";

  // If the reviewer returned FAIL with 0 defects and all criteria PASS, synthesize a defect
  // from its summary so the Fixer agent knows exactly what to address instead of stalling blindly.
  const normalizedDefects =
    !passed && defects.length === 0 && !hasFailedCriterion && summaryText
      ? [
          {
            severity: "major",
            file: "",
            line: 0,
            issue: summaryText.slice(0, 400),
            required_fix: "Address the reviewer concern described above and re-verify.",
          },
        ]
      : defects;

  return {
    verdict: passed ? "PASS" : "FAIL",
    summary: summaryText,
    criteria,
    defects: normalizedDefects,
    deferred: criteria.filter((c) => c.status === "DEFERRED").map((c) => ({ criterion: String(c.criterion || ""), evidence: String(c.evidence || "") })),
  };
}

/**
 * Extract high-signal failure lines (Vitest FAIL/AssertionError, TS errors,
 * timeout diagnostics) to the top of a failed Gate A check output so fixers
 * don't have to re-run tests just to find what failed beneath verbose JSON logs.
 */
export function extractFailureSummary(rawOutput, maxChars = 5000) {
  const text = String(rawOutput || "")
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .trim();
  if (!text) return "";
  const lines = text.split(/\r?\n/);
  const isNoisyJsonLog = (line) => /^\s*\{"(?:level|ts|time)":/.test(line);
  const testFileIn = (line) =>
    line.match(/\b((?:packages|apps|src|test)\/[a-zA-Z0-9._/-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/)?.[1] || "";

  const failIdx = [];
  const assertIdx = [];
  const otherIdx = [];
  const alwaysIdx = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isNoisyJsonLog(line)) continue;
    if (/timed out after/i.test(line) || /^ERROR: Gate A check/.test(line)) alwaysIdx.push(i);
    else if (/^\s*FAIL\s+\S/.test(line) || /Failed Tests/.test(line)) failIdx.push(i);
    else if (/^\s*AssertionError:/.test(line) || /^\s*error TS\d+:/.test(line)) assertIdx.push(i);
    else if (/^\s*(?:TypeError|ReferenceError|SyntaxError):/.test(line)) otherIdx.push(i);
  }

  let chosen = failIdx.slice(-3);
  if (chosen.length === 0) chosen = assertIdx.slice(-2);
  if (chosen.length === 0) chosen = otherIdx.slice(-2);
  chosen = [...new Set([...chosen, ...alwaysIdx])].sort((a, b) => a - b);

  const highlights = [];
  const seen = new Set();
  const failingFiles = [];
  const failingFileSeen = new Set();
  const pushLine = (line) => {
    if (!line.trim() || isNoisyJsonLog(line) || seen.has(line)) return;
    seen.add(line);
    highlights.push(line);
  };

  for (let n = 0; n < chosen.length; n++) {
    const start = chosen[n];
    const next = chosen[n + 1] ?? Math.min(lines.length, start + 24);
    const end = Math.min(next, start + 24, lines.length);
    for (let j = start; j < end; j++) pushLine(lines[j]);
    const file = testFileIn(lines[start] || "");
    if (file && !failingFileSeen.has(file)) {
      failingFileSeen.add(file);
      failingFiles.push(file);
    }
  }

  for (const line of lines) {
    if (/^\s*(?:Test Files|Tests)\b/.test(line)) pushLine(line);
  }

  const cleanTail = lines.filter((line) => line.trim() && !isNoisyJsonLog(line)).join("\n");
  if (highlights.length === 0) return cleanTail.slice(-maxChars);

  const filesNewestFirst = [...failingFiles].reverse();
  const fileHeader =
    filesNewestFirst.length > 0
      ? `=== FAILING TEST FILES (Re-run only these) ===\n${filesNewestFirst
          .slice(0, 8)
          .map((file) => `- ${file}  (verify with: vp test ${file})`)
          .join("\n")}\n\n`
      : "";
  const summary = `${fileHeader}=== EXTRACTED FAILURE SUMMARY ===\n${highlights.join("\n")}`;
  const tail = `\n\n=== TAIL OUTPUT ===\n${cleanTail.slice(-600)}`;
  return `${summary}${tail}`.slice(0, maxChars);
}

const HEAVY_GATE_CHECKS_RE = /^(?:affected-typecheck|affected-test|affected-audits|typecheck|test)$/i;

export function isSuspiciouslyFastGateFailure(checkName, durationMs, passed) {
  return !passed && Number(durationMs) >= 0 && Number(durationMs) < 200 && HEAVY_GATE_CHECKS_RE.test(String(checkName || ""));
}

export function isInfraGateFailure(text = "", { checkName = "", durationMs = null, passed = false } = {}) {
  if (durationMs !== null && isSuspiciouslyFastGateFailure(checkName, durationMs, passed)) {
    return true;
  }
  const s = String(text || "");
  return (
    /\b(?:SIGKILL|SIGTERM|ENOMEM|EAGAIN|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/i.test(s) ||
    /failed to create new OS thread|JavaScript heap out of memory|fatal error: runtime: out of memory|pthread_create failed|Killed\s*$/im.test(
      s
    ) ||
    /ENOENT.*(?:vf-pkg-plan\.json|node_modules)|No such file or directory.*vf-pkg-plan\.json/i.test(s)
  );
}

/**
 * Gate A: Deterministic local checks mirroring `.github/workflows/verify.yml`
 * (or repo-specific checks for agentd/playground/www). Zero LLM tokens spent.
 */
export async function runGateA({
  config,
  repoConfig,
  issue,
  worktreePath,
  baseRepoPath,
  changedFiles,
  logger,
  cycle = 1,
  sandboxRunner = runInSandbox,
  extraEnv = null,
  onlyChecks = null,
  skipChecks = null,
  enforceSize = false,
  _lowConcurrencyRetry = false,
}) {
  const results = [];

  // 0. Programmatic anti-tamper check before running tests
  const gateIntegrity = checkForbiddenGateFiles({
    repoConfig,
    issueLabels: issue.labels,
    changedFiles,
  });
  // Forbidden CI/config edits are reverted to main instead of costing fix attempts (an issue that really is CI
  // work needs the ci/tooling label). FACTORY_REVERT_FORBIDDEN=false keeps the old fail-and-fix behaviour.
  if (!gateIntegrity.ok && process.env.FACTORY_REVERT_FORBIDDEN !== "false" && worktreePath) {
    const base = `origin/${repoConfig.defaultBranch || "main"}`;
    const reverted = [];
    for (const f of gateIntegrity.violations) {
      const onMain = await runCmd("git", ["-C", worktreePath, "cat-file", "-e", `${base}:${f}`]);
      const res = onMain.code === 0
        ? await runCmd("git", ["-C", worktreePath, "checkout", base, "--", f])
        : await runCmd("git", ["-C", worktreePath, "rm", "-q", "-f", "--cached", "--ignore-unmatch", "--", f]).then(() => {
            fs.rmSync(path.join(worktreePath, f), { force: true });
            return { code: 0 };
          });
      if (res.code === 0) reverted.push(f);
    }
    if (reverted.length === gateIntegrity.violations.length) {
      logger?.warn?.("gate_integrity_reverted", { issue: issue.number, files: reverted });
      changedFiles = changedFiles.filter((f) => !reverted.includes(f));
      gateIntegrity.ok = true;
    }
  }
  // Agent guide files (AGENTS.md, CLAUDE.md, .mcp.json) are protected the same way: the Security Gate rejects a
  // change to them on an issue without the ci, tooling or security-config label. Telling the agents so was not
  // enough: on #1130 a rework edited two package guides, the Security Gate blocked the change, and the issue
  // stopped "after 2 cycles" with correct code. The edits are put back to the default branch here, before any
  // check runs, and listed so they can be made in a change that is allowed to carry them.
  {
    const reverted = await revertProtectedGuides({ worktreePath, repoConfig, issue, changedFiles, logger });
    if (reverted.length > 0) changedFiles = changedFiles.filter((f) => !reverted.includes(f));
  }
  if (!gateIntegrity.ok) {
    return {
      passed: false,
      results: [
        {
          name: "gate-integrity",
          passed: false,
          durationMs: 0,
          output: `Forbidden gate/config files modified without ci/tooling label: ${gateIntegrity.violations.join(", ")}`,
        },
      ],
    };
  }

  // Size budget on the first build: one PR stays reviewable; the rest becomes follow-up issues (split_off).
  if (enforceSize && worktreePath) {
    // After a review cycle the limit is higher (FACTORY_PR_MAX_LINES_REWORK_FACTOR, default 1.5): what a reviewer asked
    // to be added or restored must not be cut again to fit. #1093 went round for a day: the size fix removed the
    // invite form's organization fields, the review failed the change for the missing fields, the rework restored
    // them, and the size check failed it again.
    const baseLimit = Number(process.env.FACTORY_PR_MAX_LINES ?? 1200);
    const sizeLimit = cycle > 1 ? Math.round(baseLimit * (Number(process.env.FACTORY_PR_MAX_LINES_REWORK_FACTOR) || 1.5)) : baseLimit;
    const lines = sizeLimit > 0 && !(issue.labels || []).includes("large-change-ok") ? await countChangedLines(worktreePath, repoConfig) : 0;
    if (sizeLimit > 0 && lines > sizeLimit) {
      return {
        passed: false,
        results: [
          {
            name: "change-size",
            passed: false,
            durationMs: 0,
            output: `This change is ${lines} lines (limit ${sizeLimit}, not counting tests, docs, generated and lock files). Keep the first shippable part in this PR and list the rest in "split_off" so it becomes follow-up issues. Move whole acceptance criteria to split_off and name them there; never remove or weaken behaviour that a criterion kept in this PR requires, or that a reviewer asked for: the review fails the change for it.`,
          },
        ],
      };
    }
  }

  // Research-owned paths (architecture design documents): coding agents must not edit them.
  const researchOwned = (issue.labels || []).includes("research-approved") ? [] : researchOwnedViolations(repoConfig, changedFiles);
  if (researchOwned.length > 0) {
    return {
      passed: false,
      results: [
        {
          name: "research-owned-files",
          passed: false,
          durationMs: 0,
          output: `These files belong to the research agents (design documents), not to a coding task. Revert your changes to them and list the needed design change as a follow-up: ${researchOwned.join(", ")}`,
        },
      ],
    };
  }

  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const gateAPrefix = cycle > 1 ? "Re-verify Gate A (after Gate B fix)" : "Gate A";
  const checks = (repoConfig.gateACommands ?? [])
    .filter((check) => (!onlyChecks || onlyChecks.includes(check.name)) && !(skipChecks || []).includes(check.name))
    .map((check) => (check.name === "affected-test" ? { ...check, cmd: renderAffectedTestCommand() } : check));
  const semgrep = semgrepCheck(repoConfig, { excludeRules: retiredSemgrepIds(config?.runtime?.stateFile, repoFull) });
  // First, not last: it takes seconds and needs no install, so a rule finding does not wait for the slow checks.
  if (semgrep && (!onlyChecks || onlyChecks.includes(semgrep.name)) && !(skipChecks || []).includes(semgrep.name)) checks.unshift(semgrep);
  const manifestChanged = (changedFiles ?? []).some((f) =>
    /(?:^|\/)(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|go\.mod|go\.sum)$/.test(f)
  );
  updateIssuePipeline(repoFull, issue.number, {
    phase: "gate_a",
    currentStep: `${gateAPrefix}: running ${checks.length} checks in single container`,
    checks: checks.map((c) => ({ name: c.name, status: "pending", durationMs: null })),
  });

  // Batch install (skipped when node_modules already exists and no manifest changed) + all Gate A checks
  // into a SINGLE Docker container invocation to eliminate 7x cold container startup overhead.
  const b64 = (s) => Buffer.from(String(s || ""), "utf8").toString("base64");
  const scriptLines = [
    "set +e",
    "set -uo pipefail",
    // Portable helpers: BSD/macOS `date` has no %N (prints a literal "3N"), and macOS ships no
    // `timeout` (Homebrew installs `gtimeout`); without them local-mode Gate A always failed on a Mac.
    "_vf_now_ms() { local t; t=$(date +%s%3N 2>/dev/null); case \"$t\" in ''|*[!0-9]*) echo $(( $(date +%s) * 1000 ));; *) echo \"$t\";; esac; }",
    "_vf_timeout() { if command -v timeout >/dev/null 2>&1; then timeout \"$@\"; elif command -v gtimeout >/dev/null 2>&1; then gtimeout \"$@\"; else shift 3; \"$@\"; fi; }",
    "export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0='*'",
  ];

  if (repoConfig.installCmd) {
    const isGoInstall = /\bgo\s+mod\b/.test(repoConfig.installCmd);
    // Install when there is no node_modules, when the change touched a manifest, and when the lock file is not the one
    // the installed packages came from. A worktree that is reused after the default branch's lock file moved (a rebase,
    // a pre-warmed checkout) otherwise keeps stale packages, and checks fail in code the change never touched: on
    // Sigilen four issues were stopped by dashboard type errors that a clean checkout of main does not have.
    const installCheck = isGoInstall || manifestChanged
      ? "true"
      : '[ ! -d node_modules ] || [ "$(_vf_lock_hash)" != "$(cat node_modules/.vf-lock-hash 2>/dev/null)" ]';
    scriptLines.push(
      `_vf_lock_hash() { cat pnpm-lock.yaml package-lock.json yarn.lock 2>/dev/null | sha256sum | cut -d' ' -f1; }`,
      `if ${installCheck}; then`,
      `  echo "@@GATE_START:install@@"`,
      `  _t0=$(_vf_now_ms)`,
      `  bash -euo pipefail -c "$(printf '%s' '${b64(repoConfig.installCmd)}' | base64 -d)"`,
      `  _rc=$?`,
      `  _t1=$(_vf_now_ms)`,
      `  echo "@@GATE_DONE:install:$_rc:$((_t1-_t0))@@"`,
      `  if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi`,
      `  if [ -d node_modules ]; then _vf_lock_hash > node_modules/.vf-lock-hash 2>/dev/null || true; fi`,
      `fi`
    );
  }

  // Regenerated artifacts (e.g. Sigilen tenant-migrations.generated.ts) before checks so a
  // forgotten codegen after editing migrations/*.sql does not burn Gate A fix retries (#457).
  const regenCmds = generatedFilesRegenCommands(repoConfig);
  if (regenCmds.length > 0) {
    scriptLines.push(
      `echo "@@GATE_START:gate-a-codegen@@"`,
      `_t0=$(_vf_now_ms)`,
      `bash -euo pipefail -c "$(printf '%s' '${b64(regenCmds.join(" && "))}' | base64 -d)"`,
      `_rc=$?`,
      `_t1=$(_vf_now_ms)`,
      `echo "@@GATE_DONE:gate-a-codegen:$_rc:$((_t1-_t0))@@"`,
      `if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi`
    );
  }

  if (repoConfig.gateAPrepareCmd) {
    scriptLines.push(
      `echo "@@GATE_START:gate-a-prepare@@"`,
      `_t0=$(_vf_now_ms)`,
      `bash -euo pipefail -c "$(printf '%s' '${b64(repoConfig.gateAPrepareCmd)}' | base64 -d)"`,
      `_rc=$?`,
      `_t1=$(_vf_now_ms)`,
      `echo "@@GATE_DONE:gate-a-prepare:$_rc:$((_t1-_t0))@@"`,
      `if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi`
    );
  }

  // Group contiguous parallel checks together so fast sequential checks fail-fast first,
  // while heavy independent checks (affected-typecheck, affected-test, affected-audits)
  // execute concurrently inside the same container.
  // Every check runs, and all failures are reported together. Stopping at the first failure meant a lint error,
  // a type error and a failing test each cost their own fixer run and one of the three retries.
  // FACTORY_GATE_A_COLLECT=false returns to stopping at the first failure.
  const collect = process.env.FACTORY_GATE_A_COLLECT !== "false";
  const onFail = (rcExpr) => (collect ? `_vf_failed=1` : `exit ${rcExpr}`);
  // "final" checks repeat what CI runs in full (the whole test run of the affected packages, the repository's own
  // script tests). They are slow, so they run last and only when everything before them passed.
  const finalChecks = checks.filter((c) => c.final);
  scriptLines.push(`_vf_failed=0`);
  const groups = [];
  for (const check of checks.filter((c) => !c.final)) {
    if (check.parallel && groups.length > 0 && groups[groups.length - 1].parallel) {
      groups[groups.length - 1].checks.push(check);
    } else {
      groups.push({ parallel: Boolean(check.parallel), checks: [check] });
    }
  }

  let pIdx = 0;
  for (const group of groups) {
    if (!group.parallel || group.checks.length === 1) {
      for (const check of group.checks) {
        const timeoutSec = Math.max(30, Number(check.timeoutSec) || 300);
        scriptLines.push(
          `echo "@@GATE_START:${check.name}@@"`,
          `_t0=$(_vf_now_ms)`,
          `_vf_timeout --signal=TERM --kill-after=15s ${timeoutSec}s bash -euo pipefail -c "$(printf '%s' '${b64(check.cmd)}' | base64 -d)"`,
          `_rc=$?`,
          `if [ "$_rc" -eq 124 ]; then echo "ERROR: Gate A check '${check.name}' timed out after ${timeoutSec}s (likely a hung test, unclosed timer/handle, or infinite loop)."; fi`,
          `_t1=$(_vf_now_ms)`,
          `echo "@@GATE_DONE:${check.name}:$_rc:$((_t1-_t0))@@"`,
          `if [ "$_rc" -ne 0 ]; then ${onFail('"$_rc"')}; fi`
        );
      }
    } else {
      scriptLines.push(`_p_pids=()`, `_p_fail=0`);
      for (const check of group.checks) {
        const idx = ++pIdx;
        const timeoutSec = Math.max(30, Number(check.timeoutSec) || 300);
        const logFile = `/tmp/gate-par-${idx}.log`;
        scriptLines.push(
          `(` +
            `echo "@@GATE_START:${check.name}@@"; ` +
            `_t0=$(_vf_now_ms); ` +
            `_vf_timeout --signal=TERM --kill-after=15s ${timeoutSec}s bash -euo pipefail -c "$(printf '%s' '${b64(check.cmd)}' | base64 -d)" >"${logFile}" 2>&1; ` +
            `_rc=$?; ` +
            `if [ "$_rc" -eq 124 ]; then echo "ERROR: Gate A check '${check.name}' timed out after ${timeoutSec}s (likely a hung test, unclosed timer/handle, or infinite loop)." >>"${logFile}"; fi; ` +
            `_t1=$(_vf_now_ms); ` +
            `_b64=$(tail -c 24000 "${logFile}" 2>/dev/null | base64 -w 0 2>/dev/null || tail -c 24000 "${logFile}" 2>/dev/null | base64 | tr -d '\\n'); ` +
            `echo "@@GATE_LOG_B64:${check.name}:$_b64@@"; ` +
            `echo "@@GATE_DONE:${check.name}:$_rc:$((_t1-_t0))@@"; ` +
            `rm -f "${logFile}"; ` +
            `exit "$_rc"` +
          `) &`,
          `_p_pids+=($!)`
        );
      }
      scriptLines.push(
        `for _pid in "\${_p_pids[@]}"; do`,
        `  if ! wait "$_pid"; then _p_fail=1; fi`,
        `done`,
        `if [ "$_p_fail" -ne 0 ]; then ${onFail("1")}; fi`
      );
    }
  }
  if (finalChecks.length > 0) {
    scriptLines.push(`if [ "$_vf_failed" -eq 0 ]; then`);
    for (const check of finalChecks) {
      const timeoutSec = Math.max(30, Number(check.timeoutSec) || 900);
      scriptLines.push(
        `echo "@@GATE_START:${check.name}@@"`,
        `_t0=$(_vf_now_ms)`,
        `_vf_timeout --signal=TERM --kill-after=15s ${timeoutSec}s bash -euo pipefail -c "$(printf '%s' '${b64(check.cmd)}' | base64 -d)"`,
        `_rc=$?`,
        `if [ "$_rc" -eq 124 ]; then echo "ERROR: Gate A check '${check.name}' timed out after ${timeoutSec}s."; fi`,
        `_t1=$(_vf_now_ms)`,
        `echo "@@GATE_DONE:${check.name}:$_rc:$((_t1-_t0))@@"`,
        `if [ "$_rc" -ne 0 ]; then ${onFail('"$_rc"')}; fi`
      );
    }
    scriptLines.push(`fi`);
  }
  scriptLines.push(`if [ "$_vf_failed" -ne 0 ]; then exit 1; fi`);

  const checkBuffers = new Map();
  let activeCheckName = null;

  const handleBatchLine = (line) => {
    const startMatch = line.match(/^@@GATE_START:([^@]+)@@$/);
    if (startMatch) {
      const startedName = startMatch[1];
      activeCheckName = startedName;
      checkBuffers.set(startedName, []);
      if (startedName === "install") {
        logger?.info("gate_a_install_start", { repo: repoConfig.name, issue: issue.number });
        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_a",
          currentStep: `${gateAPrefix}: installing dependencies`,
        });
      } else {
        logger?.info("gate_a_check_start", { check: startedName, issue: issue.number });
        // The Factory Bugbot's rule check runs last; show it as its own step while it runs.
        updateIssuePipeline(
          repoFull,
          issue.number,
          startedName === "semgrep-rules"
            ? { phase: "bugbot", currentStep: `Factory Bugbot: checking ${semgrepRuleCount(repoConfig)} rules on the lines this change adds` }
            : { phase: "gate_a", currentStep: `${gateAPrefix}: ${startedName}` }
        );
        upsertPipelineCheck(repoFull, issue.number, {
          name: startedName,
          status: "running",
          durationMs: null,
        });
      }
      return;
    }

    const logB64Match = line.match(/^@@GATE_LOG_B64:([^:]+):([^@]*)@@$/);
    if (logB64Match) {
      const name = logB64Match[1];
      const decoded = logB64Match[2]
        ? Buffer.from(logB64Match[2], "base64").toString("utf8")
        : "";
      checkBuffers.set(name, [decoded]);
      return;
    }

    const doneMatch = line.match(/^@@GATE_DONE:([^:]+):(-?\d+):(-?\d+)@@$/);
    if (doneMatch) {
      const name = doneMatch[1];
      const rc = Number.parseInt(doneMatch[2], 10);
      const dur = Math.max(0, Number.parseInt(doneMatch[3], 10) || 0);
      const passed = rc === 0;
      const out = (checkBuffers.get(name) || []).join("\n").trim();
      if (name !== "install") {
        upsertPipelineCheck(repoFull, issue.number, {
          name,
          status: passed ? "passed" : "failed",
          durationMs: dur,
        });
        logger?.info("gate_a_check_done", { check: name, passed, durationMs: dur });
        if (isSuspiciouslyFastGateFailure(name, dur, passed)) {
          logger?.warn("gate_a_infra_anomaly", {
            check: name,
            issue: issue.number,
            durationMs: dur,
            reason: "sub_200ms_heavy_check_failure",
            outputPreview: out.slice(-400),
          });
        }
      }
      if (name === "semgrep-rules") {
        const fired = passed ? [] : semgrepRuleIdsFromOutput(out);
        recordRuleActivity(config?.runtime?.stateFile, repoFull, "semgrep", fired);
        updateIssuePipeline(repoFull, issue.number, { semgrepFindings: fired.length, semgrepFired: [...new Set(fired)].slice(0, 6) });
      }
      if (name !== "install" || !passed) {
        results.push({
          name,
          passed,
          durationMs: dur,
          infraAnomaly: isSuspiciouslyFastGateFailure(name, dur, passed),
          output: passed ? out.slice(-600) : extractFailureSummary(out, 5000),
        });
      }
      if (activeCheckName === name) activeCheckName = null;
      return;
    }

    if (activeCheckName) {
      const buf = checkBuffers.get(activeCheckName);
      if (buf) {
        buf.push(line);
        if (buf.length > 1500) buf.splice(0, buf.length - 1500);
      }
    }
  };

  const batchRes = await sandboxRunner({
    runtime: config.runtime,
    worktreePath,
    baseRepoPath,
    shellCmd: scriptLines.join("\n"),
    readOnly: false,
    extraEnv,
    timeoutMs: 25 * 60 * 1000,
    onStdoutLine: handleBatchLine,
  });

  if (batchRes.code !== 0) {
    // If the container failed before emitting a GATE_DONE marker (e.g. stderr-only failure or timeout),
    // attach combined stdout+stderr to the active check so the fixer gets full error context.
    const alreadyHasFailure = results.some((r) => !r.passed);
    if (!alreadyHasFailure) {
      const cleanedStdout = String(batchRes.stdout || "")
        .split(/\r?\n/)
        .filter((l) => !/^@@GATE_(?:START|DONE|LOG_B64):/.test(l))
        .join("\n");
      const combined = `${cleanedStdout}\n${batchRes.stderr || ""}`.trim();
      results.push({
        name: activeCheckName || "gate-a-batch",
        passed: false,
        durationMs: batchRes.durationMs || 0,
        output: extractFailureSummary(combined, 5000),
      });
    } else if (batchRes.stderr?.trim()) {
      const failed = results.find((r) => !r.passed);
      if (failed) {
        failed.output = extractFailureSummary(`${failed.output}\n${batchRes.stderr}`, 5000);
      }
    }

    // Self-healing infra classifier: if Gate A died from OOM/SIGTERM/EAGAIN/thread-limit,
    // automatically retry once at workspace_concurrency=1 without burning Fixer LLM tokens!
    const failedStep = results.find((r) => !r.passed);
    if (
      !_lowConcurrencyRetry &&
      isInfraGateFailure(`${failedStep?.output || ""}\n${batchRes.stderr || ""}`)
    ) {
      logger?.warn("gate_a_infra_auto_retry", {
        issue: issue.number,
        check: failedStep?.name || activeCheckName || "gate-a-batch",
      });
      return runGateA({
        config,
        repoConfig,
        issue,
        worktreePath,
        baseRepoPath,
        changedFiles,
        logger,
        cycle,
        sandboxRunner,
        extraEnv: {
          npm_config_workspace_concurrency: "1",
          VITEST_MAX_WORKERS: "1",
          GOMAXPROCS: "2",
        },
        onlyChecks,
        skipChecks,
        _lowConcurrencyRetry: true,
      });
    }

    return { passed: false, results };
  }

  return { passed: true, results };
}

export function formatGateASummary(gateA) {
  return gateA.results
    .map((r) => `- **${r.name}**: ${r.passed ? "PASS" : "FAIL"} (${Math.round(r.durationMs / 1000)}s)`)
    .join("\n");
}

/**
 * Gate B: Independent Verifier in a fresh, read-only container (:ro mount in Docker).
 */
/**
 * What an earlier review of the same change found, for the next reviewer. A re-review used to start from nothing:
 * it could pass over the defects that were fixed and raise an entirely new set, so a change could be rejected
 * cycle after cycle for different reasons.
 * @param {any} verdict the earlier FAIL verdict ({ summary, defects })
 */
/**
 * Changed files that are agent guides or agent configuration, on an issue that is not allowed to change them.
 * @param {{ changedFiles?: string[], issueLabels?: string[] }} input
 */
export function protectedGuideEdits({ changedFiles = [], issueLabels = [] }) {
  const labels = new Set(issueLabels || []);
  if (labels.has("ci") || labels.has("tooling") || labels.has("security-config")) return [];
  return (changedFiles || []).filter((f) => ["AGENTS.md", "CLAUDE.md", ".mcp.json"].includes(String(f).split("/").pop()));
}

/**
 * Put protected guide edits back to the default branch (see protectedGuideEdits). Returns the files that were
 * put back. Used before the checks and again before the review, because a resumed issue can skip the checks.
 * @param {{ worktreePath?: string, repoConfig: any, issue: any, changedFiles?: string[], logger?: any, run?: typeof runCmd }} input
 */
export async function revertProtectedGuides({ worktreePath, repoConfig, issue, changedFiles = [], logger = null, run = runCmd }) {
  if (process.env.FACTORY_REVERT_FORBIDDEN === "false" || !worktreePath) return [];
  const guides = protectedGuideEdits({ changedFiles, issueLabels: issue?.labels });
  if (guides.length === 0) return [];
  const base = `origin/${repoConfig?.defaultBranch || "main"}`;
  const reverted = [];
  for (const f of guides) {
    const onMain = await run("git", ["-C", worktreePath, "cat-file", "-e", `${base}:${f}`]);
    const res = onMain.code === 0
      ? await run("git", ["-C", worktreePath, "checkout", base, "--", f])
      : await run("git", ["-C", worktreePath, "rm", "-q", "-f", "--cached", "--ignore-unmatch", "--", f]).then(() => {
          fs.rmSync(path.join(worktreePath, f), { force: true });
          return { code: 0 };
        });
    if (res.code === 0) reverted.push(f);
  }
  if (reverted.length > 0) logger?.warn?.("protected_guides_reverted", { issue: issue?.number, files: reverted });
  return reverted;
}

/**
 * May this issue change this file? Not when it is a research-owned design document (without the research-approved
 * label) or an agent guide (without the ci, tooling or security-config label).
 * @param {any} repoConfig
 * @param {string[]} [issueLabels]
 * @returns {(file: string) => boolean} true when the file is protected for this issue
 */
export function protectedForIssue(repoConfig, issueLabels = []) {
  const labels = issueLabels || [];
  return (file) => {
    const f = String(file || "").replace(/^\.?\//, "").trim();
    if (!f) return false;
    if (!labels.includes("research-approved") && researchOwnedViolations(repoConfig, [f]).length > 0) return true;
    return protectedGuideEdits({ changedFiles: [f], issueLabels: labels }).length > 0;
  };
}

export function previousReviewSection(verdict) {
  const defects = Array.isArray(verdict?.defects) ? verdict.defects : [];
  if (defects.length === 0) return "";
  const list = defects
    .slice(0, 30)
    .map((d, i) => `${i + 1}. [${d.severity || "major"}] ${d.file ? `${d.file}${d.line ? `:${d.line}` : ""} — ` : ""}${String(d.issue || d.title || d.description || "").replace(/\s+/g, " ").slice(0, 400)}`)
    .join("\n");
  return [
    "## Earlier Review Of This Change",
    "An earlier review rejected this change for the defects below, and the author has reworked it since. In this round:",
    "1. For each defect, state whether it is fixed, citing the file and line. A defect that is still there fails the change.",
    "2. Check that the rework broke nothing it touched.",
    "3. Raise a new finding on code the earlier review did not object to only when it is major: a real bug, a security problem, or an acceptance criterion that is not met. Minor points found only now go in your summary as follow-ups and do not fail the change.",
    "",
    list,
  ].join("\n");
}

/**
 * The independent review, with one rule applied to whatever verdict comes back (a single reviewer, the security
 * ensemble, a review of a pull request fix): a finding about a file the issue may not change cannot block it.
 * The deterministic gates inside the review (secrets, wiring, UI coverage) are left as they are.
 * @param {Parameters<typeof runGateBInner>[0]} args
 */
export async function runGateB(args) {
  // Criteria gate: read the worktree's criteria statuses back into state, and do not spend a review while a criterion
  // lacks passing evidence (the fixer gets the list instead).
  const gate = criteriaGateFor(args);
  if (gate) return gate;
  let res = await runGateBInner(args);
  if (!res || res.passed || !res.verdict || ["security-gate", "wiring-check", "ui-coverage", "tests-first", "criteria-gate"].includes(res.driver)) return res;
  const filtered = dropUnfixableFindings({ verdict: res.verdict, isProtected: protectedForIssue(args.repoConfig, args.issue?.labels || []) });
  if (filtered.followUps.length > 0) {
    args.logger?.warn?.("gate_b_unfixable_findings_dropped", { issue: args.issue?.number, files: [...new Set(filtered.followUps.map((f) => f.file))], count: filtered.followUps.length, flippedToPass: filtered.flippedToPass });
    res = { ...res, verdict: filtered.verdict, passed: filtered.flippedToPass ? true : res.passed };
  }
  if (res.passed) return res;
  // Criteria moved to another issue (split off by the brief, or re-scoped by the research agent) do not count.
  const repoFull = args.repoConfig ? `${args.repoConfig.owner}/${args.repoConfig.name}` : "";
  const item = repoFull && args.issue?.number ? args.state?.getItem?.(repoFull, args.issue.number) : null;
  const hasSplitOff = Boolean(item?.splitOffCreated || (Array.isArray(item?.implSplitOff) && item.implSplitOff.length) || item?.unblock?.action === "retry_with_plan");
  const moved = acceptMovedCriteria({ verdict: res.verdict, hasSplitOff });
  if (moved.moved.length === 0) return res;
  args.logger?.warn?.("gate_b_moved_criteria_not_counted", { issue: args.issue?.number, count: moved.moved.length, flippedToPass: moved.flippedToPass });
  return { ...res, verdict: moved.verdict, passed: moved.flippedToPass ? true : res.passed };
}

async function runGateBInner({
  config,
  repoConfig = null,
  state,
  logger,
  issue,
  gateA,
  diffSummary,
  worktreePath,
  baseRepoPath,
  implementerDriver = null,
  sandboxRunner = runInSandbox,
  previousReview = null,
}) {
  const secReview = buildSecurityReviewInstructions({
    changedFiles: diffSummary.changedFiles,
    issueLabels: issue.labels,
  });
  const auditLog = new SecurityAuditLog(config.runtime?.stateFile);

  // Layer 4: Deterministic 0-token secret & supply-chain scan before invoking Gate B LLM
  const diffScan = scanDiffSecurity({
    diff: diffSummary.scanDiff ?? diffSummary.diff,
    changedFiles: diffSummary.changedFiles,
    issueLabels: issue.labels,
  });
  if (!diffScan.passed) {
    const allFindings = [...diffScan.secretFindings, ...diffScan.supplyChainFindings];
    auditLog.record({
      event: "gate_a_sec_blocked",
      repo: `${repoConfig?.owner || ""}/${repoConfig?.name || ""}`,
      issue: issue.number,
      secretCount: diffScan.secretFindings.length,
      supplyChainCount: diffScan.supplyChainFindings.length,
      findings: allFindings.slice(0, 8),
    });
    logger?.warn("gate_a_sec_blocked", {
      issue: issue.number,
      secretCount: diffScan.secretFindings.length,
      supplyChainCount: diffScan.supplyChainFindings.length,
    });
    return {
      rateLimited: false,
      passed: false,
      driver: "security-gate",
      model: "deterministic-0-token",
      verdict: {
        verdict: "FAIL",
        summary: `Blocked by deterministic Security Gate (${allFindings.length} finding(s)).`,
        criteria: [],
        defects: allFindings.map((f) => ({
          severity: "blocker",
          file: f.file,
          line: 1,
          issue: f.detail,
          required_fix: `Remove secret or revert unauthorized change to ${f.file}.`,
        })),
      },
    };
  }

  // Layer 4b: deterministic wiring check (0 tokens): new code only used by tests is sent back before the LLM review.
  if (process.env.FACTORY_WIRING_CHECK !== "false" && worktreePath) {
    const unwired = await findUnwiredExports({ worktreePath, diff: diffSummary.scanDiff ?? diffSummary.diff });
    if (unwired.length > 0) {
      logger?.warn("gate_b_wiring_blocked", { issue: issue.number, unwired: unwired.map((u) => u.name).slice(0, 10) });
      return {
        rateLimited: false,
        passed: false,
        driver: "wiring-check",
        model: "deterministic-0-token",
        verdict: {
          verdict: "FAIL",
          summary: `New code is not wired into production (${unwired.length} export(s) used only by tests or nowhere).`,
          criteria: [],
          defects: unwired.map((u) => ({ severity: "blocker", file: u.file, line: 1, issue: u.detail, required_fix: `Call ${u.name} from the production code path, or remove it.` })),
        },
      };
    }
  }

  // Layer 4c: UI coverage (0 tokens): criteria that describe console screens or navigation, with a diff that touches
  // no UI package, go back to the fixer before the LLM review (#1212: API built, console missing).
  const uiPackages = Array.isArray(repoConfig?.uiPackages) ? repoConfig.uiPackages : [];
  if (process.env.FACTORY_UI_COVERAGE_CHECK !== "false" && uiCoverageGap({ issueBody: issue.body, changedFiles: diffSummary.changedFiles, uiPackages })) {
    {
      logger?.warn("gate_b_ui_coverage_blocked", { issue: issue.number });
      return {
        rateLimited: false,
        passed: false,
        driver: "ui-coverage",
        model: "deterministic-0-token",
        verdict: {
          verdict: "FAIL",
          summary: `The acceptance criteria describe console behaviour, but the change touches no UI package (${uiPackages.join(", ")}).`,
          criteria: [],
          defects: [{ severity: "major", file: uiPackages[0], line: 1, issue: "The acceptance criteria name console screens or navigation, and the diff changes no UI package. Add the screens, navigation, and loading/empty/error states the criteria describe (Sigilen AGENTS.md: Feature UI), wired to the API this change adds.", required_fix: "Implement the UI the acceptance criteria describe." }],
        },
      };
    }
  }

  // Layer 4d: tests first (0 tokens): an issue with acceptance criteria whose change adds or edits no test goes back to
  // the fixer before the LLM review (write-acceptance-tests skill). Docs-only changes are exempt.
  if (process.env.FACTORY_TESTS_FIRST_CHECK !== "false" && testsFirstGap({ issueBody: issue.body, changedFiles: diffSummary.changedFiles })) {
    logger?.warn("gate_b_tests_first_blocked", { issue: issue.number });
    return {
      rateLimited: false,
      passed: false,
      driver: "tests-first",
      model: "deterministic-0-token",
      verdict: {
        verdict: "FAIL",
        summary: "The issue has acceptance criteria, but the change adds or edits no test.",
        criteria: [],
        defects: [{ severity: "major", file: (diffSummary.changedFiles || [])[0] || "", line: 1, issue: "Add one test per acceptance criterion that fails without the change (write-acceptance-tests skill).", required_fix: "Write the acceptance tests." }],
      },
    };
  }

  // Screenshots of the changed screens for a UI change (opt-in per repo: repoConfig.uiScreenshots).
  const shots = await captureUiScreenshots({ config, repoConfig, worktreePath, baseRepoPath, changedFiles: diffSummary?.changedFiles || [] }).catch(() => ({ ran: false, files: [] }));
  if (shots.ran) logger?.info("ui_screenshots_captured", { issue: issue.number, count: shots.files.length, ok: shots.ok });
  // App check (opt-in per repo: repoConfig.appCheck): the change is started and exercised, and the reviewer gets what
  // was observed. Its output must be git-ignored: it runs on the worktree under review.
  const appCheck = await runAppCheck({ config, repoConfig, worktreePath, baseRepoPath, changedFiles: diffSummary?.changedFiles || [], issueNumber: issue.number }).catch(() => ({ ran: false }));
  if (appCheck.ran) logger?.info("app_check_done", { issue: issue.number, ok: appCheck.ok, code: appCheck.code, ms: appCheck.durationMs });
  // Holdout scenarios (the owner's behaviour checks on the state volume, never shown to coding agents).
  const holdout = await runHoldoutScenarios({ config, repoConfig, worktreePath, baseRepoPath }).catch(() => ({ ran: false }));
  if (holdout.ran) logger?.info("holdout_scenarios_done", { issue: issue.number, total: holdout.total, passed: holdout.passed, failed: holdout.failed.map((f) => f.name) });
  const prompt = renderPrompt("verifier", {
    UI_SCREENSHOTS: [screenshotsSection(shots), appCheckSection(appCheck), holdoutSection(holdout)].filter(Boolean).join("\n\n"),
    ISSUE_NUMBER: issue.number,
    ISSUE_TITLE: issue.title,
    ISSUE_LABELS: (issue.labels ?? []).join(", "),
    ISSUE_BODY: issue.body || "(no description)",
    GATE_A_SUMMARY: formatGateASummary(gateA),
    CHANGED_FILES: diffSummary.changedFiles.map((f) => `- ${f}`).join("\n") || "(none)",
    GIT_DIFF: diffSummary.diff || "(empty diff)",
    PREVIOUS_REVIEW: previousReviewSection(previousReview),
    RESEARCH_OWNED: (repoConfig?.researchOwnedPaths?.paths || []).map((p) => `\`${p}\``).join(", ") || "(none configured)",
    SECURITY_REVIEW_GUIDANCE: secReview.promptSection,
    REVIEW_CHECKLIST: reviewChecklist(config, repoConfig),
    PROJECT_RULES: projectRules({ repoConfig, stateFile: config?.runtime?.stateFile, worktreePath }),
    CRITERIA_STATUS: criteriaStatusSection({ repoConfig, issue, state }),
  });

  const repoFull = `${repoConfig?.owner || ""}/${repoConfig?.name || ""}`;
  // Security-sensitive diffs always get the top tier; otherwise the verifier matches the issue's
  // risk tier (fast for docs). FACTORY_VERIFIER_TIER=high restores top-tier verification for all.
  // Small, docs-only or test-only changes get the fast verifier (security-sensitive diffs never do).
  const changed = diffSummary?.changedFiles || [];
  const changedLines = Number(diffSummary?.linesChanged ?? (Number(diffSummary?.additions) + Number(diffSummary?.deletions)));
  const simpleChange =
    changed.length > 0 &&
    (changed.every((f) => /\.(md|mdx|txt)$|(^|\/)docs?\/|\.test\.[a-z]+$|(^|\/)__tests__\//i.test(f)) || (Number.isFinite(changedLines) && changedLines < 60));
  const verifierTier =
    secReview.elevated || process.env.FACTORY_VERIFIER_TIER === "high" ? "high" : simpleChange ? "fast" : selectModelTier(issue.labels);
  const invokeVerifier = (cfg) =>
    invokeAgent({
      config: cfg,
      state,
      logger,
      role: "verifier",
      tier: verifierTier,
      prompt,
      worktreePath,
      baseRepoPath,
      readOnly: true,
      sandboxRunner,
      onDriverStart: ({ driver, model, role }) => {
        if (repoConfig?.owner && repoConfig?.name) {
          updateIssuePipeline(repoFull, issue.number, {
            phase: "gate_b",
            activeDriver: driver,
            activeModel: model || "default",
            activeRole: role,
            securityElevated: secReview.elevated,
            currentStep: secReview.elevated
              ? `Gate B-Sec (${driver}${model ? `/${model}` : ""}) verifying diff + Cloudflare/Sigilen security skills`
              : `Gate B (${driver}${model ? `/${model}` : ""}) verifying diff`,
          });
        }
      },
    });

  // Enforce cross-model independence: if the primary verifier matches the implementer
  // (e.g. both antigravity/gemini), rotate another healthy provider (claude, cursor, devin)
  // to the front and keep the implementer driver only as last-resort fallback.
  // The implementer moves to the end wherever it sits, and the same chain drives the
  // Gate B-Sec ensemble and the malformed-output failover below.
  const normImpl = String(implementerDriver || "").trim().toLowerCase();
  const rawVerifierChain = [
    ...String(config.runtime.verifierDriver || "").split(","),
    ...String(config.runtime.verifierFailover || "").split(","),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => Boolean(d) && arr.indexOf(d) === idx);
  const verifierChain =
    normImpl && rawVerifierChain.slice(0, -1).includes(normImpl)
      ? [...rawVerifierChain.filter((d) => d !== normImpl), normImpl]
      : rawVerifierChain;
  const configForVerifierChain = (chain) => ({
    ...config,
    runtime: {
      ...config.runtime,
      verifierDriver: chain[0] || "",
      verifierFailover: chain.slice(1).join(","),
    },
  });
  const effectiveVerifierConfig =
    verifierChain === rawVerifierChain ? config : configForVerifierChain(verifierChain);
  if (effectiveVerifierConfig !== config) {
    logger?.info("gate_b_cross_model_rotated", {
      issue: issue.number,
      implementerDriver: normImpl,
      verifierChain,
    });
  }

  // Elevated Gate B-Sec: combine multiple independent LLMs in parallel (e.g. antigravity + claude)
  // for Cloudflare & Sigilen security-sensitive diffs, merging verdicts fail-closed.
  const secDrivers = secReview.elevated
    ? resolveSecurityReviewDrivers(effectiveVerifierConfig, null, state)
    : [];
  if (secReview.elevated && secDrivers.length > 1) {
    if (repoConfig?.owner && repoConfig?.name) {
      updateIssuePipeline(repoFull, issue.number, {
        phase: "gate_b",
        activeDriver: secDrivers.join(" + "),
        activeModel: "multi-llm-ensemble",
        activeRole: "verifier",
        securityElevated: true,
        currentStep: `Gate B-Sec (${secDrivers.join(" + ")}) combined multi-LLM Cloudflare/Sigilen security review`,
      });
    }
    logger?.info("gate_b_sec_multi_llm_start", {
      issue: issue.number,
      drivers: secDrivers,
    });

    const ensembleResults = await Promise.all(
      secDrivers.map(async (drv) => {
        const singleCfg = {
          ...config,
          runtime: {
            ...config.runtime,
            verifierDriver: drv,
            verifierFailover: "",
          },
        };
        const res = await invokeVerifier(singleCfg);
        if (res.rateLimited) return { rateLimited: true, driver: drv };
        const parsedJson = res.ok ? extractFinalJson(res.stdout) : null;
        return {
          rateLimited: false,
          ok: res.ok && Boolean(parsedJson),
          driver: res.driver || drv,
          model: res.model || "default",
          verdict: parsedJson ? validateVerifierVerdict(parsedJson) : null,
        };
      })
    );

    if (ensembleResults.every((r) => r.rateLimited)) {
      return { rateLimited: true, passed: false, verdict: null };
    }

    const validReviews = ensembleResults.filter((r) => !r.rateLimited && r.verdict);
    if (validReviews.length === 0) {
      return {
        rateLimited: false,
        passed: false,
        malformed: true,
        verdict: validateVerifierVerdict(null),
        driver: secDrivers.join(" + "),
        model: "multi-llm-ensemble",
      };
    }

    const combined = combineSecurityVerdicts(validReviews);
    const combinedDriver = validReviews.map((r) => r.driver).join(" + ");
    const combinedModel = validReviews.map((r) => r.model).join(" + ");
    auditLog.record({
      event: "gate_b_sec_verdict",
      repo: repoFull,
      issue: issue.number,
      driver: combinedDriver,
      model: combinedModel,
      reviewers: combined.reviewers,
      passed: combined.verdict === "PASS",
      attachedSkills: secReview.attachedSkills,
      defectCount: combined.defects?.length ?? 0,
    });
    return {
      rateLimited: false,
      passed: combined.verdict === "PASS",
      malformed: false,
      verdict: combined,
      driver: combinedDriver,
      model: combinedModel,
    };
  }

  let agentRes = await invokeVerifier(effectiveVerifierConfig);
  if (agentRes.rateLimited) {
    return { rateLimited: true, passed: false, verdict: null };
  }

  // Handoff schema (Foreman / Pydantic AI): a verdict must be PASS or FAIL with a criteria list; anything else counts as
  // malformed and goes to the next verifier instead of being read as a failed review of the code.
  const wellFormed = (p) => (p && /^(PASS|FAIL)$/i.test(String(p.verdict || "")) && Array.isArray(p.criteria) ? p : null);
  let parsed = agentRes.ok ? wellFormed(extractFinalJson(agentRes.stdout)) : null;

  // If the primary verifier crashed or returned malformed non-JSON, immediately fail over
  // to the remaining verifier driver chain instead of blaming the code & re-running Gate A.
  if (!parsed && agentRes.driver) {
    const failedDriver = String(agentRes.driver).toLowerCase();
    const remaining = verifierChain.filter((d) => d !== failedDriver);

    if (remaining.length > 0) {
      logger?.warn("gate_b_verifier_malformed_failover", {
        issue: issue.number,
        failedDriver,
        fallbackDrivers: remaining,
      });
      const retryRes = await invokeVerifier(configForVerifierChain(remaining));
      if (retryRes.rateLimited) {
        return { rateLimited: true, passed: false, verdict: null };
      }
      agentRes = retryRes;
      parsed = agentRes.ok ? wellFormed(extractFinalJson(agentRes.stdout)) : null;
    }
  }

  if (!agentRes.ok) {
    return {
      rateLimited: false,
      passed: false,
      malformed: true,
      verdict: validateVerifierVerdict(null),
      driver: agentRes.driver,
      model: agentRes.model,
      rawError: agentRes.stderr,
    };
  }

  let verdict = validateVerifierVerdict(parsed);
  // Gate B checks its own findings before they can block: drop findings that cite files that do not exist.
  if (parsed && worktreePath) {
    const checked = checkFindings({ verdict, worktreePath, changedFiles: diffSummary?.changedFiles || [] });
    recordFindingStats(config?.runtime?.stateFile, checked.stats);
    if (checked.dropped.length > 0) {
      logger?.warn("gate_b_findings_dropped", { issue: issue.number, dropped: checked.dropped.map((d) => d.droppedBecause).slice(0, 5), flippedToPass: checked.flippedToPass });
      verdict = checked.verdict;
    }
    // Optional second pass: a cheap model confirms each remaining serious finding against the cited code.
    if (process.env.FACTORY_GATE_B_VALIDATE === "true" && verdict.verdict !== "PASS") {
      verdict = await validateFindingsWithModel({ config, state, logger, verdict, worktreePath, baseRepoPath, issue });
    }
  }
  const citedRules = (verdict.defects || []).map((d) => String(d?.rule || "").trim()).filter(Boolean);
  recordRuleActivity(config?.runtime?.stateFile, repoFull, "gate_b", citedRules);
  updateIssuePipeline(repoFull, issue.number, { rulesChecked: true, rulesCited: [...new Set(citedRules)].slice(0, 4) });
  recordRuleActivity(config?.runtime?.stateFile, repoFull, "suppressed", suppressedRuleIds(diffSummary?.diff), { dedupeKey: `${repoFull}#${issue.number}` });
  if (secReview.elevated) {
    auditLog.record({
      event: "gate_b_sec_verdict",
      repo: repoFull,
      issue: issue.number,
      driver: agentRes.driver,
      model: agentRes.model,
      passed: verdict.verdict === "PASS",
      attachedSkills: secReview.attachedSkills,
      defectCount: verdict.defects?.length ?? 0,
    });
  }
  return {
    rateLimited: false,
    passed: verdict.verdict === "PASS",
    malformed: !parsed,
    verdict,
    driver: agentRes.driver,
    model: agentRes.model,
  };
}

export function formatVerifierMarkdown(verdict, driver, model) {
  const rows = (verdict?.criteria ?? [])
    .map(
      (c) =>
        `| ${String(c.criterion || "").replaceAll("|", "\\|")} | ${c.status} | ${String(
          c.evidence || ""
        ).replaceAll("|", "\\|")} |`
    )
    .join("\n");

  return [
    `### Independent Verification (${driver || "verifier"} / ${model || "default"})`,
    `**Verdict:** \`${verdict?.verdict || "UNKNOWN"}\` — ${verdict?.summary || ""}`,
    "",
    rows
      ? `| Acceptance Criterion | Status | Evidence |\n|---|---|---|\n${rows}`
      : (verdict?.defects?.length ?? 0) > 0
        ? "" // the findings below are the reason (e.g. the deterministic security gate, which checks no criteria)
        : "_No structured criteria table returned._",
    // Say exactly what blocked it, so nobody has to reconstruct it from logs.
    (verdict?.defects?.length ?? 0) > 0
      ? `\n**Findings (${verdict.defects.length}):**\n${verdict.defects
          .slice(0, 12)
          .map((d) => `- ${d.severity ? `**${d.severity}** ` : ""}\`${d.file || "?"}${d.line && d.line > 1 ? `:${d.line}` : ""}\`: ${String(d.issue || d.detail || "").replace(/\s+/g, " ").slice(0, 300)}`)
          .join("\n")}${verdict.defects.length > 12 ? `\n- …and ${verdict.defects.length - 12} more` : ""}`
      : "",
    (verdict?.deferred?.length ?? 0) > 0
      ? `\n**After deploy** (needs a live system, not a code change; tracked as a post-deploy check):\n${verdict.deferred.map((d) => `- ${d.criterion}`).join("\n")}`
      : "",
  ].join("\n");
}

/**
 * What PR reviewers (Cursor Bugbot, Devin, humans) found on this repo's recent PRs, as a checklist
 * for Gate B, so the same classes of problems are caught before the PR opens.
 */
export function reviewChecklist(config, repoConfig, { limit = 12 } = {}) {
  try {
    const stateFile = config?.runtime?.stateFile;
    if (!stateFile || !repoConfig?.owner) return "(no review history yet)";
    const store = new LessonsAndEvalsStore(stateFile.replace(/[^/\\]+$/, "lessons.json"));
    const items = store
      .listLessons(`${repoConfig.owner}/${repoConfig.name}`)
      .filter((l) => l.source === "pr_review")
      .slice(-limit)
      .map((l) => String(l.rule || "").replace(/<!--[\s\S]*?-->/g, "").replace(/^#+\s*/, "").replace(/\s+/g, " ").trim().slice(0, 220))
      .filter(Boolean);
    return items.length ? items.map((r) => `- ${r}`).join("\n") : "(no review history yet)";
  } catch {
    return "(no review history yet)";
  }
}

/**
 * Gate A rule check with Semgrep: the factory's baseline rules (rules/semgrep/) plus the repo's own
 * (.factory/semgrep/), on changed TypeScript/JavaScript/Go files only. ERROR and WARNING findings fail
 * the check, so they go back to the fixer like any failing test. Skipped when Semgrep is not installed,
 * or with FACTORY_SEMGREP=false / repo "semgrep": false.
 */
export function semgrepCheck(repoConfig, { excludeRules = [] } = {}) {
  if (process.env.FACTORY_SEMGREP === "false" || repoConfig?.semgrep === false) return null;
  // Baseline rules for every repo, plus this repo's rules kept in the factory (rules/semgrep/repos/<name>/).
  const ruleFiles = (dir) =>
    fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => fs.readFileSync(path.join(dir, f), "utf8")) : [];
  const root = path.join(FACTORY_ROOT, "rules", "semgrep");
  const baseline = [...ruleFiles(root), ...(repoConfig?.name ? ruleFiles(path.join(root, "repos", repoConfig.name)) : [])];
  // Several rule files are merged into one config by concatenating their rule lists.
  const merged = ["rules:", ...baseline.map((text) => text.replace(/^[\s\S]*?^rules:\s*$/m, "").trimEnd())].join("\n");
  const b64 = Buffer.from(merged, "utf8").toString("base64");
  const base = repoConfig?.defaultBranch || "main";
  const cmd = [
    `GLOBS="'*.ts' '*.tsx' '*.mts' '*.cts' '*.js' '*.mjs' '*.cjs' '*.jsx' '*.go'"`,
    // Changed tracked files plus new untracked ones (an implementer's new files are often not committed yet).
    `FILES=$( { eval "git -c safe.directory='*' diff --name-only --diff-filter=ACMR origin/${base} -- $GLOBS"; eval "git -c safe.directory='*' ls-files --others --exclude-standard -- $GLOBS"; } | sort -u | grep -v -E '(^|/)(node_modules|dist|vendor)/' || true)`,
    `if [ -z "$FILES" ]; then echo "semgrep: no changed TypeScript/JavaScript/Go files"; exit 0; fi`,
    `if ! command -v semgrep >/dev/null 2>&1; then echo "semgrep is not installed here; rule checks skipped"; exit 0; fi`,
    `RULES=$(mktemp -t vf-semgrep-XXXXXX.yml)`,
    `printf '%s' '${b64}' | base64 -d > "$RULES"`,
    `CONFIGS="--config $RULES"`,
    `if [ -d .factory/semgrep ]; then CONFIGS="$CONFIGS --config .factory/semgrep"; fi`,
    `OUT=$(mktemp -t vf-semgrep-out-XXXXXX.json)`,
    // Only ERROR/WARNING rules block; offline (no metrics or version check).
    `semgrep scan $CONFIGS ${excludeRules.map((id) => `--exclude-rule '${id}'`).join(" ")} --metrics=off --disable-version-check --quiet --severity ERROR --severity WARNING --json $FILES > "$OUT"`,
    `RC=$?`,
    `if [ "$RC" -gt 1 ]; then echo "WARNING: semgrep could not run (exit $RC); rule checks skipped:"; head -c 2000 "$OUT"; exit 0; fi`,
    // Only findings on lines this change added or modified block; old ones in touched files do not.
    `DIFF=$(mktemp -t vf-semgrep-diff-XXXXXX)`,
    `NEW=$(mktemp -t vf-semgrep-new-XXXXXX)`,
    `git -c safe.directory='*' diff -U0 --no-color origin/${base} -- $FILES > "$DIFF" 2>/dev/null || true`,
    `git -c safe.directory='*' ls-files --others --exclude-standard -- $FILES > "$NEW" 2>/dev/null || true`,
    `FMT=$(mktemp -t vf-semgrep-fmt-XXXXXX.cjs)`,
    `printf '%s' '${Buffer.from(fs.readFileSync(path.join(FACTORY_ROOT, "src", "semgrep-findings.cjs"), "utf8")).toString("base64")}' | base64 -d > "$FMT"`,
    `node "$FMT" "$OUT" "$DIFF" "$NEW"`,
  ].join("\n");
  return { name: "semgrep-rules", cmd, timeoutSec: 300 };
}

/**
 * The blocking rule checks in plain words, for the implementer's prompt: a rule it has read is a finding it does
 * not introduce. Baseline rules, this repo's rules kept in the factory, and the repo's own .factory/semgrep/.
 * @param {any} repoConfig
 * @param {{ worktreePath?: string | null, stateFile?: string | null, max?: number }} [opts]
 */
export function semgrepRuleSummary(repoConfig, { worktreePath = null, stateFile = null, max = 30 } = {}) {
  if (process.env.FACTORY_SEMGREP === "false" || repoConfig?.semgrep === false) return "";
  const root = path.join(FACTORY_ROOT, "rules", "semgrep");
  const dirs = [root, repoConfig?.name ? path.join(root, "repos", repoConfig.name) : null, worktreePath ? path.join(worktreePath, ".factory", "semgrep") : null];
  const retired = new Set(stateFile && repoConfig?.owner ? retiredSemgrepIds(stateFile, `${repoConfig.owner}/${repoConfig.name}`) : []);
  const lines = new Map();
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort()) {
      for (const block of fs.readFileSync(path.join(dir, file), "utf8").split(/^\s*- id:\s*/m).slice(1)) {
        const id = block.split(/\r?\n/)[0].trim().replace(/^["']|["']$/g, "");
        if (!id || retired.has(id) || lines.has(id)) continue;
        if (!/^\s*severity:\s*(ERROR|WARNING)\s*$/m.test(block)) continue;
        const m = /^\s*message:\s*(.*)$/m.exec(block);
        if (!m) continue;
        // A folded or literal block ("message: >") keeps its text on the following lines.
        const inline = m[1].trim().replace(/^[>|][+-]?$/, "");
        const text = (inline || block.slice(m.index + m[0].length).split(/\r?\n/).find((l) => l.trim()) || "").trim().replace(/^["']|["']$/g, "");
        if (text) lines.set(id, `- \`${id}\`: ${text.slice(0, 220)}`);
      }
    }
  }
  return [...lines.values()].slice(0, max).join("\n");
}

const globToRegExp = (glob) =>
  new RegExp(`^${String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*")}$`);

/** Changed files under the repo's research-owned paths that are not on its allow-list (e.g. the threat model). */
export function researchOwnedViolations(repoConfig, changedFiles = []) {
  const owned = repoConfig?.researchOwnedPaths;
  if (!owned?.paths?.length) return [];
  const inOwned = owned.paths.map(globToRegExp);
  const allowed = (owned.allow || []).map(globToRegExp);
  return changedFiles.filter((f) => inOwned.some((re) => re.test(f)) && !allowed.some((re) => re.test(f)));
}

/**
 * Shell commands that refresh repoConfig.generatedFiles before Gate A checks.
 * Idempotent generators only — used so migrations/*.sql edits cannot drift from the baked bundle.
 * @param {{ generatedFiles?: Array<{ path?: string, command?: string, cmd?: string }> } | null | undefined} repoConfig
 * @returns {string[]}
 */
export function generatedFilesRegenCommands(repoConfig) {
  return (repoConfig?.generatedFiles || [])
    .map((g) => String(g?.command || g?.cmd || "").trim())
    .filter(Boolean);
}

const SIZE_EXEMPT = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$|\.(md|mdx|snap|txt)$|\.test\.[a-z]+$|(^|\/)__tests__\//;

/** Lines changed against the merge base (tracked edits plus new files), excluding tests, docs, generated and lock files. */
/**
 * Lines a JSON file really changed, ignoring layout. A formatter run reflowed all of
 * docs/security/threat-model/threats.json (about 4,700 lines of whitespace), the size check counted it as code, and
 * #490 was failed for a 664-line change after three fixer rounds that could not find what to cut. Both versions
 * are parsed and written out the same way, then compared; a file that does not parse is counted as it is.
 */
export async function jsonChangedLines(worktreePath, base, file, raw) {
  const before = await runCmd("git", ["-C", worktreePath, "show", `${base}:${file}`], { timeoutMs: 30_000 });
  let after = "";
  try {
    after = fs.readFileSync(path.join(worktreePath, file), "utf8");
  } catch {
    return raw;
  }
  let a;
  let b;
  try {
    a = JSON.stringify(JSON.parse(before.code === 0 ? before.stdout : "null"), null, 2);
    b = JSON.stringify(JSON.parse(after), null, 2);
  } catch {
    return raw;
  }
  if (a === b) return 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-json-"));
  try {
    fs.writeFileSync(path.join(dir, "a.json"), a + "\n");
    fs.writeFileSync(path.join(dir, "b.json"), b + "\n");
    const res = await runCmd("git", ["diff", "--no-index", "--numstat", path.join(dir, "a.json"), path.join(dir, "b.json")], { timeoutMs: 30_000 });
    const [ins, del] = String(res.stdout || "").split("\t");
    const n = (Number(ins) || 0) + (Number(del) || 0);
    return Number.isFinite(n) && n > 0 ? Math.min(n, raw) : raw;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export async function countChangedLines(worktreePath, repoConfig) {
  const generated = new Set((repoConfig?.generatedFiles || []).map((x) => x.path));
  const counted = (f) => f && !generated.has(f) && !SIZE_EXEMPT.test(f);
  const base = (await runCmd("git", ["-C", worktreePath, "merge-base", `origin/${repoConfig?.defaultBranch || "main"}`, "HEAD"])).stdout?.trim();
  let lines = 0;
  if (base) {
    const numstat = await runCmd("git", ["-C", worktreePath, "diff", "--numstat", base]);
    for (const row of String(numstat.stdout || "").split("\n")) {
      const [a, d, f] = row.split("\t");
      if (!counted(f)) continue;
      const raw = (Number(a) || 0) + (Number(d) || 0);
      lines += f.endsWith(".json") && raw > 50 ? await jsonChangedLines(worktreePath, base, f, raw) : raw;
    }
  }
  const untracked = await runCmd("git", ["-C", worktreePath, "ls-files", "--others", "--exclude-standard"]);
  for (const f of String(untracked.stdout || "").split("\n").filter(counted)) {
    try {
      const p = path.join(worktreePath, f);
      if (fs.statSync(p).size < 1_000_000) lines += fs.readFileSync(p, "utf8").split("\n").length;
    } catch {
      // unreadable file: not counted
    }
  }
  return lines;
}

/** Acceptance criteria that describe console screens or navigation, with no changed file in a UI package. */
export function uiCoverageGap({ issueBody = "", changedFiles = [], uiPackages = [] }) {
  if (!uiPackages.length) return false;
  const body = String(issueBody || "");
  const criteria = (body.match(/#+\s*acceptance criteria[\s\S]*?(?=\n#+\s|$)/i) || [body])[0];
  const wantsUi = /\b(console|nav(?:igation)? entry|navigation|screen|settings page|in the dashboard)\b/i.test(criteria);
  const files = (changedFiles || []).map(String);
  // A change that only adds or edits tests (browser end-to-end tests name screens because they test them) is not
  // asked to build those screens (#1040 was rejected three times for this).
  const isTest = (f) => /\.(test|spec|e2e)\.[cm]?[jt]sx?$|(^|\/)(e2e|tests?|__tests__|playwright)\//.test(f);
  // Tool configuration (cloudflare.config.ts, vite.config.ts, playwright.config.ts) is not a screen either: #1039 adds
  // only browser tests plus one line in packages/server/cloudflare.config.ts, and was failed eleven times for it.
  const isConfig = (f) => /(^|\/)[\w.-]+\.config\.[cm]?[jt]s$/.test(f);
  const code = files.filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !isConfig(f));
  if (code.length > 0 && code.every(isTest)) return false;
  if (code.length === 0 && files.some(isTest)) return false;
  return wantsUi && !files.some((f) => uiPackages.some((p) => f.startsWith(`${p}/`)));
}

/** Criteria exist, code changed, and no test file was added or edited. */
export function testsFirstGap({ issueBody = "", changedFiles = [] }) {
  const section = (String(issueBody || "").match(/#+\s*acceptance criteria[\s\S]*?(?=\n#+\s|$)/i) || [""])[0];
  if (!/^\s*[-*]\s+\S/m.test(section)) return false;
  const files = (changedFiles || []).map(String);
  const isTest = (f) => /\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)(tests?|__tests__)\//.test(f);
  // Only source code needs tests here: docs, config (toml, json, yml) and CI-only changes are exempt.
  const source = files.filter((f) => !isTest(f) && /\.([cm]?[jt]sx?|py|go|rs|rb|java|kt|swift|cs|php)$/i.test(f) && !/(^|\/)\.github\//.test(f));
  if (source.length === 0) return false;
  return !files.some(isTest);
}

/**
 * Optional second pass (FACTORY_GATE_B_VALIDATE=true): a fast, read-only model is shown each serious finding with the
 * cited code and answers whether it is real. Findings it rejects are dropped; if no serious finding is left and every
 * criterion passed, the verdict becomes PASS. Any failure of this pass keeps the original verdict.
 */
async function validateFindingsWithModel({ config, state, logger, verdict, worktreePath, baseRepoPath, issue }) {
  const allSerious = (verdict.defects || []).map((d, i) => ({ d, i })).filter(({ d }) => ["blocker", "major"].includes(String(d?.severity).toLowerCase()));
  // Fail closed: a security finding is never put to this check, so a cheap model cannot wave one away.
  const serious = allSerious.filter(({ d }) => categorizeFinding(d) !== "security");
  if (serious.length === 0 || serious.length > 8) return verdict;
  const snippets = citedSnippets(worktreePath, serious.map(({ d }) => d));
  const prompt = `You check code review findings. For each finding, look at the cited code and decide whether the finding is real (the code really has that problem) or not (it misreads the code, cites the wrong place, or the problem is handled elsewhere in the snippet). Read the files if the snippet is not enough. Do not edit anything.\n\nFindings:\n${JSON.stringify(snippets, null, 2)}\n\nEnd with one JSON block: {"results": [{"index": 0, "real": true, "reason": "one sentence"}]}`;
  const res = await invokeAgent({ config, state, logger, role: "verifier", tier: "fast", prompt, worktreePath, baseRepoPath, readOnly: true }).catch(() => null);
  const out = res?.ok ? extractFinalJson(res.stdout) : null;
  const rejected = new Set((Array.isArray(out?.results) ? out.results : []).filter((r) => r && r.real === false).map((r) => serious[Number(r.index)]?.i).filter((i) => i !== undefined));
  if (rejected.size === 0) return verdict;
  const defects = verdict.defects.filter((_, i) => !rejected.has(i));
  const criteriaOk = (verdict.criteria || []).every((c) => ["PASS", "DEFERRED"].includes(String(c?.status || "").toUpperCase()));
  const keptSerious = defects.some((d) => ["blocker", "major"].includes(String(d?.severity).toLowerCase()));
  logger?.warn("gate_b_findings_rejected_by_check", { issue: issue.number, rejected: rejected.size, driver: res?.driver });
  return { ...verdict, defects, verdict: criteriaOk && !keptSerious ? "PASS" : verdict.verdict, summary: `${verdict.summary || ""} (${rejected.size} finding(s) rejected by the second-pass check)` };
}

/** Read back .factory/criteria.json (if the implementer got one) and return a rejection while any criterion lacks passing evidence. */
export function criteriaGateFor(args) {
  if (process.env.FACTORY_CRITERIA_STATUS === "false" || !args?.worktreePath || !args?.repoConfig || !args?.issue?.number || !args?.state?.getItem) return null;
  if (!fs.existsSync(path.join(args.worktreePath, CRITERIA_FILE))) return null;
  const repoFull = `${args.repoConfig.owner}/${args.repoConfig.name}`;
  const item = args.state.getItem(repoFull, args.issue.number) || {};
  const base = mergeStatuses(criteriaFromBrief(item.taskBrief), item.criteriaStatus);
  if (!base.length) return null;
  const back = readBackCriteria({ worktreePath: args.worktreePath, criteria: base });
  args.state.upsertItem?.(repoFull, args.issue.number, { criteriaStatus: back.criteria, progressNotes: back.progress });
  if (back.tampered) args.logger?.warn?.("criteria_file_tampered", { issue: args.issue.number });
  const gap = criteriaGap(back.criteria);
  if (!gap.length) return null;
  args.logger?.warn?.("gate_b_criteria_gap", { issue: args.issue.number, missing: gap.map((c) => c.id) });
  return {
    passed: false,
    driver: "criteria-gate",
    verdict: {
      summary: `${gap.length} acceptance criterion(s) are not marked passing with evidence in ${CRITERIA_FILE}.`,
      criteria: back.criteria.map((c) => ({ criterion: c.text, passed: c.status === "passing" && Boolean(c.evidence) })),
      defects: gap.map((c) => ({ severity: "high", file: CRITERIA_FILE, description: `${c.id} "${c.text}" is ${c.status}${c.evidence ? "" : " with no evidence"}. Implement or verify it, then set status passing with the proof (test name, command and result, or file:line).` })),
    },
  };
}

/** What the implementer claims about each criterion (and the agreed plan, when there is one), for Gate B to check. */
export function criteriaStatusSection(args) {
  const repoFull = args?.repoConfig ? `${args.repoConfig.owner}/${args.repoConfig.name}` : "";
  const item = repoFull && args?.issue?.number ? args.state?.getItem?.(repoFull, args.issue.number) || {} : {};
  const criteria = Array.isArray(item.criteriaStatus) ? item.criteriaStatus : [];
  const out = [];
  if (item.sprintContract?.markdown) out.push("### Agreed plan (sprint contract)", String(item.sprintContract.markdown).slice(0, 3000), "");
  if (criteria.length) out.push("### Implementer's criterion statuses (verify each)", ...criteria.map((c) => `- ${c.id} [${c.status}] ${c.text}${c.evidence ? ` (claimed evidence: ${c.evidence})` : ""}`));
  return out.join("\n") || "(no criterion statuses recorded)";
}
