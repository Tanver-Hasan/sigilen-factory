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
  "docs/security/threat-model/",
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

    if (!isTestFile) {
      for (const pat of SECRET_PATTERNS) {
        // Judge the matched value itself: placeholder words elsewhere on the line
        // (e.g. a trailing "// example" comment) must not hide a real credential.
        const match = added.match(pat.re);
        if (match && !PLACEHOLDER_ALLOWLIST.test(match[0])) {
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
      // Match by basename: nested AGENTS.md / CLAUDE.md / .mcp.json are agent instruction files too.
      if (SUPPLY_CHAIN_PROTECTED_FILES.includes(path.posix.basename(file))) {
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
 * the attached Cloudflare + Sigilen security review skill instructions.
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
    "Sigilen/.agents/skills/security-audit",
    "Sigilen/.agents/skills/threat-model-review",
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
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;
const summaryCache = new Map();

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
      // Rotate at 5 MB (one previous file kept) so the trail cannot grow without bound.
      if (fs.existsSync(this.auditPath) && fs.statSync(this.auditPath).size > AUDIT_ROTATE_BYTES) {
        fs.renameSync(this.auditPath, `${this.auditPath}.1`);
      }
      fs.appendFileSync(this.auditPath, JSON.stringify(entry) + "\n", "utf8");
    } catch {
      // Non-fatal in read-only test contexts
    }
    return entry;
  }

  getSummary(limit = 40) {
    // The UI polls this: re-parse only when the trail actually changed.
    const files = [`${this.auditPath}.1`, this.auditPath].filter((f) => fs.existsSync(f));
    const signature = files.map((f) => {
      const st = fs.statSync(f);
      return `${f}:${st.size}:${st.mtimeMs}`;
    }).join("|");
    const cached = summaryCache.get(this.auditPath);
    if (cached && cached.signature === signature && cached.limit === limit) return cached.summary;
    const summary = this._computeSummary(files, limit);
    summaryCache.set(this.auditPath, { signature, limit, summary });
    return summary;
  }

  _computeSummary(files, limit) {
    let entries = [];
    try {
      if (files.length > 0) {
        const raw = files.map((f) => fs.readFileSync(f, "utf8")).join("\n");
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
          "Sigilen/security-audit",
          "Sigilen/threat-model-review",
        ],
      },
      recent: entries.slice(-limit).reverse(),
    };
  }
}

const VALID_SECURITY_DRIVERS = ["claude", "antigravity", "cursor", "devin", "codex", "gemini"];

/**
 * Resolve the list of independent LLM drivers to combine for a security review.
 * Defaults to a 2-LLM ensemble (e.g. antigravity + claude) so Cloudflare & Sigilen
 * security reviews combine multiple model families fail-closed.
 */
export function resolveSecurityReviewDrivers(config, requestedDrivers = null, state = null) {
  const filterHealthy = (list) => {
    if (!state?.isDriverCoolingDown) return list;
    const healthy = list.filter((d) => !state.isDriverCoolingDown(d));
    return healthy.length > 0 ? healthy : list;
  };

  if (Array.isArray(requestedDrivers) && requestedDrivers.length > 0) {
    const cleaned = requestedDrivers
      .map((d) => String(d || "").trim().toLowerCase())
      .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx);
    if (cleaned.length > 0) return filterHealthy(cleaned);
  }

  const envList = String(process.env.FACTORY_SECURITY_DRIVERS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx);
  if (envList.length > 0) return filterHealthy(envList);

  const ordered = filterHealthy([
    ...String(config?.runtime?.verifierDriver || "antigravity").split(","),
    ...String(config?.runtime?.verifierFailover || "claude,cursor,devin").split(","),
  ]
    .map((s) => s.trim().toLowerCase())
    .filter((d, idx, arr) => VALID_SECURITY_DRIVERS.includes(d) && arr.indexOf(d) === idx));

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
      const raw = String(c?.status || "FAIL").toUpperCase();
      const status = raw === "PASS" || raw === "DEFERRED" ? raw : "FAIL";
      const evidence = `[${tag}] ${String(c?.evidence || "").trim()}`.trim();
      const prev = criteriaMap.get(key);
      if (!prev) {
        criteriaMap.set(key, { criterion: c.criterion, status, evidence });
      } else {
        criteriaMap.set(key, {
          criterion: prev.criterion,
          status: prev.status === "FAIL" || status === "FAIL" ? "FAIL" : prev.status === "DEFERRED" || status === "DEFERRED" ? "DEFERRED" : "PASS",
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
    ![...criteriaMap.values()].some((c) => c.status === "FAIL") &&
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
    deferred: [...criteriaMap.values()].filter((c) => c.status === "DEFERRED").map((c) => ({ criterion: String(c.criterion || ""), evidence: String(c.evidence || "") })),
    defects: mergedDefects,
    reviewers: reviewerSummaries,
  };
}

/**
 * Read the PASS/FAIL verdict from a Markdown security report. Tolerates emphasis, backticks and
 * heading styles (`**Verdict:** \`FAIL\``, `## Verdict\nPASS`). Any FAIL (including an ambiguous
 * line naming both) wins; a report without an explicit verdict returns null so callers fail closed.
 */
export function parseReportVerdict(report) {
  const lines = String(report || "").split(/\r?\n/);
  let sawPass = false;
  for (let i = 0; i < lines.length; i++) {
    const labelAt = lines[i].search(/\bverdict\b/i);
    if (labelAt < 0) continue;
    let segment = lines[i].slice(labelAt + "verdict".length);
    if (!/[a-z]/i.test(segment)) {
      segment = lines.slice(i + 1).find((line) => line.trim()) || "";
    }
    const tokens = [
      ...segment
        .slice(0, 160)
        .replace(/\b(?:fail[- ](?:closed|open|safe)|pass[- ]through)\b/gi, "")
        .matchAll(/\b(PASS|FAIL)(?:ED)?\b/gi),
    ].map((m) => m[1].toUpperCase());
    if (tokens.includes("FAIL")) return "FAIL";
    if (tokens.includes("PASS")) sawPass = true;
  }
  return sawPass ? "PASS" : null;
}

/**
 * Manually trigger a read-only 5-layer security review against a specific PR number
 * OR a target path/scope on the repo's default branch.
 * Supports combining multiple independent LLMs in parallel (fail-closed) for Cloudflare & Sigilen security audits.
 *
 * @param {{
 *   config: any, repoConfig: any, prNumber?: number | null, scope?: string, customInstructions?: string,
 *   methodology?: string, driver?: string, drivers?: string[] | null,
 *   onProgress?: ((progress: { phase?: string, step?: string }) => void) | null,
 *   state?: any, logger?: any, sandboxRunner?: any, agentInvoker?: (args: any) => Promise<any>
 * }} params
 */
export async function runManualSecurityReview({
  config,
  repoConfig,
  prNumber = null,
  scope = "",
  customInstructions = "",
  methodology = "cloudflare-6-phase",
  driver = "auto",
  drivers = null,
  onProgress = null,
  state,
  logger,
  sandboxRunner,
  agentInvoker = invokeAgent,
}) {
  const repoFull = `${repoConfig.owner}/${repoConfig.name}`;
  onProgress?.({ phase: "recon", step: "Syncing read-only repo checkout & running 0-token diff scan" });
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

  const customBlock = String(customInstructions || "").trim()
    ? `\n## Custom Owner Focus\n${String(customInstructions).trim()}\n`
    : "";

  const prompt = [
    `# Role: Cloudflare Security Audit Agent (Read-Only, 6-Phase Methodology) — ${repoFull}`,
    `Target: **${targetDesc}**`,
    "",
    "Follow the **Cloudflare `security-audit-skill` 6-phase workflow** (`https://github.com/cloudflare/security-audit-skill`) plus Sigilen security skills strictly in read-only mode:",
    "- `cloudflare-security-review` (Workers/D1/KV/DO tenant isolation, SSRF/egress, binding/secret hygiene, isolate mutable state)",
    "- `Sigilen/.agents/skills/security-audit`",
    "- `Sigilen/.agents/skills/threat-model-review`",
    customBlock,
    "Execute these phases:",
    "1. **Reconnaissance & Coverage Ledger:** Map trust boundaries, entry points, and data stores in scope.",
    "2. **Coverage-Led Hunting:** Check tenant isolation, OAuth/OIDC/agent delegation (`act`/OBO), secret hygiene, timing attacks, SSRF/injection, LLM prompt injection, and supply-chain integrity.",
    "3. **Self-Falsification Check:** Verify every candidate against actual middleware/guards/tests to eliminate false positives.",
    prNumber
      ? `\n## Changed Files\n${changedFiles.map((f) => `- ${f}`).join("\n")}\n\n## PR Diff\n\`\`\`diff\n${diffText}\n\`\`\``
      : `\nInspect the files in \`${scope || "packages/server"}\` directly using read-only tools.`,
    "",
    "Respond cleanly in Markdown with:",
    "1. **Verdict:** `PASS` or `FAIL`",
    "2. **Coverage Ledger** (compact table of audited surfaces)",
    "3. **Confirmed Findings** (severity `blocker`/`major`/`minor`, `file:line`, exploit path, concrete fix — or `None`)",
    "4. **Needs Validation** (items requiring runtime/config verification — or `None`)",
  ].join("\n");

  logger?.info("manual_security_review_start", {
    repo: repoFull,
    pr: prNumber || null,
    scope: scope || null,
    methodology,
    drivers: targetDrivers,
  });

  const runSingleReviewer = async (drv, customPrompt = prompt, phaseLabel = "hunting") => {
    onProgress?.({ phase: phaseLabel, step: `Running ${drv} (${phaseLabel})` });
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
      prompt: customPrompt,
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
    const reviewerPassed = parseReportVerdict(report) === "PASS";
    return {
      driver: res.driver || drv,
      model: res.model || "default",
      passed: reviewerPassed,
      verdict: reviewerPassed ? "PASS" : "FAIL",
      error: null,
      report,
    };
  };

  let reviewers = [];
  if (methodology === "hunter-verifier" && targetDrivers.length >= 2) {
    // True cloudflare/security-audit-skill 2-stage pipeline: Hunter != Independent Falsifier
    onProgress?.({ phase: "hunting", step: `Phase 1-2: ${targetDrivers[0]} mapping coverage ledger & hunting candidates` });
    const hunter = await runSingleReviewer(targetDrivers[0], prompt, "hunting");
    if (hunter.error) {
      // A failed hunt leaves nothing to falsify: fail closed instead of letting the
      // falsifier "pass" an empty candidate list.
      reviewers = [{ ...hunter, role: "hunter" }];
    } else {
      onProgress?.({ phase: "validating", step: `Phase 3-5: ${targetDrivers[1]} independently falsifying candidate findings` });
      const falsifierPrompt = [
        `# Role: Independent Security Falsifier / Verifier (Phase 3–5) — ${repoFull}`,
        `Target: **${targetDesc}**`,
        "",
        `An independent Hunter agent (\`${hunter.driver}/${hunter.model}\`) produced the candidate security audit below.`,
        "**Your job (Cloudflare `security-audit-skill` Phase 3):** Independently inspect the referenced `file:line` locations in this read-only repo and **attempt to disprove/falsify each candidate**.",
        "- Classify every candidate as **`CONFIRMED`**, **`NEEDS_VALIDATION`**, or **`REJECTED`** (false positive, citing the exact guard/test that disproves it).",
        "- End with **Verdict:** `PASS` if zero `CONFIRMED` blocker/major vulnerabilities remain, otherwise **Verdict:** `FAIL`.",
        "",
        "## Hunter Candidate Report",
        hunter.report.slice(0, 24_000),
      ].join("\n");
      const verifier = await runSingleReviewer(targetDrivers[1], falsifierPrompt, "validating");
      reviewers = [
        { ...hunter, role: "hunter" },
        { ...verifier, role: "falsifier" },
      ];
    }
  } else {
    onProgress?.({ phase: "hunting", step: `Running ${targetDrivers.join(" + ")} in parallel (6-phase Cloudflare skill)` });
    reviewers = await Promise.all(targetDrivers.map((drv) => runSingleReviewer(drv, prompt, "hunting")));
  }

  onProgress?.({ phase: "reporting", step: "Compiling verified security report & audit log" });
  const passed =
    methodology === "hunter-verifier" && reviewers.length === 2
      ? diffScan.passed && reviewers[1].passed
      : diffScan.passed && reviewers.length > 0 && reviewers.every((r) => r.passed);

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

