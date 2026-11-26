import React, { useState } from "react";

export interface SdlcDiagramStageMetrics {
  planMessages: number;
  planBusy: boolean;
  draftSubtasks: number;
  queuedCount: number;
  implementingIssues: number[];
  verifyingIssues: number[];
  securityElevatedCount: number;
  secBlocks: number;
  secPassed: number;
  openPrIssues: number[];
  deployingCount: number;
  deployedCount: number;
  evalRuns: number;
  firstPassPct: number;
  lessonsCount: number;
  maintainDrift: boolean;
}

interface SdlcLiveDiagramProps {
  metrics: SdlcDiagramStageMetrics;
  onOpenWorkspace: (step: number) => void;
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
  accent: string;
  accentBg: string;
  live: boolean;
  badge: string;
  liveIssues?: number[];
}

export function SdlcLiveDiagram({ metrics, onOpenWorkspace }: SdlcLiveDiagramProps) {
  const [selectedStep, setSelectedStep] = useState<number>(1);
  const [hoveredStep, setHoveredStep] = useState<number | null>(null);

  const nodeW = 148;
  const nodeH = 92;
  const nodeY = 82;
  const gap = 22;
  const startX = 16;
  const posX = (idx: number) => startX + idx * (nodeW + gap);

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
      accent: "#818cf8",
      accentBg: "rgba(99, 102, 241, 0.16)",
      live: metrics.draftSubtasks > 0 || metrics.queuedCount > 0,
      badge: metrics.draftSubtasks > 0 ? `${metrics.draftSubtasks} draft` : `${metrics.queuedCount} ready`,
    },
    {
      step: 3,
      title: "3. Build",
      subtitle: "Parallel Agents",
      artifact: "Docker · Multi-LLM",
      summary: "Autonomous parallel coding inside ephemeral hardened Docker worktrees with multi-LLM distribution.",
      whatHappens: [
        "Selects up to 4 non-overlapping eligible issues (area-overlap guard prevents parallel merge conflicts).",
        "Checks Claude Opus first; when 2+ subscriptions are healthy, distributes parallel tasks across Claude Opus, Antigravity, Cursor (Grok 4.7 High), and Devin with automatic rate-limit failover.",
        "Injects auto-distilled Repo Lessons ({{REPO_LESSONS}}) and parent Epic context into every implementer prompt.",
      ],
      toolsAndModels: ["Claude Opus / Antigravity / Cursor Grok 4.7 High / Devin", "Git worktrees (/data/worktrees)", "Playwright + Cloudflare MCP"],
      guardrails: [
        "Docker --cap-drop=ALL, no-new-privileges, pids-limit=256, non-root user",
        "Non-overridable /etc/claude-code/managed-settings.json denies wrangler deploy, force-push, printenv, curl|bash",
      ],
      storedAt: "Isolated git branch (factory/issue-<N>-*) + /state/state.json checkpoints",
      workspaceLabel: "Open Build Workspace",
      x: posX(2),
      y: nodeY,
      accent: "#60a5fa",
      accentBg: "rgba(59, 130, 246, 0.16)",
      live: metrics.implementingIssues.length > 0,
      badge: metrics.implementingIssues.length > 0 ? `${metrics.implementingIssues.length} coding` : "idle",
      liveIssues: metrics.implementingIssues,
    },
    {
      step: 4,
      title: "4. Test & Sec",
      subtitle: "Gate A + Gate B-Sec",
      artifact: "0-Token · CF Skills",
      summary: "Dual-gate verification combining deterministic CI, 0-token secret/supply-chain scan, and independent security review.",
      whatHappens: [
        "Gate A runs deterministic checks (migration numbers, threat-model check, affected typecheck, vp lint, vp fmt, affected tests) with up to 3 targeted fixer retries.",
        "Pre-Gate B 0-Token Security Scanner checks added lines for leaked secrets/PATs/PEMs, postinstall scripts, and unauthorized edits to pnpm-workspace.yaml / .npmrc / CLAUDE.md.",
        "Gate B-Sec runs an independent read-only verifier in a :ro container; on sensitive paths it attaches cloudflare-security-review, VerifyX/security-audit, and threat-model-review.",
      ],
      toolsAndModels: ["Vite+ (vp) & pnpm 12", "Deterministic 0-Token Security Gate", "Independent Read-Only Verifier (Gate B-Sec)"],
      guardrails: [
        "Fail-closed JSON verdict (any blocker/major defect forces rework + Gate A re-verification)",
        "Protects VoidZero/pnpm 12 allowBuilds & minimumReleaseAge supply-chain rules",
        "Logs every block and Gate B-Sec verdict to /state/audit.jsonl",
      ],
      storedAt: "PR Verification Table + append-only /state/audit.jsonl",
      workspaceLabel: "Open Security Pipeline & Audit",
      x: posX(3),
      y: nodeY,
      accent: "#22d3ee",
      accentBg: "rgba(6, 182, 212, 0.16)",
      live: metrics.verifyingIssues.length > 0,
      badge:
        metrics.verifyingIssues.length > 0
          ? `${metrics.verifyingIssues.length} ${metrics.securityElevatedCount > 0 ? "Gate B-Sec" : "verifying"}`
          : `${metrics.secPassed} pass · ${metrics.secBlocks} blk`,
      liveIssues: metrics.verifyingIssues,
    },
    {
      step: 5,
      title: "5. PR & Devin",
      subtitle: "CI · Devin Review",
      artifact: "Shepherd · Auto-Fix",
      summary: "Opens PR, runs GitHub Actions CI + Devin Review, and automatically addresses feedback & conflicts.",
      whatHappens: [
        "Opens the Pull Request with full Gate A + Gate B-Sec evidence tables.",
        "GitHub Actions self-hosted runners execute Verify / Checks while Devin Review inspects the PR and posts inline comments.",
        "If Devin Review or CI reports issues, PR Shepherd automatically triggers a Build/Fixer pass in a worktree, re-runs Gate A, pushes fixes, resolves threads, and re-runs CI — plus deterministically resolves threat-model conflicts (0 tokens) — before auto-merging into Stage 6 Deploy.",
      ],
      toolsAndModels: ["GitHub Actions Self-Hosted Runners", "Devin Review Bot", "PR Shepherd + 0-Token Threat-Model 3-Way Merger"],
      guardrails: [
        "Never auto-merges PRs labeled needs-owner-approval or with unresolved review threads",
        "Threat-model auto-merger fails closed on conflicting scalar edits and validates with threat-model.mjs check",
      ],
      storedAt: "GitHub Pull Request, CI Check Runs & Review Threads",
      workspaceLabel: "Open Build & Open PRs",
      x: posX(4),
      y: nodeY,
      accent: "#f472b6",
      accentBg: "rgba(244, 114, 182, 0.16)",
      live: metrics.openPrIssues.length > 0,
      badge: metrics.openPrIssues.length > 0 ? `${metrics.openPrIssues.length} open PR` : "0 open PRs",
      liveIssues: metrics.openPrIssues,
    },
    {
      step: 6,
      title: "6. Deploy",
      subtitle: "Deploy & Canary",
      artifact: "deploy* · Live Probes",
      summary: "Post-merge deployment watcher that verifies live production health before advancing the queue.",
      whatHappens: [
        "Detects both auto-merged and human-merged PRs and polls GitHub Actions deploy* workflows on main.",
        "If deploy* fails, fetches runner logs and classifies 3 ways: Transient (5xx/timeout) → auto-reruns failed jobs; Code/Config/Migration → auto-files a P0 remediation issue with logs so Build opens a verified fix PR; Auth/Subscription/Quota → pauses cleanly without burning agent tokens.",
        "Once deploy* succeeds, runs live post-deploy HTTP/OIDC/JWKS canary probes from config/bands.yaml and posts the PASS/FAIL latency table to the GitHub issue.",
      ],
      toolsAndModels: [
        "Shepherd Deploy Watcher & 3-Way Classifier",
        "gh run view --log-failed & gh run rerun --failed",
        "Live HTTP/OIDC/JWKS Canary Probes + Read-Only cf CLI",
      ],
      guardrails: [
        "Transient (5xx/timeout/runner drop) → auto-reruns failed deploy jobs once",
        "Code / wrangler / migration error → auto-files P0 remediation issue with runner logs so Build opens a verified fix PR",
        "Subscription / billing quota / Cloudflare auth error → pauses cleanly with 0 agent tokens burned",
      ],
      storedAt: "GitHub Issue Deploy Comment + /state/state.json (deployed stage)",
      workspaceLabel: "Open Deployment Watcher",
      x: posX(5),
      y: nodeY,
      accent: "#34d399",
      accentBg: "rgba(16, 185, 129, 0.16)",
      live: metrics.deployingCount > 0,
      badge: metrics.deployingCount > 0 ? `${metrics.deployingCount} deploying` : `${metrics.deployedCount} live`,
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
      accent: "#fbbf24",
      accentBg: "rgba(245, 158, 11, 0.16)",
      live: metrics.maintainDrift || metrics.lessonsCount > 0,
      badge: `${metrics.firstPassPct}% 1st · ${metrics.lessonsCount} lsn`,
    },
  ];

  const activeStage = stages.find((s) => s.step === selectedStep) || stages[0];
  const totalWidth = posX(6) + nodeW + 16; // 1200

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
          <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 font-mono text-[10px] text-slate-300">
            Selected: {activeStage.title}
          </span>
        </div>

        <div className="w-full overflow-x-auto">
          <svg
            viewBox={`0 0 ${totalWidth} 290`}
            className="h-auto min-w-[860px] w-full select-none"
            role="img"
            aria-label="Interactive 7-stage AI-Native SDLC diagram from Plan, Design, Build, Test and Security Audit, PR and Devin Review, Deploy, and Evals and Maintain"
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
              d={`M ${posX(5) + 74} ${nodeY} L ${posX(5) + 74} 24 Q ${posX(5) + 74} 14 ${posX(5) + 60} 14 L ${posX(2) + 58} 14 Q ${posX(2) + 44} 14 ${posX(2) + 44} 24 L ${posX(2) + 44} ${nodeY - 4}`}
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
              d={`M ${posX(4) + 74} ${nodeY} L ${posX(4) + 74} 54 Q ${posX(4) + 74} 44 ${posX(4) + 60} 44 L ${posX(2) + 114} 44 Q ${posX(2) + 100} 44 ${posX(2) + 100} 54 L ${posX(2) + 100} ${nodeY - 4}`}
              fill="none"
              stroke="#f472b6"
              strokeWidth="2.3"
              strokeDasharray="7 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-pr)"
            />
            <rect x={posX(2) + 120} y="33" width="308" height="22" rx="11" fill="#0b101b" stroke="#f472b6" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x={posX(2) + 274} y="47.5" textAnchor="middle" fill="#fbcfe8" fontSize="9.8" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Devin / CI Issues → Auto-Trigger Build &amp; Re-Verify
            </text>

            {/* Forward connectors between stages 1 -> 7 */}
            {stages.slice(0, -1).map((st, idx) => {
              const next = stages[idx + 1];
              const x1 = st.x + nodeW;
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
              d={`M ${posX(6) + 56} ${nodeY + nodeH} L ${posX(6) + 56} 206 Q ${posX(6) + 56} 220 ${posX(6) + 42} 220 L ${posX(2) + 88} 220 Q ${posX(2) + 74} 220 ${posX(2) + 74} 206 L ${posX(2) + 74} ${nodeY + nodeH + 5}`}
              fill="none"
              stroke="#38bdf8"
              strokeWidth="2.4"
              strokeDasharray="7 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-fast)"
            />
            <rect x="574" y="208" width="356" height="23" rx="11.5" fill="#0b101b" stroke="#38bdf8" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x="752" y="223" textAnchor="middle" fill="#bae6fd" fontSize="10.2" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Autonomous Loop: Next GitHub Issue + Learned Lessons
            </text>

            {/* LOOP 3 (Outer Violet Arc): Stage 7 Evals & Unclear Issues -> Stage 1 Plan */}
            <path
              d={`M ${posX(6) + 96} ${nodeY + nodeH} L ${posX(6) + 96} 252 Q ${posX(6) + 96} 266 ${posX(6) + 82} 266 L ${posX(0) + 88} 266 Q ${posX(0) + 74} 266 ${posX(0) + 74} 252 L ${posX(0) + 74} ${nodeY + nodeH + 5}`}
              fill="none"
              stroke="#a78bfa"
              strokeWidth="2.2"
              strokeDasharray="8 5"
              className="sdlc-flow-line"
              markerEnd="url(#sdlc-arrow-loop)"
            />
            <rect x="372" y="254" width="456" height="23" rx="11.5" fill="#0b101b" stroke="#a78bfa" strokeOpacity="0.65" strokeWidth="1.2" />
            <text x="600" y="269" textAnchor="middle" fill="#ddd6fe" fontSize="10.2" fontWeight="600" fontFamily="var(--font-mono)">
              ↺ Plan &amp; Research Escalation: Unclear Issue Auto-Clarify · Maintain Drift
            </text>

            {/* Stage Nodes */}
            {stages.map((st) => {
              const isSelected = selectedStep === st.step;
              const isHovered = hoveredStep === st.step;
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
                      width={nodeW + 7}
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
                    width={nodeW}
                    height={nodeH}
                    rx="13"
                    fill={isSelected ? "#162038" : isHovered ? "#131c30" : "#0e1525"}
                    stroke={isSelected || isHovered || st.live ? st.accent : "rgba(148,163,184,0.22)"}
                    strokeWidth={isSelected ? 1.8 : isHovered || st.live ? 1.4 : 1}
                  />

                  <rect x="12" y="0" width={nodeW - 24} height="2.5" rx="1.25" fill={st.accent} opacity={isSelected || st.live || isHovered ? 0.95 : 0.45} />

                  <circle cx="14" cy="20" r="3.8" fill={st.live ? st.accent : "#475569"} />
                  <text x="23" y="24" fill="#f8fafc" fontSize="11.5" fontWeight="700" fontFamily="var(--font-sans)">
                    {st.title}
                  </text>

                  <text x="11" y="42" fill="#94a3b8" fontSize="10" fontFamily="var(--font-sans)">
                    {st.subtitle}
                  </text>

                  <text x="11" y="59" fill={st.accent} fontSize="9.2" fontFamily="var(--font-mono)">
                    {st.artifact}
                  </text>

                  <rect x="9" y="67" width={nodeW - 18} height="18" rx="9" fill={st.live ? st.accentBg : "rgba(255,255,255,0.04)"} />
                  <text
                    x={nodeW / 2}
                    y="79"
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
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-0.5 font-mono text-[10px] text-slate-300">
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
          <div className="rounded-xl border border-white/[0.07] bg-[#0e1422] p-4 lg:col-span-2">
            <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-300">
              Exactly What Happens at This Stage
            </h3>
            <ol className="mt-2.5 space-y-2 text-xs leading-relaxed text-slate-200">
              {activeStage.whatHappens.map((stepText, idx) => (
                <li key={idx} className="flex items-start gap-2.5">
                  <span
                    className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full font-mono text-[10px] font-bold"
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
            <div className="rounded-xl border border-white/[0.07] bg-[#0e1422] p-3.5">
              <h3 className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Models &amp; Tools</h3>
              <ul className="mt-1.5 space-y-1 text-xs text-slate-200" role="list">
                {activeStage.toolsAndModels.map((item) => (
                  <li key={item} className="font-mono text-[11px] text-blue-300">
                    • {item}
                  </li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.04] p-3.5">
              <h3 className="text-[10px] font-bold uppercase tracking-wider text-emerald-300">
                Security &amp; Guardrails
              </h3>
              <ul className="mt-1.5 space-y-1 text-[11px] text-slate-200" role="list">
                {activeStage.guardrails.map((g) => (
                  <li key={g}>✓ {g}</li>
                ))}
              </ul>
            </div>

            <div className="rounded-xl border border-white/[0.07] bg-[#0e1422] p-3.5">
              <h3 className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Stored Artifacts</h3>
              <div className="mt-1 font-mono text-[11px] text-amber-300">{activeStage.storedAt}</div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
