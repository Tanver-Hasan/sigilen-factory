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
  /** Issues waiting on the owner (needs approval or blocked): each has an owner-decision workflow run. */
  decisionsWaiting?: number;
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
  /** The durable workflow (Workflow SDK) that runs this stage, if any. */
  durable?: string;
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
      subtitle: "Research & sub-issues",
      artifact: "Epic · intent · spec",
      summary: "Read-only research on the codebase, then an epic and atomic sub-issues for you to approve. Nothing is created on GitHub before you approve.",
      whatHappens: [
        "Research & Plan chat: the planner reads the repository read-only (AGENTS.md files, packages, threat model, migrations) and compares approaches with real file paths, risks and trade-offs.",
        "It drafts the epic (intent and spec) and atomic sub-issues with exact files, dependencies and testable acceptance criteria.",
        "Task brief: before the first implementation a research agent (Claude Fable 5.2) writes the definition of done from the code: testable criteria, tests to write first, files and symbols, one example to follow. It starts from a cached project map, and plain code checks every path it names.",
        "Auto-Clarify: a queued issue that fails the readiness check (missing criteria, open questions) gets a clarified spec posted as a comment before any code is written.",
        "Unclear or drifting work comes back here from Learn (stage 7).",
      ],
      toolsAndModels: ["Flue planner agent on your CLI subscriptions", "Read-only checkout (Glob / Grep / Read)", "GitHub sub-issues and dependency links"],
      guardrails: ["Read-only: cannot edit code or push", "No issue is created until you approve the plan", "Readiness check before an issue can be queued"],
      storedAt: "Draft in Research & Plan → GitHub epic and sub-issues on approval",
      workspaceLabel: "Open Research & Plan",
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
      title: "2. Decide",
      subtitle: "Needs you",
      artifact: "Owner decision runs",
      summary: "Everything that needs you waits in one place, each issue with its own durable decision run that ends the moment you act.",
      whatHappens: [
        "Needs you lists decisions, blocked work, rule approvals and login warnings, oldest first. Each opens into a decision card with the reason, rejected fix attempts, review findings and comments.",
        "Suggested decisions are computed ahead of time and grouped by recommendation (approve, defer, park, close); apply a whole group in one click. A digest goes out daily at 09:00.",
        "Each waiting issue has an owner-decision workflow run: it records reminders after 1 and 3 days, alerts after 7, and ends when you approve, defer, park, close or retry.",
        "Research first: an issue that blocks, or an agent's question for you, goes to a research agent before it reaches this list. It retries with a plan, re-runs CI, waits for other issues, or answers the question from the repository; only what the code cannot settle arrives here, with a recommendation.",
        "The coordinator also reads your comments on the issue as decisions. Issues that must change protected CI files wait here for your `tooling` label.",
      ],
      toolsAndModels: ["Owner decision workflow (Workflow SDK, Postgres)", "Summarize & suggest (read-only CLI run, cached 24 h)", "Optional auto-approve for labels you choose"],
      guardrails: ["The factory acts only on your decision", "Auto-approve is off unless FACTORY_AUTO_APPROVE_LABELS is set", "Closing a group of issues asks you to confirm"],
      storedAt: "Decision events on the issue timeline · GitHub labels and comments",
      workspaceLabel: "Open Research & Plan",
      x: posX(1),
      y: nodeY,
      w: widths[1],
      accent: "#818cf8",
      accentBg: "rgba(99, 102, 241, 0.16)",
      live: (metrics.decisionsWaiting ?? 0) > 0 || metrics.draftSubtasks > 0,
      badge: (metrics.decisionsWaiting ?? 0) > 0 ? `${metrics.decisionsWaiting} waiting` : metrics.draftSubtasks > 0 ? `${metrics.draftSubtasks} draft` : `${metrics.queuedCount} ready`,
      durable: "Owner decision",
    },
    {
      step: 3,
      title: "3. Build",
      subtitle: "Impl → Gate A → Bugbot → Fix → Gate B",
      artifact: "Issue pipeline run",
      summary: "One durable run per claimed issue, one step per stage: implement, Gate A, review, rework, publish. A crash re-runs only the current step, and no stage is repeated for the same code (results are sealed to a content hash).",
      whatHappens: [
        "Claim and worktree: the scheduler claims an issue (up to the work-in-progress limit) and starts it in a pre-warmed checkout of main. A branch that has drifted far from main is rebuilt from main first.",
        "Implementer [rw]: the CLI with the best record on the issue's packages implements it (Claude Code, Cursor, Antigravity or Devin, with failover and circuit breakers). The implement step ends once the implementation is recorded; the worktree is kept and checkpointed.",
        "Gate A [0 tokens]: the repository's own checks (typecheck, lint, format with auto-fix, migrations, threat model), the affected tests, and a flake check: new or changed tests must pass 3 runs.",
        "Not the change's fault: a Gate A failure whose every error is in a package the change cannot affect does not block it. One Main is broken issue is opened and the issue waits for it. Missing groundwork the implementer finds is queued or opened under the same epic, and the issue resumes when it lands.",
        "Factory Bugbot and wiring check [0 tokens]: Semgrep on the lines the change adds, and a check that new code is used by production code, not only by tests.",
        "Fixer [rw]: repairs each Gate A failure and Gate B defect; the failed check re-runs first. The same failure twice, or 8 failures in total, stops the issue with one summary for you.",
        "Gate B [ro]: an independent verifier on another CLI checks every acceptance criterion and the project rules; any blocker sends the change back to the fixer.",
        "Draft PR: after Gate A the branch is pushed as a draft PR, so GitHub CI runs while Gate B reviews.",
      ],
      toolsAndModels: [
        "Issue pipeline workflow: implement → verify & publish",
        "Implementer / fixer [rw]: CLI chosen by results on these packages",
        "Gate A, Semgrep, wiring check: deterministic, 0 tokens",
        "Gate B [ro]: independent verifier on another CLI",
      ],
      guardrails: [
        "Generator and evaluator are separate: the read-only verifier cannot edit or grade its own work",
        "Containers: --cap-drop=ALL, no-new-privileges, limits, non-root",
        "Fail closed: any blocker or failed criterion means rework and Gate A again",
        "Loops stop: same failure twice or 8 failures → one summary in Needs you",
      ],
      storedAt: "Branch factory/issue-<N>-* · checkpoints · per-issue event log · Postgres run state",
      workspaceLabel: "Open Build & live pipelines",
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
      durable: "Issue pipeline",
    },
    {
      step: 4,
      title: "4. Security",
      subtitle: "Scans · Gate B-Sec",
      artifact: "0-token · multi-model",
      summary: "Security runs inside Build and PR review: deterministic scans first, then a multi-model review on sensitive changes. Everything fails closed and is audited.",
      whatHappens: [
        "Identity and sandbox: the factory acts as its GitHub App bot (least privilege, tokens renewed every 45 minutes); each agent run is a fresh, locked-down container, optionally behind an egress allowlist.",
        "0-token scan: every diff, and every checkpoint before it leaves the sandbox, is checked for secrets, keys and supply-chain changes (lifecycle scripts, registry or lockfile settings). Forbidden CI and agent-config edits are reverted to main.",
        "Gate B-Sec: on auth, crypto, migrations, Workers config or permissions, Gate B becomes a multi-model ensemble with security skills; any blocker blocks.",
        "Visibility: a block lists each finding with its file and reason; every security event goes to the append-only audit log.",
      ],
      toolsAndModels: ["Deterministic secret and supply-chain scanner", "Gate B-Sec ensemble [ro]", "Security review and threat-model skills"],
      guardrails: [
        "Fail closed: any reviewer's blocker blocks the change",
        "Hidden text in issues (prompt-injection carrier) is stripped before agents read it",
        "Workflow and webhook routes refuse unsigned or tunnelled internal traffic",
      ],
      storedAt: "PR evidence checklist · append-only /state/audit.jsonl",
      workspaceLabel: "Open Security",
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
      artifact: "PR Pilot run per PR",
      summary: "Each open PR has its own durable PR Pilot run: it fixes CI and review findings, rebuilds conflicts and merges when the PR is clean.",
      whatHappens: [
        "The PR opens with its evidence: each Gate A check, the flake check, Gate B criteria met and the security scan. CI has already started on the draft.",
        "GitHub runs Verify / Checks while Cursor Bugbot, Devin Review and people review the PR.",
        "PR Pilot run: a pass every 5 minutes, or at once when GitHub reports CI finished, a review or a push. Each pass fixes CI failures and review findings, answers and resolves threads, and rebuilds the branch when it conflicts with main.",
        "Every code fix passes Gate A and Gate B again before it is pushed. When the PR is clean and the merge policy allows, it merges; the after-merge run takes over.",
      ],
      toolsAndModels: ["PR Pilot workflow (wakes on GitHub webhooks)", "Cursor Bugbot · Devin Review · CI", "Fixer + Gate A + Gate B re-verification"],
      guardrails: [
        "Never merges with unresolved threads or the needs-owner-approval label",
        "Every pushed fix is re-verified by Gate A and Gate B",
        "Findings, CI failures and reverts are recorded and feed rule learning",
      ],
      storedAt: "GitHub PR, checks and review threads · Postgres run state",
      workspaceLabel: "Open Build & open PRs",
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
      durable: "PR Pilot",
    },
    {
      step: 6,
      title: "6. Merge & Deploy",
      subtitle: "Merge → Deploy → Verify",
      artifact: "After-merge run",
      summary: "Each merged issue has a durable after-merge run that follows the deploy, verifies it live and runs the after-deploy checks when they are due.",
      whatHappens: [
        "Follows the deploy workflows for the merge: checks every 2 minutes, or at once when a deploy workflow run finishes.",
        "Transient failure (5xx, timeout, runner drop): re-runs once. Code, config or migration failure: files a P0 remediation issue with the runner logs. Auth or quota failure: pauses with an alert.",
        "Success: live canary probes, the Deployment Verified comment, and the issue is marked deployed. With a rollback workflow configured, a failed canary rolls back.",
        "A merge that triggers no deploy at all frees its slot after 15 minutes. Later, the run sleeps until the after-deploy checks are due and runs them.",
      ],
      toolsAndModels: ["After merge workflow (wakes on deploy workflow runs)", "Deploy log classifier · gh run rerun", "Live canary probes · after-deploy checks"],
      guardrails: [
        "Transient → one rerun; code error → P0 fix issue; auth/quota → pause",
        "No deploy for a merge → slot freed in 15 minutes, not 3 hours",
        "Stuck stages (e.g. deploying over 60 minutes) alert",
      ],
      storedAt: "Deploy comments on the issue · event log (merged → deployed) · Postgres run state",
      workspaceLabel: "Open Deploys & Maintain",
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
        { label: "Merged", active: metrics.deployingCount > 0, count: metrics.deployingCount, color: "#34d399" },
        { label: "Monitor", active: (metrics.monitoringCount ?? 0) > 0, count: metrics.monitoringCount ?? 0, color: "#22d3ee" },
        { label: "Live", active: metrics.deployedCount > 0, count: metrics.deployedCount, color: "#10b981" },
      ],
      durable: "After merge",
    },
    {
      step: 7,
      title: "7. Learn",
      subtitle: "Evals · lessons · rules",
      artifact: "Evals ↺ rules",
      summary: "Measures every run, turns repeated failures into lessons and proposed rules, and checks the factory itself every night.",
      whatHappens: [
        "Evals per run: first-pass rate, Gate B defects, fix retries and lead time per stage.",
        "Lessons from failures, reviews, reverts and blocks; nightly they become proposed rules that apply only after you approve them.",
        "Routing by results: the CLI with the best record on an issue's packages implements it next time.",
        "Factory checks: a nightly end-to-end run in a sandbox repo, regression replay before prompt or model changes, control-band probes that open maintain issues on drift, and a weekly report.",
      ],
      toolsAndModels: ["Evals and lessons store", "Rule learning (you approve)", "Nightly end-to-end check · regression replay"],
      guardrails: ["Rules apply only after you approve them", "Drift issues are deduplicated", "Routing changes need evidence (4+ runs per CLI)"],
      storedAt: "/state (evals, lessons, rules) · config/bands.yaml",
      workspaceLabel: "Open Evals & control bands",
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
                SDLC Design: stages, durable workflows &amp; security layers
              </h2>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Live issues in each stage. Click a stage for exactly what happens there, the durable workflow that runs it, its safeguards and what it stores.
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
            aria-label="Interactive 7-stage SDLC design: Plan, Decide, Build with Gate A and Gate B, Security, PR review, Merge and deploy, Learn"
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
              ↺ Deploy fails: code → P0 fix issue · transient → rerun · auth/quota → pause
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
            <rect x={posX(2) + 146} y="33" width="356" height="22" rx="11" fill="#0b101b" stroke="#f472b6" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x={posX(2) + 324} y="47.5" textAnchor="middle" fill="#fbcfe8" fontSize="9.8" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ PR Pilot: CI / review findings → fix → Gate A + B again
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
              ↺ Next issue · lessons · rules · routing by results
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
              ↺ Back to Plan: unclear issue → Auto-Clarify · drift → maintain issue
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
            {activeStage.durable && (
              <p className="mt-1 text-[11px] text-cyan-200">
                Durable workflow: <span className="font-semibold">{activeStage.durable}</span> (one run per item, survives restarts)
              </p>
            )}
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

      <section aria-label="Durable workflows" className="panel-surface squircle rounded-2xl p-5">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">Durable workflows</h3>
        <p className="mt-1 text-xs text-slate-400">
          Each long-running flow is a Workflow SDK run on Postgres: every step is stored before the next one runs, so a restart or deploy continues where it was, and there is never a second run for the same issue or PR. If the engine is down, pipelines run directly and you are alerted.
        </p>
        <div className="mt-3 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {[
            {
              name: "Issue pipeline",
              stage: 3,
              live: buildLiveIssues.length,
              liveLabel: "building",
              starts: "When an issue is claimed (scheduler, Run Next, deploy fix)",
              steps: "Implement → Gate A → review → (rework → review)* → publish; each a durable step, Gate B results sealed to the exact content",
              waits: "None: runs straight through",
              ends: "PR opened, blocked with a summary, or waiting for you",
            },
            {
              name: "PR Pilot",
              stage: 5,
              live: metrics.openPrIssues.length,
              liveLabel: "open PRs",
              starts: "For every open factory PR",
              steps: "A pass: fix CI and review findings, resolve threads, rebuild on conflict, merge when clean",
              waits: "5 minutes, or at once on CI finished / review / push",
              ends: "Merged (after-merge run takes over) or closed",
            },
            {
              name: "After merge",
              stage: 6,
              live: metrics.deployingCount + (metrics.monitoringCount ?? 0),
              liveLabel: "following deploys",
              starts: "For every merged factory PR",
              steps: "Follow the deploy (rerun, P0 fix issue, pause), canary probes, then the after-deploy checks",
              waits: "2 minutes, or at once when a deploy run finishes; then until the checks are due",
              ends: "Deployed, failed, skipped (no deploy, after 15 min) or unverified",
            },
            {
              name: "Owner decision",
              stage: 2,
              live: metrics.decisionsWaiting ?? 0,
              liveLabel: "waiting for you",
              starts: "For every issue that needs you",
              steps: "Record reminders at 1 and 3 days; alert at 7",
              waits: "For your action in Mission Control",
              ends: "The moment you approve, defer, park, close or retry",
            },
          ].map((wf) => (
            <button
              key={wf.name}
              type="button"
              onClick={() => setSelectedStep(wf.stage)}
              className="rounded-xl border border-white/[0.07] bg-surface-1 p-3.5 text-left transition hover:border-cyan-400/40"
              aria-label={`${wf.name} workflow: show stage ${wf.stage}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <span className="whitespace-nowrap text-sm font-semibold text-white">{wf.name}</span>
                <span className={`whitespace-nowrap rounded-full px-2 py-0.5 font-mono text-[10px] ${wf.live > 0 ? "bg-cyan-500/15 text-cyan-200" : "bg-white/[0.04] text-slate-400"}`}>
                  {wf.live} {wf.liveLabel}
                </span>
              </div>
              <dl className="mt-2 space-y-1.5 text-[11px] leading-relaxed">
                <div><dt className="inline font-semibold text-slate-300">Starts: </dt><dd className="inline text-slate-400">{wf.starts}</dd></div>
                <div><dt className="inline font-semibold text-slate-300">Steps: </dt><dd className="inline text-slate-400">{wf.steps}</dd></div>
                <div><dt className="inline font-semibold text-slate-300">Waits: </dt><dd className="inline text-slate-400">{wf.waits}</dd></div>
                <div><dt className="inline font-semibold text-slate-300">Ends: </dt><dd className="inline text-slate-400">{wf.ends}</dd></div>
              </dl>
            </button>
          ))}
        </div>
      </section>

      <section aria-label="Security layers" className="panel-surface squircle rounded-2xl p-5">
        <h3 className="text-[11px] font-bold uppercase tracking-wider text-emerald-300">Security layers, in the order a change meets them</h3>
        <ol className="mt-3 grid gap-2 text-[12px] sm:grid-cols-2 xl:grid-cols-4">
          {[
            { layer: "Identity", where: "All stages", text: "Acts as its GitHub App bot with short-lived tokens; factory comments are marked, so yours are never confused with them." },
            { layer: "Sandbox", where: "Build · PR review", text: "A fresh container per agent run: no capabilities, no new privileges, limits, non-root; optional egress allowlist." },
            { layer: "Untrusted text", where: "Plan · Build", text: "Hidden text in issues, a prompt-injection carrier, is stripped before agents read it." },
            { layer: "0-token scans", where: "Build", text: "Secrets, keys and supply-chain changes in every diff and checkpoint; forbidden CI and config edits reverted." },
            { layer: "Rules", where: "Build", text: "Semgrep on added lines, the wiring check, and Gate B against the project rules." },
            { layer: "Gate B-Sec", where: "Build · PR review", text: "Sensitive paths get a multi-model security review; any blocker blocks." },
            { layer: "PR reviews", where: "PR review", text: "Cursor Bugbot, Devin Review and people; the PR lists its evidence." },
            { layer: "Audit", where: "All stages", text: "Append-only audit log; blocks list each finding; webhooks need a valid signature." },
          ].map((item, idx) => (
            <li key={item.layer} className="rounded-lg border border-emerald-500/15 bg-emerald-500/[0.03] px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-emerald-200">
                  {idx + 1}. {item.layer}
                </span>
                <span className="font-mono text-[10px] text-slate-500">{item.where}</span>
              </div>
              <div className="mt-0.5 text-slate-300">{item.text}</div>
            </li>
          ))}
        </ol>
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
