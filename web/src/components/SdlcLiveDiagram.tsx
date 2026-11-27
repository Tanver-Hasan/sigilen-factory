import React, { useState } from "react";

export interface SdlcDiagramStageMetrics {
  planMessages: number;
  planBusy: boolean;
  draftSubtasks: number;
  queuedCount: number;
  implementingIssues: number[];
  gateAIssues: number[];
  bugbotIssues?: number[];
  gateBIssues: number[];
  /** Issues whose fixer is running in the build loop (Gate A fix retries or Gate B rework). */
  buildFixingIssues?: number[];
  securityElevatedCount: number;
  secBlocks: number;
  secPassed: number;
  openPrIssues: number[];
  creatingPrCount?: number;
  prReviewCount?: number;
  prGateBCount?: number;
  /** PRs where PR Pilot is fixing review comments / CI / conflicts, or re-verifying its fix. */
  prFixingCount?: number;
  deployingCount: number;
  monitoringCount?: number;
  deployedCount: number;
  evalRuns: number;
  firstPassPct: number;
  lessonsCount: number;
  maintainDrift: boolean;
}

export interface SdlcRulesSummary {
  projectRules: number;
  semgrepRules: number;
  pending: number;
  approved: number;
}

interface SdlcLiveDiagramProps {
  metrics: SdlcDiagramStageMetrics;
  onOpenWorkspace: (step: number) => void;
  rules?: SdlcRulesSummary | null;
  onOpenRules?: () => void;
}

interface StageNode {
  step: number;
  title: string;
  subtitle: string;
  artifact: string;
  summary: string;
  whatHappens: string[];
  toolsAndModels: string[];
  guardrails: string[];
  storedAt: string;
  workspaceLabel: string;
  x: number;
  y: number;
  w: number;
  accent: string;
  accentBg: string;
  live: boolean;
  badge: string;
  liveIssues?: number[];
  subSteps?: Array<{ label: string; active: boolean; count: number; color: string }>;
}

export function SdlcLiveDiagram({ metrics, onOpenWorkspace, rules = null, onOpenRules }: SdlcLiveDiagramProps) {
  const [selectedStep, setSelectedStep] = useState<number>(3);
  const [hoveredStep, setHoveredStep] = useState<number | null>(null);

  const defaultW = 136;
  const wideW = 188;
  const nodeH = 96;
  const nodeY = 82;
  const gap = 18;
  const startX = 16;
  const widths = [defaultW, defaultW, wideW, defaultW, wideW, wideW, defaultW];
  const posX = (idx: number) =>
    startX + widths.slice(0, idx).reduce((sum, w) => sum + w + gap, 0);

  const buildLiveIssues = Array.from(
    new Set([...metrics.implementingIssues, ...metrics.gateAIssues, ...(metrics.bugbotIssues ?? []), ...(metrics.buildFixingIssues ?? []), ...metrics.gateBIssues])
  );

  const stages: StageNode[] = [
    {
      step: 1,
      title: "1. Plan",
      subtitle: "Frontier Research",
      artifact: "intent.md · Fable 5.2",
      summary: "Interactive multi-turn read-only codebase research before any code is written.",
      whatHappens: [
        "Mounts the full repository read-only (:ro) and inspects root AGENTS.md, CLAUDE.md, packages/*/AGENTS.md, architecture/threat-model, and migrations/.",
        "Compares 2–3 architectural approaches with concrete file paths, pros/cons, and risks in interactive chat.",
        "Also runs automatically (Auto-Clarify) whenever a backlog GitHub issue fails the Issue Readiness pre-check — posting resolved specs as a GitHub comment before coding starts.",
      ],
      toolsAndModels: ["Claude Fable 5.2 (claude-fable-5-2)", "Read-only Glob/Grep/Read tools", "Interactive Research Chat"],
      guardrails: ["Strictly read-only checkout (cannot modify code or push)", "Zero GitHub issues created until explicit owner approval"],
      storedAt: "In-session draft → GitHub Epic body (## Intent) upon approval",
      workspaceLabel: "Open Research Chat",
      x: posX(0),
      y: nodeY,
      w: widths[0],
      accent: "#a78bfa",
      accentBg: "rgba(139, 92, 246, 0.16)",
      live: metrics.planBusy || metrics.planMessages > 0,
      badge: metrics.planBusy ? "Researching" : `${metrics.planMessages} msgs`,
    },
    {
      step: 2,
      title: "2. Design",
      subtitle: "Owner Approval",
      artifact: "spec.md · GitHub Epic",
      summary: "Human-in-the-loop approval gate converting research into atomic, parallel-safe GitHub Sub-Issues.",
      whatHappens: [
        "Synthesizes intent.md, technical spec.md, Epic description, and atomic Subtasks with exact files, migration numbers, and testable acceptance criteria.",
        "Displays every subtask, dependency link, intent.md, and spec.md in the Draft Plan & Owner Approval tab for your review.",
        "Only when you click Approve & Publish to GitHub does the factory create the Epic and dependency-linked Sub-Issues.",
      ],
      toolsAndModels: ["Draft Plan & Approval Studio", "GitHub GraphQL Sub-Issues API", "Deterministic Issue Readiness Gate"],
      guardrails: ["Explicit owner approval required before publishing", "Checks for missing acceptance criteria or unresolved TBD questions"],
      storedAt: "GitHub Epic (intent.md + spec.md) & linked GitHub Sub-Issues",
      workspaceLabel: "Open Draft Plan & Approval",
      x: posX(1),
      y: nodeY,
      w: widths[1],
      accent: "#818cf8",
      accentBg: "rgba(99, 102, 241, 0.16)",
      live: metrics.draftSubtasks > 0 || metrics.queuedCount > 0,
      badge: metrics.draftSubtasks > 0 ? `${metrics.draftSubtasks} draft` : `${metrics.queuedCount} ready`,
    },
    {
      step: 3,
      title: "3. Build",
      subtitle: "Impl → Gate A → Bugbot → Fix → Gate B",
      artifact: "Generator / :ro Verifier",
      summary: "Anthropic Evaluator-Optimizer build loop: isolated :rw Implementer, batched deterministic Gate A CI, a :rw Fixer that repairs every Gate A failure and Gate B defect, and an independent :ro Gate B Verifier.",
      whatHappens: [
        "Generator (Implementer): Runs up to 4 parallel non-overlapping issues inside hardened :rw Docker worktrees across Claude Opus, Cursor (Grok 4.7 High), Antigravity (Gemini 4 Neon High), and Devin with auto-distilled Repo Lessons injected.",
        "Gate A (Deterministic CI): Runs in a single batched container (smart install skip, migration-numbers, threat-model-check, affected typecheck, changed-files-only vp lint & vp fmt, affected tests) with up to 3 targeted fixer retries.",
        "Fixer (:rw): When a Gate A check fails, the Fixer repairs the root cause (up to 3 retries; the failed check re-runs first). When Gate B rejects, the Fixer reworks every defect and the change goes back through Gate A. Claude fixers resume the implementer's session, so they start with full context.",
        "Gate B (Independent :ro Verifier): Launches a separate read-only (:ro) container on an independent high-tier LLM family (antigravity → claude/cursor/devin) to verify every acceptance criterion and diff; fail-closed JSON defects loop back to Implementer + Gate A (up to 2 rework cycles).",
        "Rules — Implement & Fix: the implementer and every fixer get the Project Rules (curated rules learned from past reviews, the repo's .factory/review-rules.md, approved learned rules, and findings that keep recurring).",
        "Factory Bugbot (after Gate A's checks): runs the Semgrep rules (factory baseline, this repo's rules, .factory/semgrep/) on the lines the change adds or modifies; any finding goes to the fixer like a failing test. When the PR opens or a fix is pushed, it reports a \"Factory Bugbot\" status on GitHub, next to Cursor Bugbot and Devin Review.",
        "Rules — Gate B: the verifier checks the diff against the Project Rules and recent reviewer findings, and names the rule a defect breaks, so it is fixed before the PR opens.",
      ],
      toolsAndModels: [
        "Implementer (:rw): Claude Opus / Grok 4.7 High / Gemini 4 Neon High",
        "Gate A (CI): Single-Container Batched Vite+ (vp) & pnpm 12",
        "Fixer (:rw): Fast-tier CLI driver, failover across Claude / Cursor / Antigravity / Devin",
        "Gate B (:ro Verifier): Cross-LLM High-Tier Read-Only Verifier",
      ],
      guardrails: [
        "Strict Anthropic Generator/Evaluator separation: :ro Verifier cannot edit files or grade its own code",
        "Docker --cap-drop=ALL, no-new-privileges, pids-limit=256, non-root user + managed-settings.json denylist",
        "Fail-closed Gate B JSON verdict: any blocker/major defect or failed criterion forces rework + Gate A re-verification",
        "Project rules and Semgrep rules are enforced here, before any PR exists (only findings the change introduces block)",
      ],
      storedAt: "Isolated git branch (factory/issue-<N>-*) + /state/state.db (gate_a_passed / gate_b_passed)",
      workspaceLabel: "Open Build & Live Pipelines",
      x: posX(2),
      y: nodeY,
      w: widths[2],
      accent: "#60a5fa",
      accentBg: "rgba(59, 130, 246, 0.16)",
      live: buildLiveIssues.length > 0,
      badge: buildLiveIssues.length > 0 ? `${buildLiveIssues.length} active` : "idle",
      liveIssues: buildLiveIssues,
      subSteps: [
        { label: "Impl", active: metrics.implementingIssues.length > 0, count: metrics.implementingIssues.length, color: "#60a5fa" },
        { label: "Gate A", active: metrics.gateAIssues.length > 0, count: metrics.gateAIssues.length, color: "#22d3ee" },
        { label: "Bugbot", active: (metrics.bugbotIssues?.length ?? 0) > 0, count: metrics.bugbotIssues?.length ?? 0, color: "#a78bfa" },
        { label: "Fix", active: (metrics.buildFixingIssues?.length ?? 0) > 0, count: metrics.buildFixingIssues?.length ?? 0, color: "#f59e0b" },
        { label: "Gate B", active: metrics.gateBIssues.length > 0, count: metrics.gateBIssues.length, color: "#14b8a6" },
      ],
    },
    {
      step: 4,
      title: "4. Security",
      subtitle: "Gate B-Sec & Audit",
      artifact: "0-Token · Multi-LLM",
      summary: "Dedicated security layer: Pre-Gate B 0-token secret/supply-chain scanner plus elevated Multi-LLM Gate B-Sec ensemble on sensitive diffs.",
      whatHappens: [
        "Pre-Gate B 0-Token Security Scanner inspects added lines for leaked secrets/PATs/PEMs, postinstall scripts, and unauthorized edits to pnpm-workspace.yaml / .npmrc / CLAUDE.md before invoking any verifier LLM.",
        "On security-sensitive paths (auth/OAuth/OIDC, crypto, migrations, Workers/wrangler, permissions, or security label), elevates Gate B to a parallel Multi-LLM ensemble.",
        "Attaches cloudflare-security-review, VerifyX/security-audit, and threat-model-review skills, merging reviewer verdicts fail-closed and logging every event to /state/audit.jsonl.",
      ],
      toolsAndModels: ["Deterministic 0-Token Security Scanner", "Multi-LLM Gate B-Sec Ensemble (:ro)", "Cloudflare & VerifyX Security Skills"],
      guardrails: [
        "Fail-closed ensemble: if ANY reviewer flags a blocker/major defect or FAIL, the PR is blocked",
        "Protects VoidZero/pnpm 12 allowBuilds & minimumReleaseAge supply-chain rules",
        "Append-only security audit trail persisted at /state/audit.jsonl",
      ],
      storedAt: "PR Security Evidence Table + append-only /state/audit.jsonl",
      workspaceLabel: "Open Security Pipeline & Audit",
      x: posX(3),
      y: nodeY,
      w: widths[3],
      accent: "#14b8a6",
      accentBg: "rgba(20, 184, 166, 0.16)",
      live: metrics.securityElevatedCount > 0 || metrics.gateBIssues.length > 0,
      badge:
        metrics.securityElevatedCount > 0
          ? `${metrics.securityElevatedCount} Gate B-Sec`
          : `${metrics.secPassed} pass · ${metrics.secBlocks} blk`,
      liveIssues: metrics.securityElevatedCount > 0 ? metrics.gateBIssues : undefined,
    },
    {
      step: 5,
      title: "5. PR Review",
      subtitle: "Open → Review → Fix → Merge",
      artifact: "Cursor · Devin · CI",
      summary: "Opens PR, runs CI + Cursor Bugbot / Devin Review, automatically resolves comments & merge conflicts, and auto-merges when clean.",
      whatHappens: [
        "Opens the Pull Request with full Gate A + Gate B-Sec evidence tables.",
        "GitHub Actions self-hosted runners execute Verify / Checks while Cursor Bugbot and Devin Review inspect the PR.",
        "If Cursor Bugbot, Devin Review, Copilot, human reviewers, or CI report issues — or if main advances with merge conflicts — PR Pilot checks out the PR branch, fixes every finding + conflict + CI failure, re-runs Gate A + Gate B (Independent Verifier), pushes, resolves all threads, and auto-merges into Stage 6 PR Merge once 0 comments remain.",
      ],
      toolsAndModels: ["GitHub Actions Self-Hosted Runners", "Devin Review, Cursor Bugbot & Any PR Reviewer", "PR Pilot Auto-Fixer + Gate B Re-Verifier"],
      guardrails: [
        "Every PR Pilot code fix must pass Gate A + Gate B (Independent :ro Verifier) before pushing",
        "Never auto-merges PRs labeled needs-owner-approval or with unresolved review threads / comments",
        "Recognizes passing Devin Review GitHub status checks with 0 comments and fails closed on any unresolved thread",
        "PR Pilot fixers get the same Project Rules; every review finding, CI failure, revert and blocked PR is recorded and feeds the nightly rule learning",
      ],
      storedAt: "GitHub Pull Request, CI Check Runs & Review Threads",
      workspaceLabel: "Open Build & Open PRs",
      x: posX(4),
      y: nodeY,
      w: widths[4],
      accent: "#f472b6",
      accentBg: "rgba(244, 114, 182, 0.16)",
      live: metrics.openPrIssues.length > 0 || (metrics.creatingPrCount ?? 0) > 0,
      badge: metrics.openPrIssues.length > 0 ? `${metrics.openPrIssues.length} in review` : "0 open PRs",
      liveIssues: metrics.openPrIssues,
      subSteps: [
        { label: "Open", active: (metrics.creatingPrCount ?? 0) > 0, count: metrics.creatingPrCount ?? 0, color: "#f472b6" },
        { label: "Review", active: (metrics.prReviewCount ?? metrics.openPrIssues.length) > 0, count: metrics.prReviewCount ?? metrics.openPrIssues.length, color: "#ec4899" },
        { label: "Fix", active: (metrics.prFixingCount ?? 0) > 0, count: metrics.prFixingCount ?? 0, color: "#f59e0b" },
        { label: "Merge", active: metrics.deployingCount > 0, count: 0, color: "#34d399" },
      ],
    },
    {
      step: 6,
      title: "6. PR Merge",
      subtitle: "PR Merge → Monitor → Live",
      artifact: "deploy* · Canary Probes",
      summary: "Post-merge deployment runner, live canary monitoring, and final Deployed verification before advancing the queue.",
      whatHappens: [
        "Deploy: Detects merged PRs and tracks GitHub Actions deploy* workflows on main.",
        "Failure Recovery: Fetches runner logs and classifies 3 ways — Transient (5xx/timeout) auto-reruns once; Code/Config/Migration auto-files a P0 remediation issue with logs; Auth/Quota pauses cleanly with 0 tokens burned.",
        "Monitor Deploy → Deployed: Once deploy* succeeds, runs live HTTP/OIDC/JWKS canary probes from config/bands.yaml, posts the PASS/FAIL latency table to GitHub, and marks the issue Deployed.",
      ],
      toolsAndModels: [
        "PR Pilot Deploy Watcher & 3-Way Classifier",
        "gh run view --log-failed & gh run rerun --failed",
        "Live HTTP/OIDC/JWKS Canary Probes + Read-Only cf CLI",
      ],
      guardrails: [
        "Transient (5xx/timeout/runner drop) → auto-reruns failed deploy jobs once",
        "Code / wrangler / migration error → auto-files P0 remediation issue with runner logs so Build opens a verified fix PR",
        "Subscription / billing quota / Cloudflare auth error → pauses cleanly with 0 agent tokens burned",
      ],
      storedAt: "GitHub Issue Deploy Comment + /state/state.db (monitoring_deploy → deployed)",
      workspaceLabel: "Open Deployment Watcher",
      x: posX(5),
      y: nodeY,
      w: widths[5],
      accent: "#34d399",
      accentBg: "rgba(16, 185, 129, 0.16)",
      live: metrics.deployingCount > 0 || (metrics.monitoringCount ?? 0) > 0,
      badge:
        (metrics.monitoringCount ?? 0) > 0
          ? `${metrics.monitoringCount} monitoring`
          : metrics.deployingCount > 0
            ? `${metrics.deployingCount} deploying`
            : `${metrics.deployedCount} deployed`,
      subSteps: [
        { label: "PR Merge", active: metrics.deployingCount > 0, count: metrics.deployingCount, color: "#34d399" },
        { label: "Monitor", active: (metrics.monitoringCount ?? 0) > 0, count: metrics.monitoringCount ?? 0, color: "#22d3ee" },
        { label: "Live", active: metrics.deployedCount > 0, count: metrics.deployedCount, color: "#10b981" },
      ],
    },
    {
      step: 7,
      title: "7. Evals & SLO",
      subtitle: "Lessons & Maintain",
      artifact: "bands.yaml · Evals ↺",
      summary: "Measures factory quality over time, distills cross-issue lessons, and monitors production control bands.",
      whatHappens: [
        "Records Eval telemetry per completed run: 1st-pass success %, Gate B defects caught, and average end-to-end duration.",
        "Automatically distills recurring Gate A & Gate B failures into deduplicated Repo Lessons injected into all future Stage 3 Build runs.",
        "Probes live production services against config/bands.yaml latency/health budgets and opens deduplicated maintain:drift GitHub issues on breach.",
      ],
      toolsAndModels: ["LessonsAndEvalsStore", "Control Bands Monitor (config/bands.yaml)", "Auto-Advance Epic Scheduler"],
      guardrails: [
        "Deduplicates maintain:drift issues so repeated probes never spam GitHub",
        "Auto-closes completed Epics (100%) and advances to the next open Epic",
      ],
      storedAt: "/state/lessons.json, /state/evals.json & config/bands.yaml",
      workspaceLabel: "Open Evals & Control Bands",
      x: posX(6),
      y: nodeY,
      w: widths[6],
      accent: "#fbbf24",
      accentBg: "rgba(245, 158, 11, 0.16)",
      live: metrics.maintainDrift || metrics.lessonsCount > 0,
      badge: `${metrics.firstPassPct}% 1st · ${metrics.lessonsCount} lsn`,
    },
  ];

  const activeStage = stages.find((s) => s.step === selectedStep) || stages[0];
  const totalWidth = posX(6) + widths[6] + 16; // 1192

  return (
    <div className="flex flex-col gap-5">
      <section
        aria-label="Live Interactive AI-Native SDLC Architecture Diagram"
        className="panel-surface squircle overflow-hidden rounded-2xl p-5"
      >
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <span className="relative flex h-2 w-2" aria-hidden="true">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-cyan-400 opacity-75" />
                <span className="relative inline-flex h-2 w-2 rounded-full bg-cyan-400" />
              </span>
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                Live AI-Native SDLC, PR/Devin Review &amp; 5-Layer Security Flow
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Click any stage below to inspect the exact workflow, models, security guardrails, and persisted artifacts at that step.
            </p>
          </div>
          <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-[11px] text-slate-300">
            Selected: {activeStage.title}
          </span>
        </div>

        <div className="w-full overflow-x-auto">
          <svg
            viewBox={`0 0 ${totalWidth} 296`}
            className="h-auto min-w-[880px] w-full select-none"
            role="img"
            aria-label="Interactive 7-stage Anthropic AI-Native SDLC diagram from Plan, Design, Build with embedded Gate A and Gate B Verifier, Security, PR and Devin Review, Deploy, and Evals and Maintain"
          >
            <defs>
              <marker id="sdlc-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#64748b" />
              </marker>
              <marker id="sdlc-arrow-live" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#38bdf8" />
              </marker>
              <marker id="sdlc-arrow-pr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#f472b6" />
              </marker>
              <marker id="sdlc-arrow-deploy" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#fb923c" />
              </marker>
              <marker id="sdlc-arrow-fast" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#38bdf8" />
              </marker>
              <marker id="sdlc-arrow-loop" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#a78bfa" />
              </marker>
            </defs>

            {/* LOOP 0 (Top Outer Orange/Amber Arc): Stage 6 Deploy Failure -> Stage 3 Build (Auto-File P0 Fix PR) */}
            <path
              d={`M ${posX(5) + 71} ${nodeY} L ${posX(5) + 71} 24 Q ${posX(5) + 71} 14 ${posX(5) + 57} 14 L ${posX(2) + 58} 14 Q ${posX(2) + 44} 14 ${posX(2) + 44} 24 L ${posX(2) + 44} ${nodeY - 4}`}
              fill="none"
              stroke="#fb923c"
              strokeWidth="2.3"
              strokeDasharray="7 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-deploy)"
            />
            <rect x={posX(2) + 124} y="3" width="440" height="22" rx="11" fill="#0b101b" stroke="#fb923c" strokeOpacity="0.7" strokeWidth="1.2" />
            <text x={posX(2) + 344} y="17.5" textAnchor="middle" fill="#fed7aa" fontSize="9.8" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Deploy Fail: Code→Auto P0 Fix PR · 5xx→Rerun · Sub/Auth→Pause
            </text>

            {/* LOOP 1 (Top Inner Pink Arc): Stage 5 PR & Devin -> Stage 3 Build (Devin / CI auto-fix & re-verify) */}
            <path
              d={`M ${posX(4) + 71} ${nodeY} L ${posX(4) + 71} 54 Q ${posX(4) + 71} 44 ${posX(4) + 57} 44 L ${posX(2) + 144} 44 Q ${posX(2) + 130} 44 ${posX(2) + 130} 54 L ${posX(2) + 130} ${nodeY - 4}`}
              fill="none"
              stroke="#f472b6"
              strokeWidth="2.3"
              strokeDasharray="7 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-pr)"
            />
            <rect x={posX(2) + 146} y="33" width="308" height="22" rx="11" fill="#0b101b" stroke="#f472b6" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x={posX(2) + 300} y="47.5" textAnchor="middle" fill="#fbcfe8" fontSize="9.8" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Devin / CI Issues → Auto-Trigger Build &amp; Re-Verify
            </text>

            {/* Forward connectors between stages 1 -> 7 */}
            {stages.slice(0, -1).map((st, idx) => {
              const next = stages[idx + 1];
              const x1 = st.x + st.w;
              const y1 = st.y + nodeH / 2;
              const x2 = next.x - 4;
              const y2 = next.y + nodeH / 2;
              const isFlowing = st.live || next.live;
              return (
                <g key={`edge-${st.step}`}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke={isFlowing ? "#38bdf8" : "#475569"}
                    strokeWidth={isFlowing ? 2.4 : 1.75}
                    strokeDasharray={isFlowing ? "6 5" : undefined}
                    className={isFlowing ? "sdlc-flow-line" : undefined}
                    markerEnd={isFlowing ? "url(#sdlc-arrow-live)" : "url(#sdlc-arrow)"}
                  />
                </g>
              );
            })}

            {/* LOOP 2 (Inner Cyan/Blue Arc): Stage 7 Evals & SLO -> Stage 3 Build (Next GitHub Issue + Learned Lessons) */}
            <path
              d={`M ${posX(6) + 52} ${nodeY + nodeH} L ${posX(6) + 52} 210 Q ${posX(6) + 52} 224 ${posX(6) + 38} 224 L ${posX(2) + 108} 224 Q ${posX(2) + 94} 224 ${posX(2) + 94} 210 L ${posX(2) + 94} ${nodeY + nodeH + 5}`}
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.4"
              strokeDasharray="7 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-fast)"
            />
            <rect x="574" y="212" width="356" height="23" rx="11.5" fill="#0b101b" stroke="#38bdf8" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x="752" y="227" textAnchor="middle" fill="#bae6fd" fontSize="10.2" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Autonomous Loop: Next GitHub Issue + Learned Lessons
            </text>

            {/* LOOP 3 (Outer Violet Arc): Stage 7 Evals & Unclear Issues -> Stage 1 Plan */}
            <path
              d={`M ${posX(6) + 92} ${nodeY + nodeH} L ${posX(6) + 92} 256 Q ${posX(6) + 92} 270 ${posX(6) + 78} 270 L ${posX(0) + 85} 270 Q ${posX(0) + 71} 270 ${posX(0) + 71} 256 L ${posX(0) + 71} ${nodeY + nodeH + 5}`}
              fill="none"
              stroke="#a78bfa"
              strokeWidth="2.2"
              strokeDasharray="8 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-loop)"
            />
            <rect x="372" y="258" width="456" height="23" rx="11.5" fill="#0b101b" stroke="#a78bfa" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x="600" y="273" textAnchor="middle" fill="#ddd6fe" fontSize="10.2" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Plan &amp; Research Escalation: Unclear Issue Auto-Clarify · Maintain Drift
            </text>

            {/* Stage Nodes */}
            {stages.map((st) => {
              const isSelected = selectedStep === st.step;
              const isHovered = hoveredStep === st.step;
              const w = st.w;
              return (
                <g
                  key={st.step}
                  transform={`translate(${st.x}, ${st.y})`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={isSelected}
                  aria-label={`${st.title}: ${st.subtitle} (${st.badge})`}
                  onClick={() => setSelectedStep(st.step)}
                  onMouseEnter={() => setHoveredStep(st.step)}
                  onMouseLeave={() => setHoveredStep(null)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedStep(st.step);
                    }
                  }}
                  className="cursor-pointer outline-none"
                >
                  {(st.live || isSelected) && (
                    <rect
                      x="-3.5"
                      y="-3.5"
                      width={w + 7}
                      height={nodeH + 7}
                      rx="16"
                      fill="none"
                      stroke={st.accent}
                      strokeOpacity={isSelected ? "0.85" : "0.45"}
                      strokeWidth={isSelected ? "2.4" : "1.8"}
                      className={st.live ? "sdlc-node-pulse" : undefined}
                    />
                  )}

                  <rect
                    x="0"
                    y="0"
                    width={w}
                    height={nodeH}
                    rx="13"
                    fill={isSelected ? "#162038" : isHovered ? "#131c30" : "#0e1525"}
                    stroke={isSelected || isHovered || st.live ? st.accent : "rgba(148,163,184,0.22)"}
                    strokeWidth={isSelected ? 1.8 : isHovered || st.live ? 1.4 : 1}
                  />

                  <rect x="12" y="0" width={w - 24} height="2.5" rx="1.25" fill={st.accent} opacity={isSelected || st.live || isHovered ? 0.95 : 0.45} />

                  <circle cx="14" cy="19" r="3.8" fill={st.live ? st.accent : "#475569"} />
                  <text x="23" y="23" fill="#f8fafc" fontSize="11.5" fontWeight="700" fontFamily="var(--font-sans)">
                    {st.title}
                  </text>

                  <text x="11" y="39" fill="#94a3b8" fontSize="9.8" fontFamily="var(--font-sans)">
                    {st.subtitle}
                  </text>

                  {st.subSteps ? (
                    <g transform="translate(8, 46)">
                      {st.subSteps.map((sub, sIdx) => {
                        const isFour = st.subSteps!.length > 3;
                        const pillW = isFour ? 41 : 54;
                        const pillGap = isFour ? 3 : 5;
                        const px = sIdx * (pillW + pillGap);
                        return (
                          <g key={sub.label} transform={`translate(${px}, 0)`}>
                            <rect
                              x="0"
                              y="0"
                              width={pillW}
                              height="19"
                              rx="6"
                              fill={sub.active ? "rgba(56, 189, 248, 0.16)" : "rgba(255, 255, 255, 0.04)"}
                              stroke={sub.active ? sub.color : "rgba(148, 163, 184, 0.2)"}
                              strokeWidth={sub.active ? 1.2 : 0.8}
                            />
                            <circle cx="7.5" cy="9.5" r="2.3" fill={sub.active ? sub.color : "#475569"} />
                            <text
                              x="13"
                              y="12.5"
                              fill={sub.active ? "#f8fafc" : "#94a3b8"}
                              fontSize="8.4"
                              fontWeight="700"
                              fontFamily="var(--font-mono)"
                            >
                              {sub.label}{sub.count > 0 ? ` ${sub.count}` : ""}
                            </text>
                          </g>
                        );
                      })}
                    </g>
                  ) : (
                    <text x="11" y="59" fill={st.accent} fontSize="9.2" fontFamily="var(--font-mono)">
                      {st.artifact}
                    </text>
                  )}

                  <rect x="9" y="71" width={w - 18} height="18" rx="9" fill={st.live ? st.accentBg : "rgba(255,255,255,0.04)"} />
                  <text
                    x={w / 2}
                    y="83"
                    textAnchor="middle"
                    fill={st.live ? "#f8fafc" : "#94a3b8"}
                    fontSize="9.2"
                    fontWeight="600"
                    fontFamily="var(--font-mono)"
                  >
                    {st.liveIssues && st.liveIssues.length > 0
                      ? `${st.liveIssues.slice(0, 3).map((n) => `#${n}`).join(" ")}`
                      : st.badge}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      </section>

      {/* Selected Stage Deep-Dive Explainer */}
      <section
        aria-label={`Stage ${activeStage.step} details`}
        className="panel-surface squircle rounded-2xl p-5"
      >
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.08] pb-3.5">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className="rounded-md px-2.5 py-0.5 font-mono text-[11px] font-bold"
                style={{ backgroundColor: activeStage.accentBg, color: activeStage.accent }}
              >
                {activeStage.title} · {activeStage.subtitle}
              </span>
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 font-mono text-[11px] text-slate-300">
                {activeStage.live ? `LIVE: ${activeStage.badge}` : activeStage.badge}
              </span>
            </div>
            <p className="mt-1.5 text-sm font-medium text-slate-100">{activeStage.summary}</p>
          </div>
          <button
            type="button"
            onClick={() => onOpenWorkspace(activeStage.step)}
            className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 px-4 py-1.5 text-xs font-semibold text-white shadow-sm ring-1 ring-white/15 transition hover:from-blue-500 hover:to-indigo-500"
          >
            {activeStage.workspaceLabel} →
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* What Happens Here */}
          <div className="rounded-xl border border-white/[0.07] bg-surface-1 p-4 lg:col-span-2">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
              Exactly What Happens at This Stage
            </h3>
            <ol className="mt-2.5 space-y-2 text-xs leading-relaxed text-slate-200">
              {activeStage.whatHappens.map((stepText, idx) => (
                <li key={idx} className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold"
                    style={{ backgroundColor: activeStage.accentBg, color: activeStage.accent }}
                  >
                    {idx + 1}
                  </span>
                  <span>{stepText}</span>
                </li>
              ))}
            </ol>
          </div>

          {/* Models, Security Guardrails & Artifact Storage */}
          <div className="flex flex-col gap-3">
            <div className="rounded-xl border border-white/[0.07] bg-surface-1 p-3.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Models &amp; Tools</h3>
              <ul className="mt-1.5 space-y-1 text-xs text-slate-200" role="list">
                {activeStage.toolsAndModels.map((item) => (
                  <li key={item} className="font-mono text-[11px] text-blue-300">
                    • {item}
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] p-3.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                Security &amp; Guardrails
              </h3>
              <ul className="mt-1.5 space-y-1 text-[11px] text-slate-200" role="list">
                {activeStage.guardrails.map((g) => (
                  <li key={g}>✓ {g}</li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-white/[0.07] bg-surface-1 p-3.5">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Stored Artifacts</h3>
              <div className="mt-1 font-mono text-[11px] text-amber-300">{activeStage.storedAt}</div>
            </div>
          </div>
        </div>
      </section>

      {rules && (
        <section aria-label="Rules in the pipeline" className="mt-3 rounded-2xl border border-white/[0.07] bg-surface-1 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Rules in the pipeline</h3>
            {onOpenRules && (
              <button type="button" className="btn" onClick={onOpenRules}>
                Open Rules{rules.pending > 0 ? ` (${rules.pending} waiting)` : ""}
              </button>
            )}
          </div>
          <ol className="mt-2 grid gap-2 text-[12px] sm:grid-cols-2 xl:grid-cols-5">
            {[
              { step: "Implement & Fix", text: `Agents follow ${rules.projectRules} project rules${rules.approved ? ` (incl. ${rules.approved} learned)` : ""}` },
              { step: "Bugbot", text: `Factory Bugbot enforces ${rules.semgrepRules} Semgrep rules on the lines a change adds` },
              { step: "Gate B", text: "Verifier rejects changes that break a project rule, naming it" },
              { step: "PR Review · CI · Deploy", text: "Findings, CI failures, reverts and blocks are recorded as lessons" },
              { step: "Learn (nightly)", text: `Lessons become proposed rules; you approve them${rules.pending ? ` · ${rules.pending} waiting` : ""}` },
            ].map((item, idx) => (
              <li key={item.step} className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2">
                <div className="text-[11px] font-semibold text-blue-200">
                  {idx + 1}. {item.step}
                </div>
                <div className="mt-0.5 text-slate-300">{item.text}</div>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-[11px] text-slate-500">Approved rules flow back into Implement, Gate A and Gate B, closing the loop.</p>
        </section>
      )}
    </div>
  );
}
