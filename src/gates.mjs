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
  const rawPass = String(parsed.verdict).toUpperCase() === "PASS";
  const passed = rawPass && !hasFailedCriterion && !hasSeriousDefect;

  return {
    verdict: passed ? "PASS" : "FAIL",
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    criteria,
    defects,
  };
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
  updateIssuePipeline(repoFull, issue.number, {
    phase: "gate_a",
    currentStep: `${gateAPrefix}: installing dependencies`,
    checks: (repoConfig.gateACommands ?? []).map((c) => ({ name: c.name, status: "pending", durationMs: null })),
  });

  // 1. Ensure dependencies are installed inside the worktree (fast with warm pnpm volume)
  if (repoConfig.installCmd) {
    logger?.info("gate_a_install_start", { repo: repoConfig.name, issue: issue.number });
    const installRes = await sandboxRunner({
      runtime: config.runtime,
      worktreePath,
      baseRepoPath,
      shellCmd: repoConfig.installCmd,
      readOnly: false,
      timeoutMs: 10 * 60 * 1000,
    });
    if (installRes.code !== 0) {
      return {
        passed: false,
        results: [
          {
            name: "install",
            passed: false,
            durationMs: installRes.durationMs,
            output: `${installRes.stdout}\n${installRes.stderr}`.trim().slice(-4000),
          },
        ],
      };
    }
  }

  // 2. Run every configured deterministic check in order, failing fast on error
  for (const check of repoConfig.gateACommands ?? []) {
    logger?.info("gate_a_check_start", { check: check.name, issue: issue.number });
    updateIssuePipeline(repoFull, issue.number, {
      phase: "gate_a",
      currentStep: `${gateAPrefix}: ${check.name}`,
    });
    upsertPipelineCheck(repoFull, issue.number, { name: check.name, status: "running", durationMs: null });
    const res = await sandboxRunner({
      runtime: config.runtime,
      worktreePath,
      baseRepoPath,
      shellCmd: check.cmd,
      readOnly: false,
      timeoutMs: 15 * 60 * 1000,
    });

    const passed = res.code === 0;
    upsertPipelineCheck(repoFull, issue.number, {
      name: check.name,
      status: passed ? "passed" : "failed",
      durationMs: res.durationMs,
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    results.push({
      name: check.name,
      passed,
      durationMs: res.durationMs,
      output: passed ? combined.slice(-600) : combined.slice(-5000),
    });

    logger?.info("gate_a_check_done", {
      check: check.name,
      passed,
      durationMs: res.durationMs,
    });

    if (!passed) {
      return { passed: false, results };
    }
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
  const secDrivers = secReview.elevated ? resolveSecurityReviewDrivers(config) : [];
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
