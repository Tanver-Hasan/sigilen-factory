import { renderPrompt } from "./config.mjs";
import { invokeAgent } from "./drivers/index.mjs";
import { runInSandbox } from "./drivers/sandbox.mjs";
import { checkForbiddenGateFiles } from "./policy.mjs";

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
    const res = await sandboxRunner({
      runtime: config.runtime,
      worktreePath,
      baseRepoPath,
      shellCmd: check.cmd,
      readOnly: false,
      timeoutMs: 15 * 60 * 1000,
    });

    const passed = res.code === 0;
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
  state,
  logger,
  issue,
  gateA,
  diffSummary,
  worktreePath,
  baseRepoPath,
  sandboxRunner = runInSandbox,
}) {
  const prompt = renderPrompt("verifier", {
    ISSUE_NUMBER: issue.number,
    ISSUE_TITLE: issue.title,
    ISSUE_LABELS: (issue.labels ?? []).join(", "),
    ISSUE_BODY: issue.body || "(no description)",
    GATE_A_SUMMARY: formatGateASummary(gateA),
    CHANGED_FILES: diffSummary.changedFiles.map((f) => `- ${f}`).join("\n") || "(none)",
    GIT_DIFF: diffSummary.diff || "(empty diff)",
  });

  const agentRes = await invokeAgent({
    config,
    state,
    logger,
    role: "verifier",
    tier: "high",
    prompt,
    worktreePath,
    baseRepoPath,
    readOnly: true,
    sandboxRunner,
  });

  if (agentRes.rateLimited) {
    return { rateLimited: true, passed: false, verdict: null };
  }
  if (!agentRes.ok) {
    return {
      rateLimited: false,
      passed: false,
      verdict: validateVerifierVerdict(null),
      rawError: agentRes.stderr,
    };
  }

  const parsed = extractFinalJson(agentRes.stdout);
  const verdict = validateVerifierVerdict(parsed);
  return {
    rateLimited: false,
    passed: verdict.verdict === "PASS",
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
