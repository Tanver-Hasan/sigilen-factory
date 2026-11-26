import fs from "node:fs";
import path from "node:path";
import { invokeAgent } from "./drivers/index.mjs";
import { runCmd } from "./exec.mjs";
import { ensureBaseRepo } from "./worktree.mjs";

const SECRET_PATTERNS = [
  { name: "github_pat", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{24,}\b/ },
  { name: "github_fine_grained_pat", re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/ },
  { name: "anthropic_api_key", re: /\bsk-ant-(?:api|usr)[A-Za-z0-9_-]{24,}\b/ },
  { name: "aws_access_key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "pem_private_key", re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: "cloudflare_secret_assignment", re: /CLOUDFLARE_(?:API_TOKEN|GLOBAL_API_KEY)\s*[:=]\s*["']?[A-Za-z0-9_-]{32,}["']?/i },
];

const PLACEHOLDER_ALLOWLIST = /(?:example|dummy|placeholder|fake|mock|test[_-]?key|redacted|xxxx|00000000|12345678)/i;

const SUPPLY_CHAIN_PROTECTED_FILES = [
  "pnpm-workspace.yaml",
  ".npmrc",
  ".mcp.json",
  "CLAUDE.md",
  "AGENTS.md",
];

const SECURITY_SENSITIVE_PREFIXES = [
  "packages/server/",
  "packages/management/",
  "packages/agent-gateway/",
  "packages/control-plane/",
  "packages/signer/",
  "packages/vault/",
  "packages/rebac/",
  "migrations/",
  "architecture/threat-model/",
];

const SECURITY_SENSITIVE_LABELS = new Set([
  "security",
  "priority:P0",
  "priority:P1",
  "vault",
  "signer",
  "control-plane",
  "rbac",
  "platform-idp",
]);

/**
 * Layer 4: Deterministic 0-token security scanner run on every diff before Gate B / git push.
 * Catches leaked secrets, supply-chain tampering (pnpm-workspace.yaml / .npmrc / lifecycle scripts),
 * and unauthorized edits to agent instruction files (CLAUDE.md / AGENTS.md / .mcp.json).
 */
export function scanDiffSecurity({ diff = "", changedFiles = [], issueLabels = [] }) {
  const labelSet = new Set(issueLabels);
  const allowTooling = labelSet.has("ci") || labelSet.has("tooling") || labelSet.has("security-config");
  const secretFindings = [];
  const supplyChainFindings = [];

  // 1. Scan only added lines in the unified diff for secrets & lifecycle script injections
  let currentFile = "";
  for (const line of String(diff || "").split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const added = line.slice(1);
    const isTestFile = /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|\.test\.|\.spec\./i.test(currentFile);

    if (!isTestFile && !PLACEHOLDER_ALLOWLIST.test(added)) {
      for (const pat of SECRET_PATTERNS) {
        if (pat.re.test(added)) {
          secretFindings.push({
            rule: pat.name,
            file: currentFile || "(unknown)",
            detail: `Potential hardcoded secret (${pat.name}) detected in added line`,
          });
        }
      }
    }

    if (
      !allowTooling &&
      currentFile.endsWith("package.json") &&
      /"(?:preinstall|postinstall|install)"\s*:/.test(added)
    ) {
      supplyChainFindings.push({
        rule: "lifecycle_script_injection",
        file: currentFile,
        detail: "Added npm lifecycle script (preinstall/postinstall) without ci/tooling label",
      });
    }
  }

  // 2. Guard VoidZero / pnpm 12 supply-chain & agent instruction files
  if (!allowTooling) {
    for (const file of changedFiles) {
      if (SUPPLY_CHAIN_PROTECTED_FILES.includes(file)) {
        supplyChainFindings.push({
          rule: "protected_supply_chain_or_agent_config",
          file,
          detail: `Protected supply-chain/agent config "${file}" modified without ci/tooling label`,
        });
      }
    }
  }

  return {
    passed: secretFindings.length === 0 && supplyChainFindings.length === 0,
    secretFindings,
    supplyChainFindings,
  };
}

/**
 * Layer 1: Determine whether a PR requires elevated Gate B-Sec review and assemble
 * the attached Cloudflare + VerifyX security review skill instructions.
 */
export function buildSecurityReviewInstructions({ changedFiles = [], issueLabels = [] }) {
  const touchesSensitivePath = changedFiles.some(
    (f) =>
      SECURITY_SENSITIVE_PREFIXES.some((prefix) => f.startsWith(prefix)) ||
      f.endsWith("wrangler.toml") ||
      f.endsWith("wrangler.jsonc")
  );
  const hasSecurityLabel = (issueLabels ?? []).some((l) => SECURITY_SENSITIVE_LABELS.has(l));
  const elevated = touchesSensitivePath || hasSecurityLabel;

  const attachedSkills = [
    "cloudflare-security-review (Workers/D1/KV/DO tenant isolation & secret hygiene)",
    "VerifyX/.agents/skills/security-audit",
    "VerifyX/.agents/skills/threat-model-review",
  ];

  if (!elevated) {
    return {
      elevated: false,
      attachedSkills: [],
      promptSection: "Standard security check: verify no leaked secrets, safe input validation, and no weakened supply-chain configs.",
    };
  }

  const promptSection = [
    "**ELEVATED GATE B-SEC ACTIVE** — This change touches security-sensitive paths or Cloudflare Worker/auth boundaries.",
    "You MUST apply the attached security review skills before approving:",
    ...attachedSkills.map((s) => `- ${s}`),
    "",
    "Verify explicitly:",
    "1. **Cloudflare Workers / Tenant Isolation:** Every D1 query, KV/R2 key, and DO ID is scoped to the verified tenant; zero shared mutable state across requests; no SSRF in `fetch()`.",
    "2. **Auth / OAuth / Agent Boundaries:** Fail-closed scope/aud/iss/exp checks; human vs. delegated agent callers (`act`/OBO) handled cleanly; signed receipts & audit logs attribute the exact acting `client_id`.",
    "3. **Secret Hygiene & Supply Chain:** Zero hardcoded secrets or token logging; timing-safe secret comparisons; no weakening of `pnpm-workspace.yaml` (`allowBuilds` / `minimumReleaseAge`) or threat-model evidence.",
  ].join("\n");

  return { elevated: true, attachedSkills, promptSection };
}

/**
 * Layer 5: Persistent append-only JSONL security audit trail (`/state/audit.jsonl`).
 */
export class SecurityAuditLog {
  constructor(stateFilePath) {
    const dir = path.dirname(stateFilePath || "./.factory/state.json");
    this.auditPath = path.join(dir, "audit.jsonl");
  }

  record(event) {
    const entry = {
      ts: new Date().toISOString(),
      ...event,
    };
    try {
      fs.mkdirSync(path.dirname(this.auditPath), { recursive: true });
      fs.appendFileSync(this.auditPath, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // Non-fatal in read-only test contexts
    }
    return entry;
  }

  getSummary(limit = 40) {
    let entries = [];
    try {
      if (fs.existsSync(this.auditPath)) {
        const raw = fs.readFileSync(this.auditPath, "utf8");
        entries = raw
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
      }
    } catch {
      entries = [];
    }

    const secretBlocks = entries.filter((e) => e.event === "gate_a_sec_blocked" && (e.secretCount || 0) > 0).length;
    const supplyChainBlocks = entries.filter((e) => e.event === "gate_a_sec_blocked" && (e.supplyChainCount || 0) > 0).length;
    const securityReviewsPassed = entries.filter((e) => e.event === "gate_b_sec_verdict" && e.passed).length;
    const securityReviewsFailed = entries.filter((e) => e.event === "gate_b_sec_verdict" && !e.passed).length;

    return {
      totalEvents: entries.length,
      secretBlocks,
      supplyChainBlocks,
      securityReviewsPassed,
      securityReviewsFailed,
      controls: {
        containerHardening: "--cap-drop=ALL · no-new-privileges · pids-limit=256",
        managedPolicy: "/etc/claude-code/managed-settings.json (read-only)",
        supplyChainGuard: "pnpm-workspace.yaml · .npmrc · lifecycle scripts · CLAUDE.md/AGENTS.md",
        securitySkills: [
          "cloudflare-security-review",
          "VerifyX/security-audit",
          "VerifyX/threat-model-review",
        ],
      },
      recent: entries.slice(-limit).reverse(),
    };
  }
}

const VALID_SECURITY_DRIVERS = ["claude", "antigravity", "cursor", "devin"];

/**
 * Resolve the list of independent LLM drivers to combine for a security review.
 * Defaults to a 2-LLM ensemble (e.g. antigravity + claude) so Cloudflare & VerifyX
 * security reviews combine multiple model families fail-closed.
 */
export function resolveSecurityReviewDrivers(config, requestedDrivers = null) {
  if (Array.isArray(requestedDrivers) && requestedDrivers.length > 0) {
    const cleaned = requestedDrivers
      .map((d) => String(d || "").trim().toLowerCase())
      .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx);
    if (cleaned.length > 0) return cleaned;
  }

  const envList = String(process.env.FACTORY_SECURITY_DRIVERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx);
  if (envList.length > 0) return envList;

  const ordered = [
    ...String(config?.runtime?.verifierDriver || "antigravity").split(","),
    ...String(config?.runtime?.verifierFailover || "claude,cursor,devin").split(","),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx);

  const multiEnabled = process.env.FACTORY_SECURITY_MULTI_LLM !== "false";
  const count = multiEnabled ? Math.min(2, ordered.length) : 1;
  return ordered.slice(0, Math.max(1, count));
}

/**
 * Fail-closed combiner for multi-LLM security review verdicts.
 * PASSES only if every reviewer returned PASS with zero failed criteria and zero blocker/major defects.
 */
export function combineSecurityVerdicts(reviews = []) {
  const valid = (reviews || []).filter((r) => r && r.verdict);
  if (valid.length === 0) {
    return {
      verdict: "FAIL",
      summary: "No valid security reviewer verdicts returned (fail closed).",
      criteria: [],
      defects: [
        {
          severity: "blocker",
          file: "",
          line: 0,
          issue: "All security review LLMs failed to return a valid verdict",
          required_fix: "Re-run multi-LLM security verification",
        },
      ],
      reviewers: [],
    };
  }

  const criteriaMap = new Map();
  const defectSeen = new Set();
  const mergedDefects = [];
  const reviewerSummaries = [];

  for (const r of valid) {
    const tag = `${r.driver || "verifier"}/${r.model || "default"}`;
    const v = r.verdict;
    const criteria = Array.isArray(v.criteria) ? v.criteria : [];
    const defects = Array.isArray(v.defects) ? v.defects : [];

    for (const c of criteria) {
      const key = String(c?.criterion || "").trim().toLowerCase();
      if (!key) continue;
      const status = String(c?.status || "FAIL").toUpperCase() === "PASS" ? "PASS" : "FAIL";
      const evidence = `[${tag}] ${String(c?.evidence || "").trim()}`.trim();
      const prev = criteriaMap.get(key);
      if (!prev) {
        criteriaMap.set(key, { criterion: c.criterion, status, evidence });
      } else {
        criteriaMap.set(key, {
          criterion: prev.criterion,
          status: prev.status === "PASS" && status === "PASS" ? "PASS" : "FAIL",
          evidence: `${prev.evidence}; ${evidence}`,
        });
      }
    }

    for (const d of defects) {
      const dedupeKey = `${String(d?.severity || "").toLowerCase()}|${String(d?.file || "").trim()}|${Number(d?.line || 0)}|${String(d?.issue || "").trim().toLowerCase()}`;
      if (defectSeen.has(dedupeKey)) continue;
      defectSeen.add(dedupeKey);
      mergedDefects.push({
        ...d,
        issue: `[${tag}] ${String(d?.issue || "").trim()}`,
      });
    }

    const rPassed = String(v.verdict || "").toUpperCase() === "PASS";
    const rSummary = typeof v.summary === "string" ? v.summary.trim() : "";
    if (!rPassed && defects.length === 0 && rSummary) {
      const synthKey = `major||0|${rSummary.toLowerCase().slice(0, 120)}`;
      if (!defectSeen.has(synthKey)) {
        defectSeen.add(synthKey);
        mergedDefects.push({
          severity: "major",
          file: "",
          line: 0,
          issue: `[${tag}] ${rSummary.slice(0, 400)}`,
          required_fix: "Address the reviewer finding above so verification passes.",
        });
      }
    }
    reviewerSummaries.push({
      driver: r.driver || "verifier",
      model: r.model || "default",
      verdict: rPassed ? "PASS" : "FAIL",
      passed: rPassed,
      defectCount: defects.length,
      summary: rSummary,
    });
  }

  const allPassed =
    reviewerSummaries.every((r) => r.passed) &&
    ![...criteriaMap.values()].some((c) => c.status !== "PASS") &&
    !mergedDefects.some((d) => ["blocker", "major"].includes(String(d?.severity || "").toLowerCase()));

  const breakdown = reviewerSummaries.map((r) => `${r.driver}/${r.model}: ${r.verdict}`).join(", ");
  const failNotes = reviewerSummaries
    .filter((r) => !r.passed && r.summary)
    .map((r) => `[${r.driver}/${r.model}] ${r.summary}`)
    .join(" | ");
  return {
    verdict: allPassed ? "PASS" : "FAIL",
    summary: failNotes
      ? `Combined ${reviewerSummaries.length}-LLM Security Verdict (${breakdown}). ${failNotes}`
      : `Combined ${reviewerSummaries.length}-LLM Security Verdict (${breakdown}).`,
    criteria: [...criteriaMap.values()],
    defects: mergedDefects,
    reviewers: reviewerSummaries,
  };
}

/**
 * Manually trigger a read-only 5-layer security review against a specific PR number
 * OR a target path/scope on the repo's default branch.
 * Supports combining multiple independent LLMs in parallel (fail-closed) for Cloudflare & VerifyX security audits.
 */
export async function runManualSecurityReview({
  config,
  repoConfig,
  prNumber = null,
  scope = "",
  driver = "auto",
  drivers = null,
  state,
  logger,
  sandboxRunner,
  agentInvoker = invokeAgent,
}) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  const basePath = await ensureBaseRepo(config.runtime.reposDir, repoConfig);
  const auditLog = new SecurityAuditLog(config.runtime?.stateFile);

  let diffText = "";
  let changedFiles = [];
  if (prNumber) {
    const [diffRes, filesRes] = await Promise.all([
      runCmd("gh", ["pr", "diff", String(prNumber), "-R", repoFull], { timeoutMs: 45_000 }),
      runCmd(
        "gh",
        ["pr", "view", String(prNumber), "-R", repoFull, "--json", "files", "--jq", ".files[].path"],
        { timeoutMs: 30_000 }
      ),
    ]);
    if (diffRes.code !== 0) {
      throw new Error(`Failed to fetch PR #${prNumber} diff: ${(diffRes.stderr || "").slice(0, 300)}`);
    }
    diffText = diffRes.stdout.slice(0, 60_000);
    changedFiles = filesRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  const diffScan = prNumber
    ? scanDiffSecurity({ diff: diffText, changedFiles, issueLabels: ["security"] })
    : { passed: true, secretFindings: [], supplyChainFindings: [] };

  const selectedDriver = String(driver || "auto").toLowerCase();
  const targetDrivers =
    Array.isArray(drivers) && drivers.length > 0
      ? resolveSecurityReviewDrivers(config, drivers)
      : selectedDriver !== "auto" && VALID_SECURITY_DRIVERS.includes(selectedDriver)
        ? [selectedDriver]
        : resolveSecurityReviewDrivers(config, null);

  const targetDesc = prNumber
    ? `Pull Request #${prNumber} (${changedFiles.length} changed files)`
    : `Repository scope: ${scope || "packages/server, packages/management, packages/agent-gateway"}`;

  const prompt = [
    `# Role: Manual Security Audit Agent (Read-Only) — ${repoFull}`,
    `Target: **${targetDesc}**`,
    "",
    "Apply all attached security skills strictly in read-only mode:",
    "- `cloudflare-security-review` (Workers/D1/KV/DO tenant isolation, SSRF, binding/secret hygiene)",
    "- `VerifyX/.agents/skills/security-audit`",
    "- `VerifyX/.agents/skills/threat-model-review`",
    "",
    "Check for: tenant isolation bypasses, OAuth/OIDC/agent-boundary (`act`/OBO) flaws, secret/token leakage, timing attacks, injection/SSRF, and supply-chain risks (`pnpm-workspace.yaml`, lifecycle scripts).",
    prNumber
      ? `\n## Changed Files\n${changedFiles.map((f) => `- ${f}`).join("\n")}\n\n## PR Diff\n\`\`\`diff\n${diffText}\n\`\`\``
      : `\nInspect the files in \`${scope || "packages/server"}\` directly using read-only tools.`,
    "",
    "Respond concisely in Markdown with:",
    "1. **Verdict:** `PASS` or `FAIL`",
    "2. **Executive Summary** (2-3 sentences)",
    "3. **Findings** (severity `blocker`/`major`/`minor`, `file:line`, impact, and concrete fix)",
  ].join("\n");

  logger?.info("manual_security_review_start", {
    repo: repoFull,
    pr: prNumber || null,
    scope: scope || null,
    drivers: targetDrivers,
  });

  const runSingleReviewer = async (drv) => {
    const reviewConfig = {
      ...config,
      runtime: {
        ...config.runtime,
        verifierDriver: drv,
        verifierFailover: "",
      },
    };
    const res = await agentInvoker({
      config: reviewConfig,
      state,
      logger,
      role: "verifier",
      tier: "high",
      prompt,
      worktreePath: basePath,
      baseRepoPath: basePath,
      readOnly: true,
      ...(sandboxRunner ? { sandboxRunner } : {}),
    });
    if (!res.ok) {
      return {
        driver: res.driver || drv,
        model: res.model || "default",
        passed: false,
        verdict: "FAIL",
        error: (res.stderr || res.stdout || "reviewer failed").slice(0, 400),
        report: `⚠️ Reviewer \`${drv}\` failed: ${(res.stderr || res.stdout || "unknown error").slice(0, 400)}`,
      };
    }
    const report = String(res.stdout || "").trim();
    const reviewerPassed = !/\bVerdict:\s*`?FAIL`?\b/i.test(report);
    return {
      driver: res.driver || drv,
      model: res.model || "default",
      passed: reviewerPassed,
      verdict: reviewerPassed ? "PASS" : "FAIL",
      error: null,
      report,
    };
  };

  const reviewers = await Promise.all(targetDrivers.map((drv) => runSingleReviewer(drv)));
  const passed = diffScan.passed && reviewers.length > 0 && reviewers.every((r) => r.passed);

  const combinedReport =
    reviewers.length === 1
      ? reviewers[0].report
      : [
          `## Combined ${reviewers.length}-LLM Security Review (${passed ? "PASS" : "FAIL"})`,
          reviewers.map((r) => `- **${r.driver}/${r.model}**: \`${r.verdict}\``).join("\n"),
          ...reviewers.map(
            (r) => `\n---\n### Reviewer: \`${r.driver}/${r.model}\` (${r.verdict})\n\n${r.report}`
          ),
        ].join("\n");

  const combinedDriver = reviewers.map((r) => r.driver).join(" + ");
  const combinedModel = reviewers.map((r) => r.model).join(" + ");

  auditLog.record({
    event: "manual_security_review",
    repo: repoFull,
    pr: prNumber || null,
    scope: scope || null,
    driver: combinedDriver,
    model: combinedModel,
    reviewers: reviewers.map((r) => ({ driver: r.driver, model: r.model, verdict: r.verdict })),
    passed,
    secretCount: diffScan.secretFindings.length,
    supplyChainCount: diffScan.supplyChainFindings.length,
  });

  return {
    passed,
    verdict: passed ? "PASS" : "FAIL",
    driver: combinedDriver,
    model: combinedModel,
    reviewers: reviewers.map((r) => ({
      driver: r.driver,
      model: r.model,
      verdict: r.verdict,
      passed: r.passed,
    })),
    target: targetDesc,
    diffScan,
    report: combinedReport,
  };
}

