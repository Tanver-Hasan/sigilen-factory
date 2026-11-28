import React, { useEffect, useState } from "react";

/** Live counts shown on the diagram (all optional: a missing count shows no badge). */
export interface SystemMapCounts {
  queued?: number;
  implementing?: number;
  gateA?: number;
  gateB?: number;
  openPrs?: number;
  deploying?: number;
  needsYou?: number;
  waiting?: number;
  blocked?: number;
}

type Kind = "research" | "build" | "control" | "plain" | "owner";
type View = "journey" | "parts";

interface MapNode {
  id: string;
  title: string;
  subtitle: string;
  kind: Kind;
  x: number;
  y: number;
  w: number;
  h: number;
  summary: string;
  happens: string[];
  doneBy: string;
  ifWrong: string;
  switches?: string;
  count?: number;
  countLabel?: string;
}

interface Edge {
  from: string;
  to: string;
  mode: "down" | "right" | "left";
  dashed?: boolean;
}

const KIND: Record<Kind, { stroke: string; fill: string; text: string; label: string }> = {
  research: { stroke: "#fb923c", fill: "rgba(251,146,60,0.13)", text: "#fed7aa", label: "Research (read-only, strongest model)" },
  build: { stroke: "#2dd4bf", fill: "rgba(45,212,191,0.12)", text: "#99f6e4", label: "Build and verify" },
  control: { stroke: "#a78bfa", fill: "rgba(167,139,250,0.13)", text: "#ddd6fe", label: "Control (plain code)" },
  plain: { stroke: "#64748b", fill: "rgba(148,163,184,0.08)", text: "#e2e8f0", label: "Outside the factory" },
  owner: { stroke: "#fbbf24", fill: "rgba(251,191,36,0.12)", text: "#fde68a", label: "You" },
};

const MAIN_X = 380;
const MAIN_W = 240;
const SIDE_W = 260;
const H = 54;

function journeyNodes(c: SystemMapCounts): MapNode[] {
  const main = (id: string, row: number, rest: Omit<MapNode, "id" | "x" | "y" | "w" | "h">): MapNode => ({ id, x: MAIN_X, y: 20 + row * 84, w: MAIN_W, h: H, ...rest });
  const left = (id: string, row: number, rest: Omit<MapNode, "id" | "x" | "y" | "w" | "h">): MapNode => ({ id, x: 40, y: 20 + row * 84, w: SIDE_W, h: H, ...rest });
  const right = (id: string, y: number, rest: Omit<MapNode, "id" | "x" | "y" | "w" | "h">): MapNode => ({ id, x: 700, y, w: SIDE_W, h: H, ...rest });
  return [
    main("queue", 0, {
      title: "Queued issue",
      subtitle: "Ideas become epics and sub-issues",
      kind: "plain",
      summary: "Work enters as a GitHub issue under an epic. Your part is adding ideas; the factory decides the order.",
      happens: [
        "Issues are ordered by phase, priority and what they unblock.",
        "A free slot goes to started work first: by stage, then the issue with work already done, then the longest wait.",
        "The coordinator checks queued issues against the latest main for hidden dependencies before anyone claims them.",
      ],
      doneBy: "Scheduler and coordinator (plain code plus one read-only model run per batch)",
      ifWrong: "An issue that waits on other issues is held, and its open prerequisites are queued automatically.",
      count: c.queued,
      countLabel: "queued",
    }),
    left("map", 1, {
      title: "Project map",
      subtitle: "Cached knowledge, no tokens",
      kind: "research",
      summary: "What every research run starts from, so it does not explore the repository again.",
      happens: [
        "Built by plain code: the repository's rules, every package with its purpose and check commands, scripts, design documents and migrations.",
        "Plus the cross-cutting facts the research agent wrote once (each checked against the file it cites), refreshed every 14 days.",
        "Plus, per issue: recent commits on the same code, earlier issues there that went wrong, and which packages depend on it.",
        "Rebuilt only when main moves, and placed first in every research prompt so prompt caches can reuse it.",
      ],
      doneBy: "Plain code; one strong-model run every two weeks for the facts",
      ifWrong: "Stale references in the agent guides are reported as papercuts.",
      switches: "FACTORY_PROJECT_KNOWLEDGE, FACTORY_KNOWLEDGE_REFRESH_DAYS, FACTORY_PAST_WORK",
    }),
    main("brief", 1, {
      title: "Task brief",
      subtitle: "Criteria, files, tests, example",
      kind: "research",
      summary: "Before any code is written, a research agent writes the definition of done that the implementer and the reviewer both work from.",
      happens: [
        "Testable acceptance criteria, the tests to write first, the files and symbols to change, one existing file to follow, the check commands and what to split off.",
        "Plain code checks every path and symbol it names against the checkout.",
        "The brief is posted on the issue and travels with it through every later stage.",
        "One in five issues deliberately gets no brief, so the evals can show whether briefs raise the ship rate.",
      ],
      doneBy: "Research agent: Claude Fable 5.2, failing over only to another strong model",
      ifWrong: "If the run fails or the daily research budget is used up, the issue is built without a brief.",
      switches: "FACTORY_TASK_BRIEF, FACTORY_TASK_BRIEF_HOLDOUT_PCT, FACTORY_RESEARCH_MAX_PER_DAY",
    }),
    main("implement", 2, {
      title: "Implement",
      subtitle: "Tests first, then the code",
      kind: "build",
      summary: "A coding agent writes the change in an isolated worktree, in its own container.",
      happens: [
        "One failing test per acceptance criterion first, then the smallest change that makes them pass.",
        "Work is checkpointed every 5 minutes, locally and to GitHub, so a restart continues from it.",
        "The agent may answer: done, already on main, needs other work first, or needs a decision.",
      ],
      doneBy: "Implementer CLI chosen by results (a CLI with no record keeps its place; one that rarely ships goes last)",
      ifWrong: "A looping CLI is stopped and the issue moves to another CLI with the loop as a hint.",
      count: c.implementing,
      countLabel: "running",
    }),
    left("groundwork", 2, {
      title: "Missing groundwork",
      subtitle: "Other work must land first",
      kind: "control",
      summary: "When the agent finds the issue cannot be built yet, the factory builds what is missing instead of asking you.",
      happens: [
        "Issues it names as prerequisites are recorded as Depends on, and queued if nothing would start them.",
        "Missing work with no issue yet is opened as new issues under the same epic.",
        "The issue waits and resumes by itself when its prerequisites are closed.",
        "Dependency cycles are detected and reported, since they never resolve by themselves.",
      ],
      doneBy: "Plain code",
      ifWrong: "Prerequisites that are blocked, deferred, parked or waiting on you are left alone.",
      switches: "FACTORY_AUTO_QUEUE_PREREQUISITES",
      count: c.waiting,
      countLabel: "waiting",
    }),
    main("gateA", 3, {
      title: "Gate A",
      subtitle: "Checks, lint, tests, Semgrep",
      kind: "build",
      summary: "The repository's own checks, run with no model. Nothing reaches review until they pass.",
      happens: [
        "Typecheck, lint, format, scoped tests with a flake check, Semgrep rules, secret and supply-chain scans.",
        "Formatting and lint failures are fixed by the repo's own command first, with no agent.",
        "A fixer agent gets the failing output, where to look, and how that kind of failure is fixed here.",
      ],
      doneBy: "Plain code; a fixer CLI only when a check fails",
      ifWrong: "Three fix attempts, then the issue stops and goes to the research agent.",
      count: c.gateA,
      countLabel: "running",
    }),
    left("reach", 3, {
      title: "Not this change's fault",
      subtitle: "Failure outside its reach",
      kind: "control",
      summary: "A check can fail in code the change never touched and could not affect. That no longer blocks the issue.",
      happens: [
        "From the workspace manifests, a change can reach the packages it edits and everything that depends on them.",
        "When every error is outside that reach, no fixer runs and no retry is spent.",
        "One top-priority Main is broken issue is opened or reused, and this issue waits for it.",
      ],
      doneBy: "Plain code",
      ifWrong: "Changes to root configuration (lock file, tsconfig) are never excused: they can affect anything.",
      switches: "FACTORY_GATE_A_REACH",
    }),
    main("gateB", 4, {
      title: "Gate B",
      subtitle: "Independent review",
      kind: "build",
      summary: "A different CLI reviews the exact change against the brief's criteria and the project rules.",
      happens: [
        "Deterministic pre-checks first: wiring, UI coverage, tests first.",
        "Optional evidence: the app started and exercised, screenshots, and your holdout scenarios (never shown to coding agents).",
        "A rejection is planned by a read-only reviewer before the fixer touches the code.",
        "Security-sensitive paths get a multi-model review; any blocker blocks.",
      ],
      doneBy: "Verifier CLI, different from the implementer where one is available",
      ifWrong: "After its review cycles the issue stops and goes to the research agent.",
      count: c.gateB,
      countLabel: "running",
    }),
    main("pr", 5, {
      title: "PR Pilot",
      subtitle: "CI, reviews, conflicts, merge",
      kind: "build",
      summary: "One durable run per pull request keeps it moving until it is merged or closed.",
      happens: [
        "CI failures are diagnosed first: runner trouble and cancelled runs are re-run, failures that also happen on main are not charged to the change.",
        "Review findings are fixed and threads resolved; every fix passes Gate A and Gate B again.",
        "Merges when the merge policy allows it.",
      ],
      doneBy: "PR Pilot workflow; fixer and verifier CLIs when needed",
      ifWrong: "A pull request that keeps failing the same way stops and goes to the research agent.",
      count: c.openPrs,
      countLabel: "open",
    }),
    main("deploy", 6, {
      title: "Merge and deploy",
      subtitle: "Canary, live checks, learn",
      kind: "plain",
      summary: "The repository's own deploy workflows run; the factory follows them and learns from the result.",
      happens: [
        "Transient deploy failures are re-run; real ones open a top-priority fix issue.",
        "Canary probes and after-deploy checks confirm the change on the live system.",
        "Every outcome becomes an eval record; lessons and rule proposals follow.",
      ],
      doneBy: "GitHub Actions; after-merge workflow",
      ifWrong: "A failed deploy is fixed first, ahead of other work.",
      count: c.deploying,
      countLabel: "deploying",
    }),
    right("stopped", 286, {
      title: "Stopped",
      subtitle: "Blocked, or an agent has a question",
      kind: "control",
      summary: "An issue stops when its budget is used up, it loops, or an agent asks for a decision.",
      happens: [
        "The work so far is saved as a checkpoint.",
        "The reason is recorded and classified: the factory's fault, the code's, or a real decision.",
        "Nothing is forwarded to you yet.",
      ],
      doneBy: "Plain code",
      ifWrong: "The same failure twice, or eight failures in total, ends automatic retries.",
      count: c.blocked,
      countLabel: "stopped",
    }),
    right("unblock", 380, {
      title: "Research agent",
      subtitle: "Diagnose, then one next step",
      kind: "research",
      summary: "Before anything reaches you, a research agent reads the evidence and the code and chooses the next step.",
      happens: [
        "Retry with a plan, re-run CI, wait for other issues, or report a problem with the factory itself.",
        "A question for you is answered from the repository when its code and conventions settle it.",
        "Plain code has the last word: low confidence, evidence that does not exist, or a security block goes to you instead.",
        "Each stop is researched once, and an issue is moved on automatically at most twice.",
      ],
      doneBy: "Research agent: Claude Fable 5.2",
      ifWrong: "Cryptography, new dependencies, secrets and production infrastructure always stay your decision.",
      switches: "FACTORY_UNBLOCK_RESEARCH, FACTORY_UNBLOCK_RESEARCH_MAX",
    }),
    right("you", 474, {
      title: "Needs you",
      subtitle: "One question, with a recommendation",
      kind: "owner",
      summary: "Only what the repository cannot answer reaches you, with the research agent's diagnosis and recommendation attached.",
      happens: [
        "The question, the options and what the research agent would choose.",
        "Approve, defer, park or close from Mission Control, or reply on the issue.",
        "Your instructions become the retry plan and a lesson for later issues.",
      ],
      doneBy: "You",
      ifWrong: "Reminders after 1 and 3 days, an alert after 7.",
      count: c.needsYou,
      countLabel: "waiting",
    }),
  ];
}

const JOURNEY_EDGES: Edge[] = [
  { from: "queue", to: "brief", mode: "down" },
  { from: "map", to: "brief", mode: "right" },
  { from: "brief", to: "implement", mode: "down" },
  { from: "implement", to: "gateA", mode: "down" },
  { from: "gateA", to: "gateB", mode: "down" },
  { from: "gateB", to: "pr", mode: "down" },
  { from: "pr", to: "deploy", mode: "down" },
  { from: "implement", to: "groundwork", mode: "left", dashed: true },
  { from: "gateA", to: "reach", mode: "left", dashed: true },
  { from: "gateA", to: "stopped", mode: "right", dashed: true },
  { from: "gateB", to: "stopped", mode: "right", dashed: true },
  { from: "stopped", to: "unblock", mode: "down" },
  { from: "unblock", to: "you", mode: "down", dashed: true },
];
const JOURNEY_ORDER = ["queue", "map", "brief", "implement", "groundwork", "gateA", "reach", "gateB", "stopped", "unblock", "you", "pr", "deploy"];

function partsNodes(): MapNode[] {
  const box = (id: string, x: number, y: number, w: number, rest: Omit<MapNode, "id" | "x" | "y" | "w" | "h">): MapNode => ({ id, x, y, w, h: H, ...rest });
  return [
    box("github", 40, 20, 290, { title: "GitHub", subtitle: "Issues, labels, webhooks", kind: "plain", summary: "The system of record: issues, pull requests, CI and deploys live on GitHub.", happens: ["A queued label or a webhook starts work at once.", "CI results, reviews and pushes wake the pull request's run.", "Every factory comment carries a marker, so yours are never confused with them."], doneBy: "GitHub", ifWrong: "Reads retry with backoff; a polling pass every minute catches missed webhooks." }),
    box("mission", 355, 20, 290, { title: "Mission Control", subtitle: "This screen", kind: "owner", summary: "Where you see the factory and answer the few things that reach you.", happens: ["Needs you, Blocked, Evals, Rules and this design view.", "Approve, defer, park, close or retry, one at a time or in bulk.", "Research & Plan turns an idea into an epic and sub-issues."], doneBy: "You", ifWrong: "Nothing waits on this screen being open." }),
    box("timers", 670, 20, 290, { title: "Timers", subtitle: "A pass every 10 minutes", kind: "control", summary: "Scheduled passes keep everything moving without anyone watching.", happens: ["Factory pass: finish started work, tend waiting issues, start the research sweep, claim new work.", "Coordinator, reconciliation, rule learning, backups, credential checks.", "Stuck-stage alerts and a daily digest."], doneBy: "Plain code", ifWrong: "A watchdog alerts when passes claim nothing or the same error repeats." }),
    box("scheduler", 40, 190, 290, { title: "Scheduler", subtitle: "Queue, slots, routing", kind: "control", summary: "Decides what runs next and on which CLI.", happens: ["Started work first; then by phase, priority and what an issue unblocks.", "CLI chosen by results, with a floor for one that rarely ships.", "A work-in-progress limit so open pull requests are finished before more pile up."], doneBy: "Plain code", ifWrong: "With no healthy CLI it claims nothing instead of starting and pausing work." }),
    box("durable", 355, 190, 290, { title: "Durable workflows", subtitle: "Postgres, resumes steps", kind: "control", summary: "Every long flow is a stored sequence of steps, so a restart continues where it was.", happens: ["Issue pipeline, PR Pilot, after merge and owner decision.", "A finished step never runs again; an interrupted one is delivered again.", "Stale leases and leftover containers are cleared before the engine starts."], doneBy: "Workflow engine on a local Postgres", ifWrong: "If the engine cannot start, pipelines run directly and it keeps retrying." }),
    box("state", 670, 190, 290, { title: "State store", subtitle: "SQLite, leases, events", kind: "control", summary: "What the factory knows: one row per issue, an event log, leases and eval records.", happens: ["Transactional writes; state files are replaced atomically.", "A lease per issue so it is never worked twice.", "Daily backups, verified weekly."], doneBy: "Plain code on your machine", ifWrong: "An unreadable file is kept for recovery, never silently replaced." }),
    box("research", 40, 360, 215, { title: "Research", subtitle: "Read-only, strongest model", kind: "research", summary: "Agents that read and advise but never edit: task briefs, unblock research, curated knowledge.", happens: ["Start from the cached project map.", "Their claims are checked by plain code before they are used.", "Counted against a daily budget."], doneBy: "Claude Fable 5.2", ifWrong: "No strong model available means no research run; work carries on without it." }),
    box("implementer", 275, 360, 215, { title: "Implementer", subtitle: "Writes the code", kind: "build", summary: "The coding agent, one container per run with no capabilities and no GitHub token.", happens: ["Works in an isolated worktree.", "Checkpointed every 5 minutes.", "Optionally survives a factory restart."], doneBy: "Claude Code, Cursor, Antigravity or Devin", ifWrong: "Rate limits pause the CLI and work moves to another." }),
    box("gateA", 510, 360, 215, { title: "Gate A", subtitle: "Checks, no model", kind: "build", summary: "The repository's own checks in a sandbox.", happens: ["Typecheck, lint, tests, Semgrep, scans.", "Mechanical fixes before any agent.", "Failures outside the change's reach do not block it."], doneBy: "Plain code", ifWrong: "Infrastructure failures requeue the issue instead of blocking it." }),
    box("gateB", 745, 360, 215, { title: "Gate B", subtitle: "A second CLI reviews", kind: "build", summary: "Independent review of the exact change, sealed to its content.", happens: ["Reviews against the brief's criteria.", "Findings citing files that do not exist are dropped, never security ones.", "A pass is reused, not repeated, for the same code."], doneBy: "Verifier CLI", ifWrong: "A malformed verdict goes to the next verifier." }),
    box("pullrequest", 200, 530, 270, { title: "Pull request", subtitle: "CI, reviews, merge", kind: "plain", summary: "Only the orchestrator pushes, and only to factory branches.", happens: ["Draft opens after Gate A so CI runs while Gate B reviews.", "Evidence listed on the pull request.", "Merged by policy."], doneBy: "GitHub and PR Pilot", ifWrong: "Never merges with open threads or a pending owner decision." }),
    box("shipped", 530, 530, 270, { title: "Deploy", subtitle: "Canary, live checks", kind: "plain", summary: "The repository's deploy workflows, followed to the end.", happens: ["Canary, soak, promote or roll back.", "After-deploy criteria measured on the live system.", "Outcome recorded for the evals."], doneBy: "GitHub Actions", ifWrong: "A failed deploy opens a top-priority fix issue." }),
  ];
}
const PARTS_EDGES: Edge[] = [
  { from: "github", to: "scheduler", mode: "down" },
  { from: "mission", to: "durable", mode: "down" },
  { from: "timers", to: "state", mode: "down" },
  { from: "scheduler", to: "research", mode: "down" },
  { from: "durable", to: "implementer", mode: "down" },
  { from: "durable", to: "gateA", mode: "down" },
  { from: "state", to: "gateB", mode: "down" },
  { from: "implementer", to: "pullrequest", mode: "down" },
  { from: "gateB", to: "shipped", mode: "down" },
  { from: "pullrequest", to: "shipped", mode: "right" },
];
const PARTS_BANDS = [
  { y: 172, label: "Factory server (one process, on your machine)" },
  { y: 342, label: "Workers (one container per agent run)" },
];

function edgePoints(a: MapNode, b: MapNode, mode: Edge["mode"]) {
  if (mode === "down") return { x1: a.x + a.w / 2, y1: a.y + a.h, x2: b.x + b.w / 2, y2: b.y - 5 };
  if (mode === "right") return { x1: a.x + a.w, y1: a.y + a.h / 2, x2: b.x - 5, y2: b.y + b.h / 2 };
  return { x1: a.x, y1: a.y + a.h / 2, x2: b.x + b.w + 5, y2: b.y + b.h / 2 };
}

export function SdlcSystemMap({ counts = {} }: { counts?: SystemMapCounts }) {
  const [view, setView] = useState<View>("journey");
  const [selected, setSelected] = useState<string>("brief");
  const [playing, setPlaying] = useState(false);

  const nodes = view === "journey" ? journeyNodes(counts) : partsNodes();
  const edges = view === "journey" ? JOURNEY_EDGES : PARTS_EDGES;
  const order = view === "journey" ? JOURNEY_ORDER : nodes.map((n) => n.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const active = byId.get(selected) ?? nodes[0];
  const index = Math.max(0, order.indexOf(active.id));
  const height = view === "journey" ? 598 : 604;

  const step = (delta: number) => setSelected(order[(index + delta + order.length) % order.length]);
  const switchView = (next: View) => {
    setPlaying(false);
    setView(next);
    setSelected(next === "journey" ? "queue" : "github");
  };

  // "Play" walks the diagram one box at a time and stops at the end.
  useEffect(() => {
    if (!playing) return undefined;
    const timer = window.setTimeout(() => {
      if (index >= order.length - 1) setPlaying(false);
      else setSelected(order[index + 1]);
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [playing, index, order]);

  return (
    <section aria-label="How the factory works" className="panel-surface squircle mb-4 rounded-2xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-white">How the factory works</h2>
          <p className="mt-0.5 text-xs text-slate-400">
            {view === "journey" ? "One issue from the queue to production, including what happens when it gets stuck." : "The parts, all on your machine: one server process decides, throwaway containers do the work."} Click any box.
          </p>
        </div>
        <div className="flex items-center gap-1 rounded-lg border border-white/[0.08] bg-white/[0.03] p-0.5" role="tablist" aria-label="Diagram">
          {([["journey", "Follow an issue"], ["parts", "What it is made of"]] as Array<[View, string]>).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => switchView(id)} className={`rounded-md px-3 py-1.5 text-xs font-medium transition ${view === id ? "bg-cyan-500/20 text-cyan-100" : "text-slate-400 hover:text-slate-200"}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[1.55fr_1fr]">
        <div className="overflow-x-auto rounded-xl border border-white/[0.06] bg-[#0b101b] p-2">
          <svg viewBox={`0 0 1000 ${height}`} className="h-auto w-full min-w-[720px]" role="img" aria-label={view === "journey" ? "Flow of one issue through the factory" : "Parts of the factory"}>
            <defs>
              <marker id="sysmap-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M2 1L8 5L2 9" fill="none" stroke="context-stroke" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
              </marker>
            </defs>
            {view === "parts" &&
              PARTS_BANDS.map((band) => (
                <g key={band.label}>
                  <rect x="20" y={band.y} width="960" height="92" rx="12" fill="none" stroke="#334155" strokeDasharray="5 5" />
                  <text x="34" y={band.y - 6} fill="#94a3b8" fontSize="11" fontWeight="600">
                    {band.label}
                  </text>
                </g>
              ))}
            {edges.map((e) => {
              const a = byId.get(e.from);
              const b = byId.get(e.to);
              if (!a || !b) return null;
              const p = edgePoints(a, b, e.mode);
              const lit = active.id === e.from || active.id === e.to;
              return <line key={`${e.from}-${e.to}`} x1={p.x1} y1={p.y1} x2={p.x2} y2={p.y2} stroke={lit ? "#38bdf8" : "#475569"} strokeWidth={lit ? 2.2 : 1.4} strokeDasharray={e.dashed ? "6 5" : undefined} markerEnd="url(#sysmap-arrow)" />;
            })}
            {nodes.map((n) => {
              const k = KIND[n.kind];
              const isActive = n.id === active.id;
              const showCount = typeof n.count === "number" && n.count > 0;
              return (
                <g key={n.id} role="button" tabIndex={0} aria-label={`${n.title}: ${n.subtitle}`} aria-pressed={isActive} className="cursor-pointer outline-none" onClick={() => { setPlaying(false); setSelected(n.id); }} onKeyDown={(ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); setPlaying(false); setSelected(n.id); } }}>
                  <rect x={n.x} y={n.y} width={n.w} height={n.h} rx="10" fill={k.fill} stroke={isActive ? "#f8fafc" : k.stroke} strokeWidth={isActive ? 2.2 : 1.1} />
                  <text x={n.x + n.w / 2} y={n.y + 22} textAnchor="middle" fill={k.text} fontSize="14" fontWeight="600">
                    {n.title}
                  </text>
                  <text x={n.x + n.w / 2} y={n.y + 40} textAnchor="middle" fill="#94a3b8" fontSize="11.5">
                    {n.subtitle}
                  </text>
                  {showCount && (
                    <g>
                      <rect x={n.x + n.w - 34} y={n.y - 9} width="40" height="18" rx="9" fill="#0b101b" stroke={k.stroke} />
                      <text x={n.x + n.w - 14} y={n.y + 4} textAnchor="middle" fill={k.text} fontSize="11" fontWeight="700">
                        {n.count}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </svg>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 px-2 pb-1 text-[11px] text-slate-400">
            {(["research", "build", "control", "owner", "plain"] as Kind[]).map((kind) => (
              <span key={kind} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true" className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: KIND[kind].fill, border: `1px solid ${KIND[kind].stroke}` }} />
                {KIND[kind].label}
              </span>
            ))}
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="inline-block w-5 border-t border-dashed border-slate-400" />
              Only when something goes wrong
            </span>
          </div>
        </div>

        <div className="flex flex-col rounded-xl border border-white/[0.07] bg-surface-1 p-4" aria-live="polite">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: KIND[active.kind].stroke }}>
                {KIND[active.kind].label}
              </div>
              <h3 className="mt-0.5 text-base font-semibold text-white">{active.title}</h3>
            </div>
            {typeof active.count === "number" && (
              <span className="whitespace-nowrap rounded-full bg-white/[0.05] px-2 py-0.5 font-mono text-[11px] text-slate-200">
                {active.count} {active.countLabel}
              </span>
            )}
          </div>
          <p className="mt-2 text-sm leading-relaxed text-slate-200">{active.summary}</p>
          <h4 className="mt-3 text-[11px] font-bold uppercase tracking-wider text-slate-400">What happens</h4>
          <ul className="mt-1.5 space-y-1.5 text-xs leading-relaxed text-slate-300" role="list">
            {active.happens.map((line) => (
              <li key={line} className="flex gap-2">
                <span aria-hidden="true" className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-slate-500" />
                <span>{line}</span>
              </li>
            ))}
          </ul>
          <dl className="mt-3 space-y-2 text-xs">
            <div>
              <dt className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Done by</dt>
              <dd className="mt-0.5 text-slate-200">{active.doneBy}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-bold uppercase tracking-wider text-slate-400">If it goes wrong</dt>
              <dd className="mt-0.5 text-slate-200">{active.ifWrong}</dd>
            </div>
            {active.switches && (
              <div>
                <dt className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Settings</dt>
                <dd className="mt-0.5 break-words font-mono text-[11px] text-amber-300">{active.switches}</dd>
              </div>
            )}
          </dl>
          <div className="mt-auto flex items-center justify-between gap-2 pt-4">
            <span className="font-mono text-[11px] text-slate-500">
              {index + 1} of {order.length}
            </span>
            <div className="flex items-center gap-1.5">
              <button type="button" className="btn" onClick={() => { setPlaying(false); step(-1); }} aria-label="Previous step">
                Back
              </button>
              <button type="button" className="btn" onClick={() => setPlaying((p) => !p)} aria-pressed={playing}>
                {playing ? "Pause" : "Play"}
              </button>
              <button type="button" className="btn" onClick={() => { setPlaying(false); step(1); }} aria-label="Next step">
                Next
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
