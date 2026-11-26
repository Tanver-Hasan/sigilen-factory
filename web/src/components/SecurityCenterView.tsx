import React, { useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  FileSearch,
  GitPullRequest,
  Layers,
  Lock,
  RefreshCw,
  ScanSearch,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

export interface SecurityAuditEvent {
  ts: string;
  event: string;
  repo?: string;
  issue?: number | null;
  pr?: number | null;
  driver?: string;
  model?: string;
  passed?: boolean;
  secretCount?: number;
  supplyChainCount?: number;
}

export interface SecurityAuditSummary {
  totalEvents?: number;
  secretBlocks?: number;
  supplyChainBlocks?: number;
  securityReviewsPassed?: number;
  securityReviewsFailed?: number;
  controls?: {
    containerHardening?: string;
    managedPolicy?: string;
    supplyChainGuard?: string;
    securitySkills?: string[];
  };
  recent?: SecurityAuditEvent[];
}

export interface ManualSecurityReviewResult {
  passed: boolean;
  verdict: string;
  driver?: string;
  model?: string;
  reviewers?: Array<{ driver: string; model: string; verdict: string; passed: boolean }>;
  target?: string;
  report?: string;
  diffScan?: {
    passed: boolean;
    secretFindings: Array<{ rule: string; file: string; detail: string }>;
    supplyChainFindings: Array<{ rule: string; file: string; detail: string }>;
  };
}

interface SecurityCenterViewProps {
  repo: string;
  securityAudit: SecurityAuditSummary | null | undefined;
  secPrInput: string;
  onSecPrInputChange: (v: string) => void;
  secScopeInput: string;
  onSecScopeInputChange: (v: string) => void;
  secSelectedDrivers: string[];
  onSecSelectedDriversChange: React.Dispatch<React.SetStateAction<string[]>>;
  secReviewBusy: boolean;
  secReviewResult: ManualSecurityReviewResult | null;
  onRunAudit: () => void | Promise<void>;
  onRefreshAudit: () => void | Promise<void>;
}

const DEFENSE_LAYERS = [
  {
    num: "01",
    title: "Container Sandbox",
    badge: "OS Isolation",
    summary: "--cap-drop=ALL · no-new-privileges · :ro verifiers",
    detail:
      "Ephemeral Docker workers with --cap-drop=ALL, no-new-privileges, pids-limit=256, non-root user, and read-only :ro mounts for all security verifiers.",
    icon: Lock,
    accent: "text-blue-300 border-blue-500/30 bg-blue-500/10",
  },
  {
    num: "02",
    title: "Managed Policy",
    badge: "Non-Overridable",
    summary: "/etc/claude-code/managed-settings.json (ro)",
    detail:
      "Root-owned managed-settings.json denies wrangler deploy, force-push, printenv, curl|bash, and credential file reads across every agent.",
    icon: Shield,
    accent: "text-indigo-300 border-indigo-500/30 bg-indigo-500/10",
  },
  {
    num: "03",
    title: "0-Token Diff Scan",
    badge: "Supply Chain",
    summary: "Secrets · postinstall · pnpm-workspace.yaml",
    detail:
      "Deterministic pre-LLM scan blocks leaked PATs/keys/PEMs, unauthorized npm lifecycle scripts, and edits to pnpm-workspace.yaml, .npmrc, .mcp.json, and CLAUDE.md.",
    icon: ScanSearch,
    accent: "text-amber-300 border-amber-500/30 bg-amber-500/10",
  },
  {
    num: "04",
    title: "Multi-LLM Gate B-Sec",
    badge: "CF + VerifyX Skills",
    summary: "Parallel fail-closed LLM ensemble",
    detail:
      "Runs multiple independent LLMs in parallel with cloudflare-security-review, security-audit, and threat-model-review skills; PASS requires unanimous approval.",
    icon: ShieldCheck,
    accent: "text-emerald-300 border-emerald-500/30 bg-emerald-500/10",
  },
  {
    num: "05",
    title: "Immutable Audit Log",
    badge: "/state/audit.jsonl",
    summary: "Append-only JSONL verdict trail",
    detail:
      "Append-only JSONL record of every 0-token block, supply-chain violation, Gate B-Sec ensemble verdict, and manual security audit.",
    icon: Layers,
    accent: "text-violet-300 border-violet-500/30 bg-violet-500/10",
  },
] as const;

const DRIVER_META: Record<string, { label: string; hint: string }> = {
  claude: { label: "Claude", hint: "Anthropic Opus" },
  antigravity: { label: "Antigravity", hint: "Gemini 4 Neon" },
  cursor: { label: "Cursor", hint: "Grok 4.7 High" },
  devin: { label: "Devin", hint: "Devin Reviewer" },
};

const QUICK_SCOPES = [
  "packages/server",
  "packages/management",
  "packages/agent-gateway",
  "packages/control-plane",
  "wrangler.toml & migrations/",
];

export function SecurityCenterView({
  repo,
  securityAudit,
  secPrInput,
  onSecPrInputChange,
  secScopeInput,
  onSecScopeInputChange,
  secSelectedDrivers,
  onSecSelectedDriversChange,
  secReviewBusy,
  secReviewResult,
  onRunAudit,
  onRefreshAudit,
}: SecurityCenterViewProps) {
  const [auditMode, setAuditMode] = useState<"pr" | "scope">(secPrInput.trim() ? "pr" : "scope");
  const [logFilter, setLogFilter] = useState<"all" | "pass" | "fail">("all");
  const [copiedReport, setCopiedReport] = useState(false);

  const passedCount = securityAudit?.securityReviewsPassed ?? 0;
  const failedCount = securityAudit?.securityReviewsFailed ?? 0;
  const zeroTokenBlocks = (securityAudit?.secretBlocks ?? 0) + (securityAudit?.supplyChainBlocks ?? 0);
  const totalReviews = passedCount + failedCount;
  const passRate = totalReviews > 0 ? Math.round((passedCount / totalReviews) * 100) : 100;

  const filteredEvents = useMemo(() => {
    const all = securityAudit?.recent ?? [];
    if (logFilter === "all") return all;
    if (logFilter === "pass") {
      return all.filter((e) => e.event !== "gate_a_sec_blocked" && e.passed !== false);
    }
    return all.filter((e) => e.event === "gate_a_sec_blocked" || e.passed === false);
  }, [securityAudit?.recent, logFilter]);

  const canRun =
    !secReviewBusy &&
    secSelectedDrivers.length > 0 &&
    (auditMode === "pr" ? Boolean(secPrInput.trim()) : Boolean(secScopeInput.trim()));

  return (
    <div className="flex flex-col gap-5">
      {/* 1. Security Posture Hero + KPI Telemetry Strip */}
      <section className="panel-surface squircle relative overflow-hidden rounded-2xl p-5">
        <div
          className="pointer-events-none absolute -top-20 -right-16 h-56 w-56 rounded-full bg-emerald-500/10 blur-3xl"
          aria-hidden="true"
        />
        <div className="relative flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-emerald-400/35 bg-gradient-to-br from-emerald-500/20 to-teal-500/15 text-emerald-300 shadow-lg">
              <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold tracking-tight text-white">
                  Security Operations &amp; Defense-in-Depth
                </h2>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                  5 Layers Enforced
                </span>
                <span className="rounded-full border border-violet-500/35 bg-violet-500/15 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
                  Fail-Closed Multi-LLM
                </span>
              </div>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-slate-400">
                Sandboxed workers, non-overridable managed policy, 0-token secret &amp; supply-chain scanning, and combined Cloudflare + VerifyX multi-LLM reviews on{" "}
                <span className="font-mono text-slate-200">{repo}</span>.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void onRefreshAudit()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#141c2e] px-3 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:border-white/25 hover:bg-[#1a243b]"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh Telemetry
          </button>
        </div>

        {/* 4 KPI Cards */}
        <div className="relative mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-300/80">
              Reviews Passed
            </div>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="font-mono text-2xl font-bold tabular-nums text-white">{passedCount}</span>
              <span className="font-mono text-[11px] font-semibold text-emerald-300">{passRate}% pass</span>
            </div>
          </div>

          <div className="rounded-xl border border-rose-500/25 bg-rose-500/[0.06] p-3.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-rose-300/80">
              Reviews Rejected
            </div>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="font-mono text-2xl font-bold tabular-nums text-white">{failedCount}</span>
              <span className="text-[11px] text-rose-300/90">auto-reworked</span>
            </div>
          </div>

          <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] p-3.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-amber-300/80">
              0-Token Blocks
            </div>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="font-mono text-2xl font-bold tabular-nums text-white">{zeroTokenBlocks}</span>
              <span className="text-[11px] text-amber-300/90">secrets / supply chain</span>
            </div>
          </div>

          <div className="rounded-xl border border-violet-500/25 bg-violet-500/[0.06] p-3.5">
            <div className="text-[10px] font-bold uppercase tracking-wider text-violet-300/80">
              Active Ensemble
            </div>
            <div className="mt-1 flex items-baseline justify-between">
              <span className="font-mono text-2xl font-bold tabular-nums text-white">
                {secSelectedDrivers.length} LLM{secSelectedDrivers.length === 1 ? "" : "s"}
              </span>
              <span className="truncate font-mono text-[10.5px] text-violet-200">
                {secSelectedDrivers.join(" + ")}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 2. On-Demand Multi-LLM Security Audit Workbench */}
      <section className="panel-surface squircle rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] pb-3.5">
          <div>
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-emerald-400" aria-hidden="true" />
              <h3 className="text-xs font-bold uppercase tracking-wider text-white">
                On-Demand Multi-LLM Security Audit (Read-Only)
              </h3>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              Combine multiple independent LLMs in parallel with Cloudflare &amp; VerifyX security skills. Verdict passes only on unanimous approval.
            </p>
          </div>

          {/* Segmented Mode Switch: Scope vs PR */}
          <div
            role="group"
            aria-label="Audit target mode"
            className="inline-flex rounded-xl border border-white/10 bg-[#0b101b] p-0.5"
          >
            <button
              type="button"
              onClick={() => {
                setAuditMode("scope");
                onSecPrInputChange("");
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold transition ${
                auditMode === "scope"
                  ? "bg-emerald-500/20 text-emerald-200 shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <FileSearch className="h-3.5 w-3.5" aria-hidden="true" />
              Repo Path
            </button>
            <button
              type="button"
              onClick={() => {
                setAuditMode("pr");
                onSecScopeInputChange("");
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11px] font-semibold transition ${
                auditMode === "pr"
                  ? "bg-emerald-500/20 text-emerald-200 shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" />
              Pull Request
            </button>
          </div>
        </div>

        {/* Target Input + Primary Action */}
        <div className="mt-4 flex flex-col gap-3 sm:flex-row">
          {auditMode === "pr" ? (
            <input
              type="text"
              value={secPrInput}
              onChange={(e) => onSecPrInputChange(e.target.value)}
              placeholder="Enter PR number (e.g. 1201)"
              aria-label="Pull Request number"
              className="control-input min-h-10 flex-1 rounded-xl px-3.5 py-2 font-mono text-xs placeholder:text-slate-500"
            />
          ) : (
            <input
              type="text"
              value={secScopeInput}
              onChange={(e) => onSecScopeInputChange(e.target.value)}
              placeholder="Target path or area on main (e.g. packages/server, packages/agent-gateway)"
              aria-label="Repository scope path"
              className="control-input min-h-10 flex-1 rounded-xl px-3.5 py-2 text-xs placeholder:text-slate-500"
            />
          )}

          <button
            type="button"
            disabled={!canRun}
            onClick={() => void onRunAudit()}
            className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 px-5 py-2 text-xs font-semibold text-white shadow-[0_4px_18px_rgba(16,185,129,0.28)] ring-1 ring-white/15 transition hover:from-emerald-500 hover:to-teal-500 disabled:opacity-45"
          >
            <ShieldAlert className="h-4 w-4" aria-hidden="true" />
            {secReviewBusy
              ? `Auditing with ${secSelectedDrivers.length} LLM${secSelectedDrivers.length > 1 ? "s" : ""}…`
              : `Run Audit (${secSelectedDrivers.join(" + ")})`}
          </button>
        </div>

        {/* Quick Scope Chips (in Scope mode) */}
        {auditMode === "scope" && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-slate-500">Quick scopes:</span>
            {QUICK_SCOPES.map((chip) => {
              const selected = secScopeInput === chip;
              return (
                <button
                  key={chip}
                  type="button"
                  onClick={() => {
                    onSecPrInputChange("");
                    onSecScopeInputChange(chip);
                  }}
                  className={`rounded-lg border px-2.5 py-1 font-mono text-[10.5px] transition ${
                    selected
                      ? "border-emerald-400/50 bg-emerald-500/15 text-emerald-200"
                      : "border-white/10 bg-white/[0.03] text-slate-300 hover:border-emerald-500/35 hover:bg-emerald-500/10 hover:text-emerald-200"
                  }`}
                >
                  {chip}
                </button>
              );
            })}
          </div>
        )}

        {/* Multi-LLM Ensemble Selector Grid */}
        <div className="mt-4 rounded-xl border border-white/[0.07] bg-[#0a101d]/80 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-300">
              Combined LLM Reviewers
            </span>
            <span className="text-[10.5px] text-slate-400">
              Select 2+ independent models for Cloudflare &amp; auth boundary reviews
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {(["claude", "antigravity", "cursor", "devin"] as const).map((drv) => {
              const active = secSelectedDrivers.includes(drv);
              const meta = DRIVER_META[drv];
              return (
                <button
                  key={drv}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onSecSelectedDriversChange((prev) =>
                      prev.includes(drv)
                        ? prev.length > 1
                          ? prev.filter((d) => d !== drv)
                          : prev
                        : [...prev, drv]
                    )
                  }
                  className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left transition ${
                    active
                      ? "border-violet-400/50 bg-violet-500/15 text-white shadow-sm"
                      : "border-white/[0.08] bg-white/[0.02] text-slate-400 hover:border-white/20 hover:text-slate-200"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold">{meta.label}</div>
                    <div className="truncate font-mono text-[10px] text-slate-400">{meta.hint}</div>
                  </div>
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md border ${
                      active
                        ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-300"
                        : "border-white/15 bg-white/[0.03] text-transparent"
                    }`}
                    aria-hidden="true"
                  >
                    <Check className="h-3 w-3" />
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Security Audit Result Card */}
        {secReviewResult && (
          <div
            className={`mt-4 overflow-hidden rounded-xl border ${
              secReviewResult.passed
                ? "border-emerald-500/35 bg-[#09121a]"
                : "border-rose-500/35 bg-[#140b12]"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-white/[0.02] px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-bold ${
                    secReviewResult.passed
                      ? "border-emerald-500/45 bg-emerald-500/20 text-emerald-200"
                      : "border-rose-500/45 bg-rose-500/20 text-rose-200"
                  }`}
                >
                  <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                  {secReviewResult.verdict}
                </span>
                <span className="text-xs font-semibold text-white">{secReviewResult.target}</span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {secReviewResult.reviewers && secReviewResult.reviewers.length > 0 ? (
                  secReviewResult.reviewers.map((r) => (
                    <span
                      key={`${r.driver}-${r.model}`}
                      className={`rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                        r.passed
                          ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-200"
                          : "border-rose-500/35 bg-rose-500/12 text-rose-200"
                      }`}
                    >
                      {r.driver}/{r.model}: {r.verdict}
                    </span>
                  ))
                ) : (
                  <span className="font-mono text-[11px] text-violet-300">
                    {secReviewResult.driver}/{secReviewResult.model || "default"}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(secReviewResult.report || "");
                    setCopiedReport(true);
                    window.setTimeout(() => setCopiedReport(false), 1600);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[10.5px] font-medium text-slate-300 transition hover:bg-white/[0.1] hover:text-white"
                >
                  {copiedReport ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  {copiedReport ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
            <div className="factory-scroll max-h-[420px] overflow-y-auto whitespace-pre-wrap p-4 font-sans text-xs leading-relaxed text-slate-200">
              {secReviewResult.report}
            </div>
          </div>
        )}
      </section>

      {/* 3. 5-Layer Defense-in-Depth Architecture (Compact Visual Stepper + Expandable Details) */}
      <details className="factory-accordion panel-surface squircle rounded-2xl p-5" open>
        <summary className="factory-accordion-summary text-xs font-bold uppercase tracking-wider text-slate-200">
          <span className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <span>5-Layer Defense-in-Depth Pipeline</span>
            <span className="font-mono text-[10.5px] font-normal normal-case text-slate-400">
              OS Sandbox → Managed Policy → 0-Token Scan → Multi-LLM Gate B-Sec → Audit Trail
            </span>
          </span>
        </summary>

        <ol className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-5">
          {DEFENSE_LAYERS.map((layer) => {
            const Icon = layer.icon;
            return (
              <li
                key={layer.num}
                className="group flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#0d1424]/90 p-3.5 transition hover:border-white/20"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex h-7 w-7 items-center justify-center rounded-lg border ${layer.accent}`}
                    >
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="rounded-md bg-white/[0.05] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-slate-300">
                      L{layer.num} · {layer.badge}
                    </span>
                  </div>
                  <div className="mt-2.5 text-xs font-bold text-white">{layer.title}</div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-400">{layer.detail}</p>
                </div>
                <div className="mt-2.5 truncate border-t border-white/[0.06] pt-2 font-mono text-[10px] text-slate-300">
                  {layer.summary}
                </div>
              </li>
            );
          })}
        </ol>
      </details>

      {/* 4. Responsive Semantic Security Audit Trail Table */}
      <section className="panel-surface squircle rounded-2xl p-5">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 id="sec-audit-caption" className="text-xs font-bold uppercase tracking-wider text-slate-100">
              Security Audit Trail (<code className="text-emerald-300">/state/audit.jsonl</code>)
            </h3>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Append-only record of 0-token secret/supply-chain blocks and multi-LLM security verdicts.
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            {(
              [
                { id: "all", label: `All (${securityAudit?.recent?.length ?? 0})` },
                { id: "pass", label: "Passed" },
                { id: "fail", label: "Failed / Blocked" },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setLogFilter(f.id)}
                className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                  logFilter === f.id
                    ? "border-emerald-500/45 bg-emerald-500/15 text-emerald-200"
                    : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {filteredEvents.length === 0 ? (
          <div className="rounded-xl border border-dashed border-white/10 bg-white/[0.015] p-6 text-center text-xs text-slate-400">
            No matching security audit events logged yet.
          </div>
        ) : (
          <div
            tabIndex={0}
            role="region"
            aria-labelledby="sec-audit-caption"
            className="sec-table-wrapper factory-scroll rounded-xl border border-white/[0.08]"
          >
            <table className="sec-audit-table text-xs">
              <caption className="sr-only">Security audit trail events</caption>
              <thead>
                <tr className="border-b border-white/[0.08] text-left text-[10px] font-bold uppercase tracking-wider text-slate-400">
                  <th scope="col" className="px-3.5 py-2.5">Timestamp</th>
                  <th scope="col" className="px-3.5 py-2.5">Target</th>
                  <th scope="col" className="px-3.5 py-2.5">Event</th>
                  <th scope="col" className="px-3.5 py-2.5">Reviewer</th>
                  <th scope="col" className="px-3.5 py-2.5 text-right">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06]">
                {filteredEvents.map((ev, idx) => {
                  const isBlocked = ev.event === "gate_a_sec_blocked";
                  const isFailed = isBlocked || ev.passed === false;
                  return (
                    <tr key={`${ev.ts}-${idx}`} className="transition-colors hover:bg-white/[0.025]">
                      <th scope="row" className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] text-slate-400">
                        {ev.ts.slice(0, 19).replace("T", " ")}
                      </th>
                      <td className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px]">
                        {ev.pr ? (
                          <span className="font-semibold text-violet-300">PR #{ev.pr}</span>
                        ) : ev.issue ? (
                          <span className="font-semibold text-blue-300">Issue #{ev.issue}</span>
                        ) : (
                          <span className="text-slate-400">{ev.repo || repo}</span>
                        )}
                      </td>
                      <td className="px-3.5 py-2.5 font-mono text-[11px] text-slate-200">{ev.event}</td>
                      <td className="px-3.5 py-2.5 font-mono text-[11px] text-slate-300">
                        {ev.driver ? `${ev.driver}${ev.model ? `/${ev.model}` : ""}` : "deterministic"}
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        <span
                          className={`inline-flex rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold ${
                            isFailed
                              ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                              : "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                          }`}
                        >
                          {isBlocked ? "BLOCKED" : ev.passed ? "PASS" : "FAIL"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

