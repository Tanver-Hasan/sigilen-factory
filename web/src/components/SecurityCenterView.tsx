import { useAutoAnimate } from "@formkit/auto-animate/react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  GitPullRequest,
  Hash,
  Layers,
  Lock,
  RefreshCw,
  ScanSearch,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { MarkdownView } from "./MarkdownView";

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
  reviewers?: Array<{ driver: string; model: string; verdict: string; passed: boolean; role?: string }>;
  target?: string;
  report?: string;
  diffScan?: {
    passed: boolean;
    secretFindings: Array<{ rule: string; file: string; detail: string }>;
    supplyChainFindings: Array<{ rule: string; file: string; detail: string }>;
  };
}

interface SecurityReviewRun {
  id: string;
  ts: string;
  repo: string;
  prNumber: number | null;
  scope: string;
  customInstructions: string;
  methodology: string;
  drivers: string[];
  status: "running" | "completed" | "failed";
  phase: "recon" | "hunting" | "validating" | "reporting" | "done" | "error";
  step: string;
  result: ManualSecurityReviewResult | null;
  error: string | null;
}

/** HH:MM:SS in the viewer's local time (the ISO strings are UTC). */
function localTime(ts: string) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) : "";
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

const AUDIT_PHASES = [
  { id: "recon", label: "1. Recon & Ledger" },
  { id: "hunting", label: "2. Coverage Hunt" },
  { id: "validating", label: "3. Independent Falsifier" },
  { id: "reporting", label: "4. Verified Report" },
] as const;

const STARTER_AUDITS = [
  {
    title: "Cloudflare Workers & Isolate Tenancy",
    scope: "packages/management, packages/server",
    prompt: "Run Cloudflare 6-phase audit on packages/management and packages/server for tenant isolation, D1 scoping, and shared mutable isolate state.",
  },
  {
    title: "OAuth 2.0 / OIDC & Agent Delegation",
    scope: "packages/control-plane, packages/signer",
    prompt: "Audit OAuth/OIDC token verification, aud/iss/exp checks, and act/OBO agent delegation boundaries in packages/control-plane and packages/signer.",
  },
  {
    title: "SSRF, Egress & Webhook Signing",
    scope: "packages/server, packages/agent-gateway",
    prompt: "Audit outbound fetch calls, webhook HMAC timing-safe checks, and SSRF / private CIDR blocking across packages/server and packages/agent-gateway.",
  },
  {
    title: "Supply Chain & Wrangler Config",
    scope: "wrangler.toml, pnpm-workspace.yaml, migrations/",
    prompt: "Audit wrangler bindings, exposed routes, D1 migrations, and pnpm supply-chain settings for least privilege.",
  },
];

const DEFENSE_LAYERS = [
  { num: "01", title: "Container Sandbox", summary: "--cap-drop=ALL · no-new-privileges · :ro", icon: Lock },
  { num: "02", title: "Managed Policy", summary: "/etc/claude-code/managed-settings.json", icon: Shield },
  { num: "03", title: "0-Token Diff Scan", summary: "Secrets · postinstall · pnpm-workspace.yaml", icon: ScanSearch },
  { num: "04", title: "Cloudflare 6-Phase", summary: "Hunter → Independent Falsifier (fail-closed)", icon: ShieldCheck },
  { num: "05", title: "Immutable Audit Log", summary: "/state/audit.jsonl append-only trail", icon: Layers },
] as const;

const DRIVER_LABELS: Record<string, string> = {
  claude: "Claude",
  antigravity: "Gemini",
  cursor: "Cursor",
  devin: "Devin",
};

function phaseIndex(phase: string): number {
  if (phase === "recon") return 0;
  if (phase === "hunting") return 1;
  if (phase === "validating") return 2;
  if (phase === "reporting") return 3;
  if (phase === "done") return 4;
  return 0;
}

export function SecurityCenterView({
  repo,
  securityAudit,
  secPrInput,
  onSecPrInputChange,
  secScopeInput,
  onSecScopeInputChange,
  secSelectedDrivers,
  onSecSelectedDriversChange,
  onRefreshAudit,
}: SecurityCenterViewProps) {
  const [runs, setRuns] = useState<SecurityReviewRun[]>([]);
  const [composerText, setComposerText] = useState("");
  const [methodology, setMethodology] = useState<"hunter-verifier" | "cloudflare-6-phase">("hunter-verifier");
  const [drawer, setDrawer] = useState<"none" | "layers" | "audit">("none");
  const [sending, setSending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Runs seen so far; null until the first load, so opening the view never scrolls the page.
  const seenRunsRef = useRef<number | null>(null);
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const [feedRef] = useAutoAnimate<HTMLDivElement>();

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch("/api/security/reviews");
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (Array.isArray(data.runs)) {
          if (seenRunsRef.current === null) seenRunsRef.current = data.runs.length;
          setRuns(data.runs);
        }
      }
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  const hasRunning = runs.some((r) => r.status === "running");

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    if (!hasRunning) return;
    const t = window.setInterval(() => {
      void loadRuns();
      void onRefreshAudit();
    }, 1800);
    return () => window.clearInterval(t);
  }, [hasRunning, loadRuns, onRefreshAudit]);

  useEffect(() => {
    if (seenRunsRef.current === null) return;
    if (runs.length > seenRunsRef.current) feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    seenRunsRef.current = runs.length;
  }, [runs.length]);

  const launchCustomAudit = async (opts?: { prompt?: string; scope?: string; pr?: string }) => {
    const rawPrompt = (opts?.prompt ?? composerText).trim();
    const prMatch = rawPrompt.match(/\bPR\s*#?(\d+)\b/i);
    const prNumber = (opts?.pr ?? secPrInput).trim() || (prMatch ? prMatch[1] : "");
    // Scope is only the paths named in the request (e.g. packages/server), never the whole sentence.
    const scope =
      (opts?.scope ?? "").trim() ||
      (rawPrompt.match(/\b(?:packages|apps|src|services|workers|lib)\/[A-Za-z0-9/_.-]+/g) || []).join(", ");
    if (!rawPrompt && !prNumber && !scope) return;

    setSending(true);
    setError(null);
    if (!opts?.prompt) setComposerText("");
    try {
      const res = await fetch("/api/security/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo,
          prNumber: prNumber || null,
          scope,
          customInstructions: rawPrompt,
          methodology,
          drivers: secSelectedDrivers.length > 0 ? secSelectedDrivers : ["antigravity", "cursor"],
          async: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data.runs)) setRuns(data.runs);
      if (!res.ok) {
        setError(data.error || `Could not start the review (HTTP ${res.status}).`);
        if (!opts?.prompt) setComposerText(rawPrompt);
      }
      void onRefreshAudit();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error: the review was not started.");
      if (!opts?.prompt) setComposerText(rawPrompt);
    } finally {
      setSending(false);
    }
  };

  const passedCount = securityAudit?.securityReviewsPassed ?? 0;
  const failedCount = securityAudit?.securityReviewsFailed ?? 0;
  const zeroTokenBlocks = (securityAudit?.secretBlocks ?? 0) + (securityAudit?.supplyChainBlocks ?? 0);
  const recentEvents = useMemo(() => securityAudit?.recent ?? [], [securityAudit?.recent]);

  return (
    <div className="flex flex-col gap-3">
      {/* Main Slack-Style Security Channel Workspace */}
      <section className="panel-surface squircle flex min-h-[70vh] flex-col overflow-hidden rounded-2xl lg:h-[calc(100vh-148px)] lg:min-h-[620px]">
        {/* Channel Top Header (Slack-style) */}
        <header className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/[0.08] bg-surface-1/90 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-emerald-500/35 bg-emerald-500/15 text-emerald-300">
              <Hash className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold tracking-tight text-white">security-audit</h2>
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                  cloudflare/security-audit-skill
                </span>
                <span className="hidden font-mono text-[11px] text-slate-400 sm:inline">
                  {repo} · read-only
                </span>
              </div>
              <p className="truncate text-[11px] text-slate-400">
                Ask for a security review of a PR or part of the repo; findings are double-checked by a second model
              </p>
            </div>
          </div>

          {/* Compact Telemetry Pills + Subtle Drawer Toggles */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
              {passedCount} passed
            </span>
            <span className="rounded-full border border-rose-500/25 bg-rose-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-rose-300">
              {failedCount} failed
            </span>
            <span className="rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-300">
              {zeroTokenBlocks} secret / dependency blocks
            </span>
            <button
              type="button"
              aria-pressed={drawer === "layers"}
              onClick={() => setDrawer((d) => (d === "layers" ? "none" : "layers"))}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                drawer === "layers"
                  ? "border-blue-400/50 bg-blue-500/20 text-blue-200"
                  : "border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.08]"
              }`}
            >
              Defense layers
            </button>
            <button
              type="button"
              aria-pressed={drawer === "audit"}
              onClick={() => setDrawer((d) => (d === "audit" ? "none" : "audit"))}
              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${
                drawer === "audit"
                  ? "border-violet-400/50 bg-violet-500/20 text-violet-200"
                  : "border-white/10 bg-white/[0.03] text-slate-300 hover:bg-white/[0.08]"
              }`}
            >
              Audit log ({securityAudit?.totalEvents ?? recentEvents.length})
            </button>
            <button
              type="button"
              onClick={() => {
                void loadRuns();
                void onRefreshAudit();
              }}
              aria-label="Refresh security channel"
              className="rounded-lg border border-white/10 bg-white/[0.03] p-1.5 text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${hasRunning ? "animate-spin text-emerald-300" : ""}`} />
            </button>
          </div>
        </header>

        {/* Optional Collapsible Drawer (5 Layers OR Audit Log) */}
        {drawer === "layers" && (
          <div className="border-b border-white/[0.08] bg-[#0a0f1a] px-4 py-3">
            <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-5">
              {DEFENSE_LAYERS.map((l) => {
                const Icon = l.icon;
                return (
                  <li key={l.num} className="rounded-xl border border-white/[0.07] bg-surface-2/80 p-2.5">
                    <div className="flex items-center gap-1.5 text-[11px] font-bold text-white">
                      <Icon className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                      <span>L{l.num} · {l.title}</span>
                    </div>
                    <div className="mt-1 truncate font-mono text-[11px] text-slate-400">{l.summary}</div>
                  </li>
                );
              })}
            </ol>
          </div>
        )}

        {drawer === "audit" && (
          <div className="factory-scroll max-h-52 overflow-y-auto border-b border-white/[0.08] bg-[#0a0f1a] px-4 py-3">
            {recentEvents.length === 0 ? (
              <p className="text-center text-xs text-slate-500">No audit events recorded yet.</p>
            ) : (
              <div className="space-y-1">
                {recentEvents.slice(0, 15).map((ev, idx) => {
                  const isFailed = ev.event === "gate_a_sec_blocked" || ev.passed === false;
                  return (
                    <div
                      key={`${ev.ts}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-surface-2/70 px-3 py-1.5 font-mono text-[11px]"
                    >
                      <div className="flex items-center gap-2 text-slate-300">
                        <span className="text-slate-500">{localTime(ev.ts)}</span>
                        <span className="text-slate-100">{ev.event}</span>
                        {ev.pr && <span className="text-violet-300">PR #{ev.pr}</span>}
                        {ev.issue && <span className="text-blue-300">#{ev.issue}</span>}
                        {ev.driver && <span className="text-slate-400">{ev.driver}</span>}
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                          isFailed ? "bg-rose-500/20 text-rose-200" : "bg-emerald-500/20 text-emerald-300"
                        }`}
                      >
                        {ev.event === "gate_a_sec_blocked" ? "BLOCKED" : ev.passed ? "PASS" : "FAIL"}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Scrollable Slack-Style Message Feed */}
        <div ref={feedRef} className="factory-scroll flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          {runs.length === 0 ? (
            <div className="mx-auto flex max-w-2xl flex-col items-center justify-center py-8 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-emerald-500/30 bg-emerald-500/12 text-emerald-300">
                <ShieldCheck className="h-6 w-6" aria-hidden="true" />
              </div>
              <h3 className="mt-3 text-sm font-bold text-white">
                Welcome to #security-audit
              </h3>
              <p className="mt-1 max-w-lg text-xs leading-relaxed text-slate-400">
                Launch a custom read-only security audit using the{" "}
                <strong className="text-slate-200">Cloudflare 6-phase security-audit-skill</strong>. Pick a starter below or type any package, PR, or threat surface in the composer.
              </p>
              <div className="mt-5 grid w-full grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
                {STARTER_AUDITS.map((s) => (
                  <button
                    key={s.title}
                    type="button"
                    disabled={sending || hasRunning}
                    onClick={() => void launchCustomAudit({ prompt: s.prompt, scope: s.scope })}
                    className="group rounded-xl border border-white/[0.08] bg-surface-2/75 p-3.5 transition hover:border-emerald-500/40 hover:bg-emerald-500/[0.07]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white group-hover:text-emerald-200">
                        {s.title}
                      </span>
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-emerald-400 opacity-70 group-hover:opacity-100" />
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-slate-400">{s.scope}</div>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            runs.map((run) => {
              const pIdx = phaseIndex(run.phase);
              return (
                <div key={run.id} className="space-y-2.5">
                  {/* Owner Request Message */}
                  <div className="flex items-start gap-3">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-600/25 text-xs font-bold text-blue-200 ring-1 ring-blue-500/35">
                      TH
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <span className="text-xs font-bold text-white">You</span>
                        <span className="font-mono text-[11px] text-slate-500">{localTime(run.ts)}</span>
                        <span className="rounded bg-white/[0.06] px-1.5 py-0.5 font-mono text-[11px] text-slate-300">
                          {run.methodology === "hunter-verifier" ? "Hunter → Falsifier" : "Parallel 6-Phase"}
                        </span>
                        <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[11px] text-violet-200">
                          {run.drivers.join(" → ")}
                        </span>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-slate-200">
                        {run.customInstructions || (run.prNumber ? `Audit PR #${run.prNumber}` : `Audit ${run.scope}`)}
                      </p>
                    </div>
                  </div>

                  {/* Security Auditor Agent Reply */}
                  <div className="flex items-start gap-3">
                    <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-500/35">
                      <ShieldAlert className="h-4 w-4" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1 overflow-hidden rounded-xl border border-white/[0.08] bg-[#0e1525]/95">
                      {/* Card Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-white">Cloudflare Security Auditor</span>
                          {run.status === "running" ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full border border-blue-500/35 bg-blue-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-200">
                              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-400" />
                              running
                            </span>
                          ) : run.status === "failed" ? (
                            <span className="rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] font-bold text-rose-200">
                              ERROR
                            </span>
                          ) : (
                            <span
                              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[11px] font-bold ${
                                run.result?.passed
                                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                                  : "border-rose-500/40 bg-rose-500/15 text-rose-200"
                              }`}
                            >
                              <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                              {run.result?.verdict || "DONE"}
                            </span>
                          )}
                        </div>

                        {run.result?.report && (
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(run.result?.report || "");
                              setCopiedId(run.id);
                              window.setTimeout(() => setCopiedId((cur) => (cur === run.id ? null : cur)), 1600);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-slate-300 hover:bg-white/[0.1] hover:text-white"
                          >
                            {copiedId === run.id ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                            {copiedId === run.id ? "Copied" : "Copy"}
                          </button>
                        )}
                      </div>

                      {/* Live 4-Stage Cloudflare Skill Stepper */}
                      {run.status === "running" && (
                        <div className="space-y-2.5 p-3.5">
                          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                            {AUDIT_PHASES.map((ph, idx) => {
                              const done = idx < pIdx;
                              const active = idx === pIdx;
                              return (
                                <div
                                  key={ph.id}
                                  className={`rounded-lg border px-2.5 py-1.5 font-mono text-[11px] transition ${
                                    done
                                      ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-200"
                                      : active
                                        ? "border-blue-400/50 bg-blue-500/15 text-blue-100"
                                        : "border-white/[0.06] bg-white/[0.02] text-slate-500"
                                  }`}
                                >
                                  {ph.label}
                                </div>
                              );
                            })}
                          </div>
                          <div className="font-mono text-[11px] text-slate-300">{run.step}</div>
                        </div>
                      )}

                      {/* Error */}
                      {run.status === "failed" && (
                        <div className="p-3.5 text-xs text-rose-200">{run.error || "Security audit failed."}</div>
                      )}

                      {/* Completed Verified Markdown Report */}
                      {run.status === "completed" && run.result && (
                        <div className="space-y-2.5 p-3.5">
                          {(run.result.reviewers?.length ?? 0) > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {run.result.reviewers!.map((rev, i) => (
                                <span
                                  key={`${rev.driver}-${i}`}
                                  className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
                                    rev.passed
                                      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-200"
                                      : "border-rose-500/30 bg-rose-500/12 text-rose-200"
                                  }`}
                                >
                                  {rev.role ? `${rev.role}: ` : ""}
                                  {rev.driver}/{rev.model} · {rev.verdict}
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="factory-scroll max-h-[420px] overflow-y-auto pr-1">
                            <MarkdownView text={run.result.report || ""} />
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
          <div ref={feedEndRef} />
        </div>

        {/* Sticky Bottom Slack-Style Composer */}
        <div className="border-t border-white/[0.08] bg-[#0a0f1a]/95 p-3">
          {/* Compact Inline Toolbar: Methodology + LLM Pills + Optional PR # */}
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  setMethodology((m) => (m === "hunter-verifier" ? "cloudflare-6-phase" : "hunter-verifier"))
                }
                className="rounded-md border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/20"
                title="Toggle between 2-stage Hunter -> Independent Falsifier and parallel 6-phase audit"
              >
                {methodology === "hunter-verifier" ? "Mode: Hunter → Falsifier" : "Mode: Parallel 6-Phase"}
              </button>

              {(["antigravity", "cursor", "claude", "devin"] as const).map((drv) => {
                const active = secSelectedDrivers.includes(drv);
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
                    className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold transition ${
                      active
                        ? "border-violet-400/50 bg-violet-500/20 text-violet-100"
                        : "border-white/10 bg-white/[0.02] text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {DRIVER_LABELS[drv]}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1.5">
              <GitPullRequest className="h-3.5 w-3.5 text-slate-400" aria-hidden="true" />
              <input
                type="text"
                value={secPrInput}
                onChange={(e) => onSecPrInputChange(e.target.value)}
                placeholder="PR # (optional)"
                aria-label="Optional Pull Request number"
                className="w-28 rounded-md border border-white/10 bg-surface-2 px-2 py-0.5 font-mono text-[11px] text-slate-200 placeholder:text-slate-500"
              />
            </div>
          </div>

          {error && (
            <div role="alert" className="mb-2 flex items-start justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
              <span>{error}</span>
              <button type="button" className="shrink-0 text-rose-300 hover:text-white" onClick={() => setError(null)} aria-label="Dismiss error">
                ✕
              </button>
            </div>
          )}
          {hasRunning && (
            <div className="mb-2 text-[11px] text-sky-300">A review is running; you can start another when it finishes.</div>
          )}
          {/* Smooth Slack Input Row */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void launchCustomAudit();
            }}
            className="flex items-end gap-2 rounded-xl border border-white/12 bg-surface-2 px-3 py-2 focus-within:border-emerald-500/50"
          >
            <textarea
              rows={1}
              value={composerText}
              onChange={(e) => {
                setComposerText(e.target.value);
                e.currentTarget.style.height = "auto";
                e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, 112)}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void launchCustomAudit();
                }
              }}
              placeholder="Message #security-audit — e.g. 'Audit packages/management for tenant isolation & Worker isolate leaks' or 'PR #1213'"
              className="max-h-28 flex-1 resize-none bg-transparent text-xs leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending || hasRunning || (!composerText.trim() && !secPrInput.trim())}
              title={hasRunning ? "A review is already running" : undefined}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-40"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              Audit
            </button>
          </form>
        </div>
      </section>
    </div>
  );
}
