import fs from "node:fs";
import path from "node:path";
import { sendFactoryAlert } from "./alerts.mjs";
import { FACTORY_ROOT } from "./config.mjs";
import { validateDeployedService } from "./deploy-check.mjs";
import { closeIssue, createIssue, ensureFactoryLabels, fetchOpenIssuesByLabel } from "./github.mjs";

/**
 * Parse the simple YAML control-band config (`config/bands.yaml`) without extra dependencies.
 */
export function loadControlBands(bandsPath = path.join(FACTORY_ROOT, "config", "bands.yaml")) {
  const defaults = {
    repo: "Sigilen",
    maxLatencyMs: 2500,
    requireHttpsHsts: true,
    services: [
      { name: "platform-idp", enabled: true },
      { name: "customer-cp", enabled: true },
      { name: "customer-console", enabled: true },
    ],
  };
  if (!fs.existsSync(bandsPath)) return defaults;

  const raw = fs.readFileSync(bandsPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const services = [];
  let currentSvc = null;
  let repo = defaults.repo;
  let maxLatencyMs = defaults.maxLatencyMs;
  let requireHttpsHsts = defaults.requireHttpsHsts;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const repoM = trimmed.match(/^repo:\s*(.+)$/);
    if (repoM) {
      repo = repoM[1].trim();
      continue;
    }
    const latM = trimmed.match(/^max_latency_ms:\s*(\d+)$/);
    if (latM) {
      maxLatencyMs = Number.parseInt(latM[1], 10);
      continue;
    }
    const hstsM = trimmed.match(/^require_https_hsts:\s*(true|false)$/i);
    if (hstsM) {
      requireHttpsHsts = hstsM[1].toLowerCase() === "true";
      continue;
    }
    const nameM = trimmed.match(/^-\s*name:\s*(.+)$/);
    if (nameM) {
      currentSvc = { name: nameM[1].trim(), enabled: true };
      services.push(currentSvc);
      continue;
    }
    const enM = trimmed.match(/^enabled:\s*(true|false)$/i);
    if (enM && currentSvc) {
      currentSvc.enabled = enM[1].toLowerCase() === "true";
    }
  }

  return {
    repo,
    maxLatencyMs,
    requireHttpsHsts,
    services: services.length > 0 ? services : defaults.services,
  };
}

/**
 * Evaluate all enabled services against `config/bands.yaml`.
 * When `autoCreateIssues` is true and a service breaches a control band, automatically opens
 * a deduplicated remediation issue labeled `factory:queued` + `maintain:drift` to close the
 * Phase 6 -> Phase 1 SDLC loop.
 */
export function detectStalledPrs({
  items = [],
  activePipelineIssues = [],
  nowMs = Date.now(),
  stallThresholdMs = 30 * 60 * 1000,
} = {}) {
  const activeSet = new Set(activePipelineIssues);
  const stalled = [];
  for (const item of items || []) {
    if (!item || item.stage !== "pr_open" || !item.prNumber) continue;
    if (activeSet.has(item.issueNumber)) continue;
    const updatedMs = Date.parse(item.updatedAt || "");
    if (!Number.isFinite(updatedMs) || updatedMs <= 0) continue;
    const ageMs = nowMs - updatedMs;
    if (ageMs >= stallThresholdMs) {
      stalled.push({
        repo: item.repo || "",
        issueNumber: item.issueNumber,
        prNumber: item.prNumber,
        prUrl: item.prUrl || "",
        stalledMinutes: Math.round(ageMs / 60_000),
        shepherdRetries: item.shepherdRetries || 0,
        reason: item.reason || "",
      });
    }
  }
  return stalled;
}

/**
 * @param {{
 *   repoConfig: any, bands?: ReturnType<typeof loadControlBands>, autoCreateIssues?: boolean, state?: any,
 *   activePipelineIssues?: number[], logger?: any, validator?: (args: any) => Promise<any>
 * }} params
 */
export async function runMaintainCheck({
  repoConfig,
  bands = loadControlBands(),
  autoCreateIssues = false,
  state = null,
  activePipelineIssues = [],
  logger = null,
  validator = validateDeployedService,
}) {
  const checkedAt = new Date().toISOString();
  const reports = [];
  const breaches = [];

  // Probe every service at once: the check takes as long as the slowest probe, not the sum of all.
  const probed = await Promise.all(
    bands.services
      .filter((s) => s.enabled)
      .map(async (svc) => {
        const startedAt = Date.now();
        let report;
        try {
          report = await validator({ service: svc.name });
        } catch (err) {
          report = { service: svc.name, verdict: "FAIL", error: err instanceof Error ? err.message : String(err), probes: [] };
        }
        return { svc, report, startedAt, durationMs: Date.now() - startedAt };
      })
  );
  for (const { svc, report, startedAt, durationMs } of probed) {
    void startedAt;
    const reasons = [];

    if (report.verdict !== "PASS") {
      reasons.push(`service_probe_failed:${report.error || "verdict=FAIL"}`);
    }
    if (durationMs > bands.maxLatencyMs) {
      reasons.push(`latency_exceeded:${durationMs}ms>${bands.maxLatencyMs}ms`);
    }

    const entry = {
      service: svc.name,
      verdict: reasons.length === 0 ? "PASS" : "BREACH",
      durationMs,
      reasons,
      report,
    };
    reports.push(entry);
    if (reasons.length > 0) breaches.push(entry);
  }

  const createdIssues = [];
  // A service must breach several checks in a row before an issue is filed; a 404 on a health path is a
  // probe set-up problem (fix the probe in the factory's config), not product work.
  for (const r of reports) breachStreaks.set(r.service, r.verdict === "BREACH" ? (breachStreaks.get(r.service) || 0) + 1 : 0);
  const needed = Math.max(1, Number(process.env.FACTORY_MAINTAIN_BREACHES_BEFORE_ISSUE) || 3);
  const probeConfigProblems = breaches.filter(isProbeConfigProblem).map((b) => b.service);
  if (probeConfigProblems.length) logger?.warn("maintain_probe_config_problem", { services: probeConfigProblems });
  const fileable = breaches.filter((b) => !isProbeConfigProblem(b) && (breachStreaks.get(b.service) || 0) >= needed);
  if (autoCreateIssues && repoConfig) {
    let existing = null;
    try {
      existing = await fetchOpenIssuesByLabel(repoConfig.owner, repoConfig.name, "maintain:drift");
    } catch (err) {
      // Fail closed: without knowing what is open, file nothing (never a duplicate).
      logger?.warn("maintain_dedupe_lookup_failed", { error: err instanceof Error ? err.message : String(err) });
    }
    if (existing) {
      // Close duplicates left by earlier runs, keeping the oldest issue per service.
      const kept = new Map();
      for (const iss of [...existing].sort((a, b) => a.number - b.number)) {
        if (!kept.has(iss.title)) {
          kept.set(iss.title, iss);
          continue;
        }
        await closeIssue(repoConfig.owner, repoConfig.name, iss.number, `Duplicate of #${kept.get(iss.title).number}: an earlier factory bug filed a new issue on every check. Closing this copy.`).catch(() => {});
      }
      if (fileable.length > 0) await ensureFactoryLabels(repoConfig.owner, repoConfig.name).catch(() => {});
    }

    for (const b of existing ? fileable : []) {
      const title = `[Maintain] Production control-band breach on ${b.service}`;
      const alreadyOpen = existing.some((iss) => iss.title === title);
      if (alreadyOpen) continue;

      const body = [
        "## Intent (`intent.md` — Auto-Generated by Phase 6 Maintain Monitor)",
        `Live telemetry for **${b.service}** breached deterministic control bands (\`config/bands.yaml\`) at \`${checkedAt}\`.`,
        "",
        "## Breach Evidence",
        ...b.reasons.map((r) => `- \`${r}\``),
        ...(b.report?.probes || []).map((pr) => `- Probe \`${pr.url || pr.path || "?"}\`: ${pr.passed ? "PASS" : "FAIL"}${pr.detail ? ` — ${pr.detail}` : pr.status ? ` — HTTP ${pr.status}` : ""}`),
        ...(() => {
          const cf = b.report?.cloudflare || b.report?.cloudflareCheck;
          return cf && !cf.skipped ? [`- Cloudflare deployment check: ${cf.passed ? "PASS" : `FAIL — ${cf.error || cf.reason || cf.detail || "no detail"}`}`] : [];
        })(),
        `- Breached ${breachStreaks.get(b.service)} checks in a row`,
        `- Probe duration: \`${b.durationMs}ms\` (band max: \`${bands.maxLatencyMs}ms\`)`,
        "",
        "## Acceptance criteria",
        `- [ ] Identify and fix the root cause of the control-band breach on \`${b.service}\``,
        "- [ ] Add a regression test preventing recurrence",
        `- [ ] Post-deploy live probe on \`${b.service}\` returns \`PASS\` within \`${bands.maxLatencyMs}ms\``,
      ].join("\n");

      try {
        const issue = await createIssue(repoConfig.owner, repoConfig.name, {
          title,
          body,
          labels: ["bug", "priority:P1", "factory:queued", "maintain:drift"],
        });
        createdIssues.push(issue);
        await sendFactoryAlert({
          event: "maintain_drift",
          repo: `${repoConfig.owner}/${repoConfig.name}`,
          title,
          detail: `${b.reasons.join(", ")} (${b.durationMs}ms vs max ${bands.maxLatencyMs}ms)`,
          url: issue.url || "",
          severity: "error",
          logger,
        });
      } catch (err) {
        logger?.warn("maintain_issue_create_failed", {
          service: b.service,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const stalledPrs = state
    ? detectStalledPrs({
        items: typeof state.listItems === "function" ? state.listItems() : [],
        activePipelineIssues,
      })
    : [];

  if (stalledPrs.length > 0) {
    logger?.warn("maintain_stalled_prs_detected", {
      count: stalledPrs.length,
      prs: stalledPrs.map((p) => ({ pr: p.prNumber, issue: p.issueNumber, stalledMinutes: p.stalledMinutes })),
    });
    for (const sp of stalledPrs.slice(0, 3)) {
      await sendFactoryAlert({
        event: "pr_stalled",
        repo: sp.repo || (repoConfig ? `${repoConfig.owner}/${repoConfig.name}` : ""),
        title: `PR #${sp.prNumber} (Issue #${sp.issueNumber}) stalled for ${sp.stalledMinutes}m`,
        detail: sp.reason || `No active worker; retries=${sp.shepherdRetries}`,
        url: sp.prUrl || "",
        severity: "warn",
        logger,
      }).catch(() => {});
    }
  }

  logger?.info("maintain_check_complete", {
    checkedAt,
    servicesChecked: reports.length,
    breachCount: breaches.length,
    issuesCreated: createdIssues.length,
    stalledPrCount: stalledPrs.length,
  });

  return {
    checkedAt,
    ok: breaches.length === 0 && stalledPrs.length === 0,
    bands,
    reports,
    breaches,
    createdIssues,
    stalledPrs,
  };
}


const breachStreaks = new Map();

/** Every failing probe is a 404 on a health path and the Cloudflare check is fine: the probe is wrong. */
export function isProbeConfigProblem(b) {
  const failing = (b?.report?.probes || []).filter((p) => !p.passed);
  const cf = b?.report?.cloudflare || b?.report?.cloudflareCheck;
  return (
    failing.length > 0 &&
    failing.every((p) => /\b404\b/.test(String(p.detail || p.status || "")) && /health/i.test(String(p.path || p.url || ""))) &&
    (!cf || cf.skipped || cf.passed)
  );
}
