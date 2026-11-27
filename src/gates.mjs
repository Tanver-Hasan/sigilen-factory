import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { updateIssuePipeline, upsertPipelineCheck } from "./drivers/stream-tracker.mjs";
import { checkForbiddenGateFiles } from "./policy.mjs";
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
export function extractFinalJson(text) {
  if (!text || typeof text !== "string") return null;

  const fencedMatches = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fencedMatches.length - 1; i >= 0; i--) {
    const candidate = fencedMatches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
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
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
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

  const criteria = Array.isArray(parsed.criteria) ? parsed.criteria : [];
  const defects = Array.isArray(parsed.defects) ? parsed.defects : [];

  const hasFailedCriterion = criteria.some((c) => String(c?.status).toUpperCase() !== "PASS");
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
  const isNoisyJsonLog = (l) => /^\s*\{"(?:level|ts|time)":/.test(l);
  const isFailureSignal = (l) =>
    !isNoisyJsonLog(l) &&
    /(?:^ERROR: Gate A check|\bFAIL\s+\S|\bAssertionError\b|\bTypeError:|\bReferenceError:|\bSyntaxError:|\berror TS\d+:|\bTest Files\b|\bFailed Tests\b|^\s*[×❯✕]\s+|^\s*Expected:|^\s*Received:|^\s*-\s+Expected|\+\s+Received|timed out after|ratchet|baseline)/i.test(
      l
    );

  const failingFiles = [];
  const failingFileSeen = new Set();
  const highlights = [];
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!isFailureSignal(line)) continue;
    for (const m of line.matchAll(/\b((?:packages|apps|src|test)\/[a-zA-Z0-9._/-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/g)) {
      if (!failingFileSeen.has(m[1])) {
        failingFileSeen.add(m[1]);
        failingFiles.push(m[1]);
      }
    }
    for (let j = i; j <= Math.min(lines.length - 1, i + 1); j++) {
      const candidate = lines[j];
      if (!candidate.trim() || isNoisyJsonLog(candidate)) continue;
      if (!seen.has(candidate)) {
        seen.add(candidate);
        highlights.push(candidate);
      }
    }
    if (highlights.length >= 45) break;
  }

  const cleanTailLines = lines.filter((l) => !isNoisyJsonLog(l));
  const tailSource = cleanTailLines.length > 0 ? cleanTailLines.join("\n") : text;

  if (highlights.length === 0) {
    return tailSource.slice(-maxChars);
  }

  const fileHeader =
    failingFiles.length > 0
      ? `=== FAILING TEST FILES (Re-run only these) ===\n${failingFiles
          .slice(0, 8)
          .map((f) => `- ${f}  (verify with: vp test ${f})`)
          .join("\n")}\n\n`
      : "";

  const summaryBlock = `${fileHeader}=== EXTRACTED FAILURE SUMMARY ===\n${highlights.join("\n")}`.slice(
    0,
    Math.floor(maxChars * 0.6)
  );
  const remaining = Math.max(400, maxChars - summaryBlock.length - 24);
  const tailBlock = `=== TAIL OUTPUT ===\n${tailSource.slice(-remaining)}`;
  return `${summaryBlock}\n\n${tailBlock}`.slice(0, maxChars);
}

export function isInfraGateFailure(text = "") {
  const s = String(text || "");
  return (
    /\b(?:SIGKILL|SIGTERM|ENOMEM|EAGAIN|ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/i.test(s) ||
    /failed to create new OS thread|JavaScript heap out of memory|fatal error: runtime: out of memory|pthread_create failed|Killed\s*$/im.test(
      s
    )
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
  _lowConcurrencyRetry = false,
}) {
  const results = [];

  // 0. Programmatic anti-tamper check before running tests
  const gateIntegrity = checkForbiddenGateFiles({
    repoConfig,
    issueLabels: issue.labels,
    changedFiles,
  });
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

  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const gateAPrefix = cycle > 1 ? "Re-verify Gate A (after Gate B fix)" : "Gate A";
  const checks = repoConfig.gateACommands ?? [];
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
  const scriptLines = ["set +e", "set -uo pipefail"];

  if (repoConfig.installCmd) {
    const isGoInstall = /\bgo\s+mod\b/.test(repoConfig.installCmd);
    const installCheck = isGoInstall || manifestChanged
      ? "true"
      : "[ ! -d node_modules ]";
    scriptLines.push(
      `if ${installCheck}; then`,
      `  echo "@@GATE_START:install@@"`,
      `  _t0=$(date +%s%3N 2>/dev/null || echo 0)`,
      `  bash -euo pipefail -c "$(printf '%s' '${b64(repoConfig.installCmd)}' | base64 -d)"`,
      `  _rc=$?`,
      `  _t1=$(date +%s%3N 2>/dev/null || echo 0)`,
      `  echo "@@GATE_DONE:install:$_rc:$((_t1-_t0))@@"`,
      `  if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi`,
      `fi`
    );
  }

  if (repoConfig.gateAPrepareCmd) {
    scriptLines.push(
      `bash -euo pipefail -c "$(printf '%s' '${b64(repoConfig.gateAPrepareCmd)}' | base64 -d)" || true`
    );
  }

  // Group contiguous parallel checks together so fast sequential checks fail-fast first,
  // while heavy independent checks (affected-typecheck, affected-test, affected-audits)
  // execute concurrently inside the same container.
  const groups = [];
  for (const check of checks) {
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
          `_t0=$(date +%s%3N 2>/dev/null || echo 0)`,
          `timeout --signal=TERM --kill-after=15s ${timeoutSec}s bash -euo pipefail -c "$(printf '%s' '${b64(check.cmd)}' | base64 -d)"`,
          `_rc=$?`,
          `if [ "$_rc" -eq 124 ]; then echo "ERROR: Gate A check '${check.name}' timed out after ${timeoutSec}s (likely a hung test, unclosed timer/handle, or infinite loop)."; fi`,
          `_t1=$(date +%s%3N 2>/dev/null || echo 0)`,
          `echo "@@GATE_DONE:${check.name}:$_rc:$((_t1-_t0))@@"`,
          `if [ "$_rc" -ne 0 ]; then exit "$_rc"; fi`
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
            `_t0=$(date +%s%3N 2>/dev/null || echo 0); ` +
            `timeout --signal=TERM --kill-after=15s ${timeoutSec}s bash -euo pipefail -c "$(printf '%s' '${b64(check.cmd)}' | base64 -d)" >"${logFile}" 2>&1; ` +
            `_rc=$?; ` +
            `if [ "$_rc" -eq 124 ]; then echo "ERROR: Gate A check '${check.name}' timed out after ${timeoutSec}s (likely a hung test, unclosed timer/handle, or infinite loop)." >>"${logFile}"; fi; ` +
            `_t1=$(date +%s%3N 2>/dev/null || echo 0); ` +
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
        `if [ "$_p_fail" -ne 0 ]; then exit 1; fi`
      );
    }
  }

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
        updateIssuePipeline(repoFull, issue.number, {
          phase: "gate_a",
          currentStep: `${gateAPrefix}: ${startedName}`,
        });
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
      }
      if (name !== "install" || !passed) {
        results.push({
          name,
          passed,
          durationMs: dur,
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
export async function runGateB({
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
}) {
  const secReview = buildSecurityReviewInstructions({
    changedFiles: diffSummary.changedFiles,
    issueLabels: issue.labels,
  });
  const auditLog = new SecurityAuditLog(config.runtime?.stateFile);

  // Layer 4: Deterministic 0-token secret & supply-chain scan before invoking Gate B LLM
  const diffScan = scanDiffSecurity({
    diff: diffSummary.diff,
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

  const prompt = renderPrompt("verifier", {
    ISSUE_NUMBER: issue.number,
    ISSUE_TITLE: issue.title,
    ISSUE_LABELS: (issue.labels ?? []).join(", "),
    ISSUE_BODY: issue.body || "(no description)",
    GATE_A_SUMMARY: formatGateASummary(gateA),
    CHANGED_FILES: diffSummary.changedFiles.map((f) => `- ${f}`).join("\n") || "(none)",
    GIT_DIFF: diffSummary.diff || "(empty diff)",
    SECURITY_REVIEW_GUIDANCE: secReview.promptSection,
  });

  const repoFull = `${repoConfig?.owner || ""}/${repoConfig?.name || ""}`;
  const invokeVerifier = (cfg) =>
    invokeAgent({
      config: cfg,
      state,
      logger,
      role: "verifier",
      tier: "high",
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
              ? `Gate B-Sec (${driver}${model ? `/${model}` : ""}) verifying diff + Cloudflare/VerifyX security skills`
              : `Gate B (${driver}${model ? `/${model}` : ""}) verifying diff`,
          });
        }
      },
    });

  // Elevated Gate B-Sec: combine multiple independent LLMs in parallel (e.g. antigravity + claude)
  // for Cloudflare & VerifyX security-sensitive diffs, merging verdicts fail-closed.
  const secDrivers = secReview.elevated ? resolveSecurityReviewDrivers(config, null, state) : [];
  if (secReview.elevated && secDrivers.length > 1) {
    if (repoConfig?.owner && repoConfig?.name) {
      updateIssuePipeline(repoFull, issue.number, {
        phase: "gate_b",
        activeDriver: secDrivers.join(" + "),
        activeModel: "multi-llm-ensemble",
        activeRole: "verifier",
        securityElevated: true,
        currentStep: `Gate B-Sec (${secDrivers.join(" + ")}) combined multi-LLM Cloudflare/VerifyX security review`,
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

  // Enforce cross-model independence: if the primary verifier matches the implementer
  // (e.g. both antigravity/gemini), rotate another healthy provider (claude, cursor, devin)
  // to the front and keep the implementer driver only as last-resort fallback.
  const normImpl = String(implementerDriver || "").trim().toLowerCase();
  const rawVerifierChain = [
    ...String(config.runtime.verifierDriver || "").split(","),
    ...String(config.runtime.verifierFailover || "").split(","),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => Boolean(d) && arr.indexOf(d) === idx);

  let effectiveVerifierConfig = config;
  if (normImpl && rawVerifierChain[0] === normImpl && rawVerifierChain.length > 1) {
    const others = rawVerifierChain.filter((d) => d !== normImpl);
    const rotated = [...others, normImpl];
    effectiveVerifierConfig = {
      ...config,
      runtime: {
        ...config.runtime,
        verifierDriver: rotated[0],
        verifierFailover: rotated.slice(1).join(","),
      },
    };
    logger?.info("gate_b_cross_model_rotated", {
      issue: issue.number,
      implementerDriver: normImpl,
      verifierChain: rotated,
    });
  }

  let agentRes = await invokeVerifier(effectiveVerifierConfig);
  if (agentRes.rateLimited) {
    return { rateLimited: true, passed: false, verdict: null };
  }

  let parsed = agentRes.ok ? extractFinalJson(agentRes.stdout) : null;

  // If the primary verifier crashed or returned malformed non-JSON, immediately fail over
  // to the remaining verifier driver chain instead of blaming the code & re-running Gate A.
  if (!parsed && agentRes.driver) {
    const failedDriver = String(agentRes.driver).toLowerCase();
    const remaining = [
      ...String(config.runtime.verifierDriver || "").split(","),
      ...String(config.runtime.verifierFailover || "").split(","),
    ]
      .map((s) => s.trim().toLowerCase())
      .filter((d, idx, arr) => Boolean(d) && d !== failedDriver && arr.indexOf(d) === idx);

    if (remaining.length > 0) {
      logger?.warn("gate_b_verifier_malformed_failover", {
        issue: issue.number,
        failedDriver,
        fallbackDrivers: remaining,
      });
      const fallbackConfig = {
        ...config,
        runtime: {
          ...config.runtime,
          verifierDriver: remaining[0],
          verifierFailover: remaining.slice(1).join(","),
        },
      };
      const retryRes = await invokeVerifier(fallbackConfig);
      if (retryRes.rateLimited) {
        return { rateLimited: true, passed: false, verdict: null };
      }
      agentRes = retryRes;
      parsed = agentRes.ok ? extractFinalJson(agentRes.stdout) : null;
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

  const verdict = validateVerifierVerdict(parsed);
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
      : "_No structured criteria table returned._",
  ].join("\n");
}
