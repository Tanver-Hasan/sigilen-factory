import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import { flushSync } from "react-dom";
import { DurableRuns } from "./components/DurableRuns";
import { ConversationList } from "./components/ConversationList";
import { CoordinatorBar } from "./components/CoordinatorBar";
import { DecisionBar, type LinkedIssue } from "./components/DecisionBar";
import { BlockedView } from "./components/BlockedView";
import { PipelineHealth } from "./components/PipelineHealth";
import { ResearchQueue } from "./components/ResearchQueue";
import { PauseControl } from "./components/PauseControl";
import { InboxView } from "./components/InboxView";
import { RulesView } from "./components/RulesView";
import { EvalQualityPanel } from "./components/EvalQualityPanel";
import { PlanDraftEditor } from "./components/PlanDraftEditor";
import { LeadTimePanel } from "./components/LeadTimePanel";
import {
  Activity,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  ExternalLink,
  GitBranch,
  Layers,
  Menu,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Ban,
  Sparkles,
  Terminal,
  Trash2,
  Workflow,
  Wrench,
  BookCheck,
  X,
} from "lucide-react";
import { SdlcLiveDiagram } from "./components/SdlcLiveDiagram";
import { SdlcSystemMap } from "./components/SdlcSystemMap";
import { PlannerSlackChat, type PlannerLiveStream } from "./components/PlannerSlackChat";
import { ReadableDetails } from "./components/ReadableDetails";
import { SecurityCenterView } from "./components/SecurityCenterView";
import { getModelContextWindow } from "./components/model-meta";

type ViewId = "overview" | "backlog" | "agents" | "planner" | "sdlc" | "security" | "subscriptions" | "shell" | "capabilities" | "rules" | "inbox" | "blocked" | "health" | "research";

interface EpicSummary {
  number: number;
  title: string;
  url: string;
  labels: string[];
  progress: { total: number; completed: number; percentCompleted: number };
}

interface BacklogItem {
  number: number;
  title: string;
  tier: string;
  labels: string[];
  unblocks?: number;
}

interface SkippedItem {
  number: number;
  title: string;
  reason: string;
  openDeps: number[];
  conflictingAreas?: string[];
}

interface PipelineCheck {
  name: string;
  status: "pending" | "running" | "passed" | "failed";
  durationMs: number | null;
}

interface LivePipeline {
  key: string;
  repo: string;
  issueNumber: number;
  title: string;
  tier: string;
  phase:
    | "implementing"
    | "gate_a"
    | "bugbot"
    | "gate_b"
    | "creating_pr"
    | "pr_review"
    | "pr_gate_b"
    | "deploying"
    | "monitoring_deploy"
    | "deployed"
    | "awaiting_deploy";
  currentStep: string;
  activeDriver?: string | null;
  activeModel?: string | null;
  rulesLoaded?: number;
  semgrepRules?: number;
  semgrepFindings?: number;
  semgrepFired?: string[];
  rulesChecked?: boolean;
  rulesCited?: string[];
  activeRole?: string | null;
  securityElevated?: boolean;
  prFixTriggered?: boolean;
  reworkNote?: string | null;
  gateBSummary?: string | null;
  gateBDefects?: Array<{ severity: string; file?: string; issue: string }>;
  startedAt: string;
  updatedAt: string;
  checks: PipelineCheck[];
}

interface TrackedItem {
  repo: string;
  issueNumber: number;
  title: string;
  stage: string;
  reason?: string | null;
  branch?: string;
  prNumber?: number | null;
  prUrl?: string | null;
  lastDriver?: string | null;
  lastModel?: string | null;
  updatedAt?: string;
  deferred?: boolean;
  /** Set by /api/status: an agent or pipeline is actually working on this item right now. */
  running?: boolean;
}

/** Active stages shown as "waiting to resume" when nothing is running for them (no agent, no pipeline). */
const ACTIVE_STAGES = ["implementing", "gate_a", "gate_a_passed", "gate_b", "gate_b_rework"];
function displayStage(it: { stage: string; running?: boolean }): string {
  return ACTIVE_STAGES.includes(it.stage) && it.running === false ? "waiting to resume" : it.stage.replaceAll("_", " ");
}

/** /api/overview: the same counts for the sidebar, nav badges and Build. */
interface OverviewEntry {
  issue: number;
  title: string;
  stage: string;
}
interface Overview {
  running: number;
  waitingToResume: OverviewEntry[];
  approved: OverviewEntry[];
  blocked: number;
  completed: number;
  needsYou: { total: number; decisions: number; ready: number; other: number };
}

interface SubagentEntry {
  id: string;
  parentWorkerId: string;
  driver: string;
  toolName: string;
  role: string;
  description: string;
  status: string;
  startedAt: string;
  completedAt: string | null;
}

interface WorkerActivity {
  ts: string;
  kind: "thinking" | "text" | "tool" | "subagent";
  text: string;
  detail?: string;
}

interface LiveWorker {
  id: string;
  driver: string;
  model: string;
  role: string;
  readOnly: boolean;
  issueNumber?: number | null;
  repo?: string | null;
  startedAt: string;
  status: string;
  currentAction: string;
  subagents: SubagentEntry[];
  activity?: WorkerActivity[];
}

interface StatusPayload {
  executionMode: string;
  rulesPending?: number;
  inboxCount?: number;
  coordinator?: { running?: boolean; checked?: number; waiting?: number; needDecision?: number; lastRun?: { at: string; checked: number; declared: number; created: number; decisions: number; duplicates?: number; error?: string } | null } | null;
  rules?: { projectRules: number; semgrepRules: number; pending: number; approved: number } | null;
  wip?: { limit: number; repo?: string; open: Array<{ issue: number; pr: number | null; stage: string; title: string }> };
  mergePolicy: string;
  focus?: { repo: string; epic: number | null; focusIssues: number[] };
  cron?: { enabled: boolean; direct: boolean; schedule: string; repo: string; epic: string };
  activeRun?: { id?: string; kind: string; repo: string; epic: number | null; driver?: string; startedAt: string } | null;
  activeRuns?: Array<{ id: string; kind: string; repo: string; epic: number | null; driver?: string; startedAt: string }>;
  concurrency?: number;
  drivers?: { implementer: string; verifier: string };
  models?: Record<string, { high: string; standard: string; fast: string }>;
  skills?: Array<{ name: string; description: string; source: string }>;
  mcp?: Array<{ name: string; url: string; status: string; auth: string; login?: string; mode?: string; detail?: string; tools?: string[]; expiresAt?: string | null; region?: string }>;
  liveAgents?: { workers: LiveWorker[]; pipelines?: LivePipeline[]; recentSubagents: SubagentEntry[] };
  driverHealth?: Record<
    string,
    { status: string; model?: string; durationMs?: number; checkedAt?: string; detail?: string }
  >;
  cooldowns?: Record<string, { until: string; reason: string }>;
  items?: TrackedItem[];
}

interface CompletedItem {
  number: number;
  title: string;
  url: string;
  labels: string[];
}

interface PlanPayload {
  repo: string;
  concurrency?: number;
  epic: { number: number; title: string; progress: { total: number; completed: number; percentCompleted: number } } | null;
  eligible: BacklogItem[];
  skipped: SkippedItem[];
  completed?: CompletedItem[];
  closedCount: number;
}

interface LogEntry {
  ts: string;
  level: string;
  event: string;
  [key: string]: unknown;
}

interface ShellMessage {
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
  driver?: string;
}

const REPOS = ["Sigilen", "sigilen-agentd", "sigilen-playground", "sigilen-www"];

function cleanReadableText(raw: unknown, maxLen = 320): string {
  const str = String(raw ?? "")
    .replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/query=\s*[\s\S]*?(?=\s+-f\s|\s+-F\s|\s+->\s+exit)/g, "query=<graphql>")
    .replace(/\\r\\n|\\n|\r\n|\n/g, " · ")
    .replace(/\s+/g, " ")
    .trim();
  // Deduplicate repeated identical segments separated by " · " or " | "
  const parts = str.split(/\s+[·|]\s+/).filter(Boolean);
  const unique: string[] = [];
  for (const p of parts) {
    if (unique[unique.length - 1] !== p) unique.push(p);
  }
  const out = unique.join(" · ");
  return out.length > maxLen ? `${out.slice(0, maxLen - 1)}…` : out;
}

function formatDurationShort(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function formatLogSummary(entry: LogEntry): { badges: string[]; message: string } {
  const badges: string[] = [];
  if (entry.issue !== undefined && entry.issue !== null) badges.push(`#${entry.issue}`);
  if (entry.pr !== undefined && entry.pr !== null) badges.push(`PR #${entry.pr}`);
  if (entry.driver) {
    badges.push(`${entry.driver}${entry.model ? `/${entry.model}` : ""}`);
  }
  if (entry.role) badges.push(String(entry.role));
  if (entry.durationMs !== undefined) badges.push(formatDurationShort(entry.durationMs));

  const ev = String(entry.event || "");
  if (ev === "worker_tool") {
    return { badges, message: `⚙ ${entry.tool || "tool"}${entry.target ? ` — ${cleanReadableText(entry.target, 220)}` : ""}` };
  }
  if (ev === "worker_tool_done") {
    return { badges, message: `✓ ${entry.tool || "tool"}${entry.output ? ` → ${cleanReadableText(entry.output, 220)}` : ""}` };
  }
  if (ev === "worker_thinking") {
    return { badges, message: `💭 ${cleanReadableText(entry.text, 560)}` };
  }
  if (ev === "worker_text") {
    return { badges, message: `💬 ${cleanReadableText(entry.text, 560)}` };
  }
  if (ev === "worker_result") {
    return { badges, message: `📋 ${cleanReadableText(entry.text, 560)}` };
  }
  if (ev === "gate_a_check_start") {
    return { badges, message: `Running Gate A check: ${entry.check}` };
  }
  if (ev === "gate_a_check_done") {
    return { badges, message: `${entry.passed ? "✓ Passed" : "✕ Failed"} Gate A check: ${entry.check}` };
  }
  if (ev === "gate_b_rejected_rework") {
    return { badges, message: `Cycle ${entry.cycle}: ${entry.defects} defect(s) — ${cleanReadableText(entry.summary, 240)}` };
  }
  if (entry.error) {
    return { badges, message: cleanReadableText(entry.error, 340) };
  }

  const ignored = new Set(["ts", "level", "event", "service", "repo", "issue", "pr", "driver", "model", "role", "durationMs", "workerId"]);
  const kv = Object.entries(entry)
    .filter(([k, v]) => !ignored.has(k) && v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : cleanReadableText(v, 160)}`);
  return { badges, message: kv.join(" · ") };
}

function formatCooldownRemaining(until: string): string {
  const ms = Date.parse(until) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "expired";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  return rem === 0 ? `${hours}h left` : `${hours}h ${rem}m left`;
}

/** How long an agent has been running, e.g. "3m 12s". */
function formatElapsed(startedAt: unknown) {
  const ms = Date.now() - Date.parse(String(startedAt || ""));
  if (!Number.isFinite(ms) || ms < 0) return "";
  const sec = Math.floor(ms / 1000);
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m ${sec % 60}s` : `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** Log timestamps in the viewer's local time (the raw ISO strings are UTC). */
function formatLocalTime(ts: unknown) {
  const parsed = Date.parse(String(ts || ""));
  return Number.isFinite(parsed)
    ? new Date(parsed).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    : "";
}

function stageBadgeClass(stage: string) {
  switch (stage) {
    case "pr_open":
    case "auto_merged":
    case "approved":
    case "completed":
    case "connected":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/35";
    case "implementing":
    case "queued":
    case "running":
    case "standard":
      return "bg-blue-500/15 text-blue-300 border-blue-500/35";
    case "needs_owner_approval":
    case "ready_for_review":
    case "unconfigured":
    case "saved":
      return "bg-amber-500/15 text-amber-300 border-amber-500/35";
    case "blocked":
    case "failed":
    case "auth_error":
    case "high":
      return "bg-rose-500/15 text-rose-300 border-rose-500/35";
    default:
      return "bg-slate-500/15 text-slate-300 border-slate-500/35";
  }
}

function McpLoginPrompt({
  items,
  busy,
  onSignIn,
}: {
  items: Array<{ name: string }>;
  busy: string | null;
  onSignIn: (name: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label="MCP sign-in" className="rounded-2xl border border-amber-400/40 bg-[#1a1408] p-3 shadow-[0_12px_40px_rgba(0,0,0,0.35)]">
      <div className="text-[11px] font-bold uppercase tracking-wider text-amber-200">MCP login expired</div>
      <ul className="mt-2 flex flex-col gap-2" role="list">
        {items.map((item) => {
          const label = item.name === "aws-mcp" ? "AWS" : "Cloudflare";
          return (
            <li key={item.name} className="rounded-xl border border-white/10 bg-black/25 p-2.5">
              <div className="text-xs font-semibold text-white">{label}</div>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-300">
                {label} login expired. Sign in to keep using it for troubleshooting.
              </p>
              <button
                type="button"
                disabled={busy === item.name}
                className="mt-2 rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-1.5 text-[11px] font-semibold text-amber-100 disabled:opacity-50"
                onClick={() => onSignIn(item.name)}
              >
                {busy === item.name ? "Opening sign-in…" : `Sign in with ${label}`}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function App() {
  const [view, setView] = useState<ViewId>("backlog");
  const [mobileControlsOpen, setMobileControlsOpen] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [repo, setRepo] = useState("Sigilen");
  const [epic, setEpic] = useState("541");
  const [epics, setEpics] = useState<EpicSummary[]>([]);
  const [plan, setPlan] = useState<PlanPayload | null>(null);
  const [overview, setOverview] = useState<Overview | null>(null);
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logFilter, setLogFilter] = useState<"all" | "info" | "warn" | "error">("all");
  const [logIssueFilter, setLogIssueFilter] = useState<string>("all");
  const [pipelineStreamLogs, setPipelineStreamLogs] = useState<LogEntry[]>([]);
  const [selectedPipelineKey, setSelectedPipelineKey] = useState<string | null>(null);
  const [runDriver, setRunDriver] = useState<string>("auto");
  const [autoScroll, setAutoScroll] = useState(true);
  const [pipelineFollow, setPipelineFollow] = useState(true);
  const [shellMessages, setShellMessages] = useState<ShellMessage[]>([]);
  const [shellInput, setShellInput] = useState("");
  const [shellDriver, setShellDriver] = useState("auto");
  const [shellTargetIssue, setShellTargetIssue] = useState<string>("");
  const [shellBusy, setShellBusy] = useState(false);
  const [approvalNotes, setApprovalNotes] = useState<Record<number, string>>({});
  const [approvingIssue, setApprovingIssue] = useState<number | null>(null);
  const [mergeDraft, setMergeDraft] = useState<{ issue: number; reason: string; busy?: boolean } | null>(null);
  const [dialog, setDialog] = useState<{
    title: string;
    message?: string;
    input?: string;
    confirmLabel?: string;
    danger?: boolean;
    resolve: (value: string | boolean | null) => void;
  } | null>(null);
  const closeDialog = (value: string | boolean | null) => {
    dialog?.resolve(value);
    setDialog(null);
  };
  const confirmDialog = (title: string, opts: { message?: string; confirmLabel?: string; danger?: boolean } = {}) =>
    new Promise<boolean>((resolve) => setDialog({ title, ...opts, resolve: (v) => resolve(v === true) }));
  const promptDialog = (title: string, initial: string, opts: { message?: string; confirmLabel?: string } = {}) =>
    new Promise<string | null>((resolve) => setDialog({ title, input: initial, ...opts, resolve: (v) => resolve(typeof v === "string" ? v : null) }));
  const [probingDrivers, setProbingDrivers] = useState(false);
  const [oauthSessions, setOauthSessions] = useState<
    Record<
      string,
      {
        driver: string;
        status: string;
        authUrl: string | null;
        needsCode: boolean;
        startedAt: string;
        completedAt: string | null;
        error: string | null;
        hint: string;
      }
    >
  >({});
  const [oauthStarting, setOauthStarting] = useState<string | null>(null);
  const [oauthCodeInputs, setOauthCodeInputs] = useState<Record<string, string>>({});
  const [oauthSubmitting, setOauthSubmitting] = useState<string | null>(null);
  const [clearingCooldown, setClearingCooldown] = useState<string | null>(null);
  const [plannerMessages, setPlannerMessages] = useState<
    Array<{ ts: string; role: "user" | "assistant"; text: string; driver?: string; model?: string }>
  >([]);
  const [plannerInput, setPlannerInput] = useState("");
  const [plannerBusy, setPlannerBusy] = useState(false);
  const [plannerMode, setPlannerMode] = useState<"deep" | "quick">("deep");
  const [plannerLinkedIssue, setPlannerLinkedIssue] = useState<LinkedIssue | null>(null);
  // "Discuss" from Needs you or Blocked: a Research & Plan conversation linked to the issue, seeded with context.
  const startDiscussion = async (issue: number) => {
    const res = await fetch(`/api/inbox/${issue}/discuss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      flash(data.error || "Could not start the discussion");
      return;
    }
    changeView("planner");
    await loadPlannerChat();
    void sendPlannerMessage(data.seedMessage);
  };
  // "Show card in Build" from Needs you: scroll to and highlight that issue's card.
  const [focusIssue, setFocusIssue] = useState<number | null>(null);
  useEffect(() => {
    if (view !== "backlog" || !focusIssue) return;
    const t = window.setTimeout(() => {
      const el = document.getElementById(`tracked-${focusIssue}`);
      if (el) el.scrollIntoView({ block: "center", behavior: "smooth" });
      else flash(`#${focusIssue} has no card in Build yet; use Discuss or open it on GitHub.`);
    }, 250);
    const clear = window.setTimeout(() => setFocusIssue(null), 6000);
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(clear);
    };
  }, [view, focusIssue]);
  // "Open in Needs you" from Build: the card opens on arrival; the highlight goes after a while so a later visit
  // to Needs you does not open that card again.
  useEffect(() => {
    if (view !== "inbox" || !focusIssue) return;
    const clear = window.setTimeout(() => setFocusIssue(null), 10_000);
    return () => window.clearTimeout(clear);
  }, [view, focusIssue]);
  const [plannerThreads, setPlannerThreads] = useState<
    Array<{ id: string; title: string; updatedAt: string; messages: number; hasDraft: boolean; published: boolean; active: boolean }>
  >([]);
  const [plannerEditing, setPlannerEditing] = useState(false);
  const [plannerPublishing, setPlannerPublishing] = useState(false);
  const [plannerWorkspaceTab, setPlannerWorkspaceTab] = useState<"chat" | "plan">("chat");
  const [plannerPreviewTab, setPlannerPreviewTab] = useState<"subtasks" | "intent" | "spec">("subtasks");
  const [plannerDraft, setPlannerDraft] = useState<{
    driver?: string;
    model?: string;
    intent_md?: string;
    spec_md?: string;
    epic?: { title: string; body?: string; labels?: string[] };
    subtasks?: Array<{ id?: string; title: string; labels?: string[]; depends_on?: string[]; body?: string }>;
  } | null>(null);
  const [plannerPublished, setPlannerPublished] = useState<{
    epic?: { number: number; url: string } | null;
    subtasks?: Array<{ id?: string | null; number: number; title: string; url: string }>;
  } | null>(null);
  const [plannerFrontier, setPlannerFrontier] = useState<{ driver: string; model: string }>({
    driver: "claude",
    model: "claude-fable-5-2",
  });
  const [plannerLiveStream, setPlannerLiveStream] = useState<PlannerLiveStream | null>(null);
  const [evalsData, setEvalsData] = useState<{
    regression?: Record<string, any>;
    evals?: {
      totalRuns: number;
      shipped: number;
      firstPassRatePct: number;
      avgDurationSec: number;
      totalGateBDefectsCaught: number;
      byModel?: Array<{
        key: string;
        driver: string;
        model: string;
        runs: number;
        shipped: number;
        blocked?: number;
        shipRatePct?: number;
        firstPassRatePct: number;
        avgDurationSec: number;
        defectsCaught: number;
      }>;
    };
    lessons?: Array<{ id: string; source: string; rule: string; count: number; lastIssue?: number | null; packages?: string[]; domains?: string[] }>;
    bands?: { maxLatencyMs: number; services: Array<{ name: string; enabled: boolean }> };
  } | null>(null);
  const [securityAudit, setSecurityAudit] = useState<{
    totalEvents: number;
    secretBlocks: number;
    supplyChainBlocks: number;
    securityReviewsPassed: number;
    securityReviewsFailed: number;
    controls?: {
      containerHardening: string;
      managedPolicy: string;
      supplyChainGuard: string;
      securitySkills: string[];
    };
    recent?: Array<{ ts: string; event: string; issue?: number; pr?: number | null; passed?: boolean; secretCount?: number; supplyChainCount?: number }>;
  } | null>(null);
  const [secPrInput, setSecPrInput] = useState("");
  const [secScopeInput, setSecScopeInput] = useState("");
  const [secSelectedDrivers, setSecSelectedDrivers] = useState<string[]>(["claude", "antigravity"]);
  const [secReviewBusy, setSecReviewBusy] = useState(false);
  const [secReviewResult, setSecReviewResult] = useState<{
    passed: boolean;
    verdict: string;
    driver?: string;
    model?: string;
    reviewers?: Array<{ driver: string; model: string; verdict: string; passed: boolean }>;
    target?: string;
    report?: string;
    diffScan?: { passed: boolean; secretFindings: Array<{ rule: string; file: string; detail: string }>; supplyChainFindings: Array<{ rule: string; file: string; detail: string }> };
  } | null>(null);
  const [maintainBusy, setMaintainBusy] = useState(false);
  const [maintainReport, setMaintainReport] = useState<{
    ok: boolean;
    checkedAt: string;
    reports: Array<{ service: string; verdict: string; durationMs: number; reasons: string[] }>;
    createdIssues?: Array<{ number: number; url: string }>;
  } | null>(null);
  const [toast, setToast] = useState("");
  const [cfToken, setCfToken] = useState("");
  const [cfBusy, setCfBusy] = useState(false);
  const [awsToken, setAwsToken] = useState("");
  const [awsRegion, setAwsRegion] = useState("us-east-1");
  const [awsBusy, setAwsBusy] = useState(false);

  const logBoxRef = useRef<HTMLDivElement | null>(null);
  const chatBoxRef = useRef<HTMLDivElement | null>(null);
  const pipelineStreamRef = useRef<HTMLDivElement | null>(null);
  const pipelineIssueRef = useRef("");

  const flash = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((cur) => (cur === msg ? "" : cur)), 5000);
  }, []);

  const loadEpics = useCallback(async (targetRepo: string, keepSelected = false) => {
    try {
      const res = await fetch(`/api/epics?repo=${encodeURIComponent(targetRepo)}`);
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      setEpics(data.epics || []);
      if (!keepSelected && data.focus?.repo === targetRepo && data.focus?.epic) {
        setEpic(String(data.focus.epic));
      }
    } catch {
      // Ignore transient network errors
    }
  }, []);

  const loadLiveStatus = useCallback(async () => {
    try {
      const [statusRes, overviewRes] = await Promise.all([fetch("/api/status"), fetch("/api/overview")]);
      if (statusRes.ok) setStatus(await statusRes.json());
      if (overviewRes.ok) setOverview(await overviewRes.json());
    } catch {
      // Ignore transient polling errors
    }
  }, []);

  const loadPlanAndStatus = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ repo });
      if (epic) qs.set("epic", epic);
      const [planRes, statusRes, overviewRes] = await Promise.all([
        fetch(`/api/plan?${qs.toString()}`),
        fetch("/api/status"),
        fetch("/api/overview"),
      ]);
      if (planRes.ok) setPlan(await planRes.json());
      if (statusRes.ok) setStatus(await statusRes.json());
      if (overviewRes.ok) setOverview(await overviewRes.json());
    } catch {
      // Ignore transient polling errors
    }
  }, [repo, epic]);

  // The selected pipeline's own event history (not the shared, frequently overwritten log buffer).
  const streamIssue = (status?.liveAgents?.pipelines || []).find((p) => p.key === selectedPipelineKey)?.issueNumber
    ?? (status?.liveAgents?.pipelines || [])[0]?.issueNumber
    ?? null;
  useEffect(() => {
    if (!streamIssue || view !== "backlog") return;
    let stopped = false;
    const pull = async () => {
      const res = await fetch(`/api/pipelines/${streamIssue}/logs?limit=400`).catch(() => null);
      if (!stopped && res?.ok) setPipelineStreamLogs(((await res.json().catch(() => ({}))).logs || []) as LogEntry[]);
    };
    void pull();
    const t = window.setInterval(() => void pull(), 2000);
    return () => {
      stopped = true;
      window.clearInterval(t);
    };
  }, [streamIssue, view]);

  const loadLogs = useCallback(async () => {
    try {
      const res = await fetch("/api/logs?limit=500");
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      setLogs(data.logs || []);
    } catch {
      // Ignore transient polling errors
    }
  }, []);

  const clearCooldown = useCallback(async (driver: string) => {
    setClearingCooldown(driver);
    try {
      const res = await fetch("/api/drivers/cooldown/clear", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ driver }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; cleared?: string[] };
      if (!res.ok) {
        flash(data.error || "Failed to end cooldown");
        return;
      }
      const cleared = data.cleared?.length ? data.cleared.join(", ") : "";
      flash(cleared ? `Ended cooldown for ${cleared}` : "No active cooldown");
      await Promise.all([loadPlanAndStatus(), loadLogs()]);
    } finally {
      setClearingCooldown(null);
    }
  }, [flash, loadPlanAndStatus, loadLogs]);

  const loadEvals = useCallback(async () => {
    try {
      const [evalsRes, secRes] = await Promise.all([
        fetch(`/api/evals?repo=${encodeURIComponent(repo)}`),
        fetch("/api/security/audit"),
      ]);
      if (evalsRes.ok) setEvalsData(await evalsRes.json());
      if (secRes.ok) setSecurityAudit(await secRes.json());
    } catch {
      // Ignore transient polling errors
    }
  }, [repo]);

  const loadShell = useCallback(async () => {
    try {
      const res = await fetch("/api/agent/chat");
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      setShellMessages(data.messages || []);
    } catch {
      // Ignore transient polling errors
    }
  }, []);

  const loadPlannerChat = useCallback(async () => {
    try {
      const res = await fetch(`/api/planner/chat?driver=${encodeURIComponent(runDriver)}`);
      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      setPlannerMessages(data.messages || []);
      setPlannerDraft(data.draftPlan || null);
      setPlannerPublished(data.published || null);
      if (data.frontier?.driver && data.frontier?.model) {
        setPlannerFrontier({ driver: data.frontier.driver, model: data.frontier.model });
      }
      setPlannerLiveStream(data.liveStream || null);
      setPlannerThreads(Array.isArray(data.threads) ? data.threads : []);
      setPlannerLinkedIssue(data.linkedIssue || null);
      const isActive = Boolean(data.running || data.liveStream);
      setPlannerBusy(isActive);
    } catch {
      // Ignore transient network errors
    }
  }, [runDriver]);

  // One handler for both maintain buttons; filing issues on GitHub asks first.
  const runMaintainCheck = async (autoCreateIssues: boolean) => {
    if (autoCreateIssues && !(await confirmDialog("Run the production checks?", { message: "GitHub issues are opened for any breach found.", confirmLabel: "Run checks" }))) return;
    setMaintainBusy(true);
    try {
      const res = await fetch("/api/maintain/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo, autoCreateIssues }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) setMaintainReport(data);
      if (!res.ok) flash(data.error || `Check failed (HTTP ${res.status})`);
      else if (autoCreateIssues) flash(`Maintain check complete (${data.createdIssues?.length ?? 0} issues filed)`);
      else flash(data.ok ? "All production control bands PASS" : "Control band breach detected");
    } catch (err) {
      flash(err instanceof Error ? `Check failed: ${err.message}` : "Check failed: network error");
    } finally {
      setMaintainBusy(false);
    }
  };

  const retryPlanner = async (text?: string) => {
    setPlannerBusy(true);
    const res = await fetch("/api/planner/chat/retry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(text ? { text } : {}), mode: plannerMode, driver: runDriver }),
    });
    if (!res.ok) {
      flash((await res.json().catch(() => null))?.error || "Could not retry");
      setPlannerBusy(false);
    }
    await loadPlannerChat();
  };

  const plannerThreadAction = async (url: string, method: string, body?: unknown) => {
    const res = await fetch(url, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) flash((await res.json().catch(() => null))?.error || "Conversation action failed");
    setPlannerEditing(false);
    await loadPlannerChat();
  };

  const sendPlannerMessage = async (textOverride?: string) => {
    const msg = (textOverride ?? plannerInput).trim();
    if (!msg || plannerBusy) return;
    if (plannerEditing && !textOverride) {
      // Edited last message: discard the old exchange and resend (like Claude Desktop).
      setPlannerEditing(false);
      setPlannerInput("");
      await retryPlanner(msg);
      return;
    }
    if (!textOverride) setPlannerInput("");
    setPlannerBusy(true);
    setPlannerMessages((prev) => [...prev, { ts: new Date().toISOString(), role: "user", text: msg }]);
    try {
      const res = await fetch("/api/planner/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo, message: msg, driver: runDriver, mode: plannerMode }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202 || data?.accepted || data?.running) {
        if (data?.messages) setPlannerMessages(data.messages);
        // Keep plannerBusy=true; the planner poller will stream progress & display the final reply.
        return;
      }
      if (res.ok && data) {
        setPlannerMessages(data.messages || []);
        setPlannerDraft(data.draftPlan || null);
        setPlannerPublished(data.published || null);
        if (data.planUpdated) {
          flash("Draft plan updated — review in the Approval panel before publishing");
        }
        setPlannerBusy(false);
      } else if (res.status === 524 || res.status === 504) {
        // Proxy timed out while server is still running — keep polling for the live result.
        flash("Research still running in background — streaming results automatically");
      } else {
        flash(data?.error || "Research planner request failed");
        setPlannerBusy(false);
      }
    } catch {
      // Network interruption while server is still running — poller will pick up the result.
      void loadPlannerChat();
    }
  };

  const handleApprovePublishPlan = async () => {
    if (!plannerDraft || plannerPublishing) return;
    setPlannerPublishing(true);
    try {
      const res = await fetch("/api/planner/publish", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        setPlannerPublished(data.published || data.created || null);
        flash(
          data.created?.epic?.number
            ? `Published epic #${data.created.epic.number}: ${(data.created.subtasks?.length ?? 0) - (data.created.updated?.filter((n: number) => n !== data.created.epic.number).length ?? 0)} new, ${data.created.updated?.filter((n: number) => n !== data.created.epic.number).length ?? 0} updated${data.created.skipped?.length ? `, ${data.created.skipped.length} skipped (closed or missing)` : ""}`
            : "Plan published to GitHub"
        );
        // Refresh epics/status in background so the button unblocks immediately
        void Promise.all([loadEpics(repo, true), loadPlanAndStatus(), loadShell()]);
      } else if (res.status === 524 || res.status === 504) {
        flash("Publish is still completing on the server — syncing status…");
        void loadPlannerChat();
      } else {
        flash(data?.error || "Failed to publish plan");
      }
    } catch {
      void loadPlannerChat();
    } finally {
      setPlannerPublishing(false);
    }
  };

  useEffect(() => {
    void loadEpics(repo);
  }, [repo, loadEpics]);

  useEffect(() => {
    if (view === "sdlc") {
      void loadEvals();
    } else if (view === "planner") {
      void loadPlannerChat();
    }
  }, [view, loadEvals, loadPlannerChat]);

  useEffect(() => {
    const hasActiveOAuth = Object.values(oauthSessions).some((s) =>
      ["starting", "waiting_for_approval", "waiting_for_code", "completing"].includes(s.status)
    );
    if (!hasActiveOAuth) return;
    const timer = window.setInterval(() => {
      void fetch("/api/drivers/oauth")
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!data?.sessions) return;
          setOauthSessions((prev) => {
            const next = data.sessions as typeof oauthSessions;
            for (const [drv, sess] of Object.entries(next)) {
              if (sess.status === "completed" && prev[drv]?.status !== "completed") {
                flash(`${drv} OAuth token renewed and saved to persistent volume`);
                void loadPlanAndStatus();
              }
            }
            return next;
          });
        })
        .catch(() => { });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [oauthSessions, loadPlanAndStatus]);

  useEffect(() => {
    if (view !== "planner" && !plannerBusy) return;
    const intervalMs = plannerBusy ? 1000 : 3000;
    const poll = window.setInterval(() => {
      void loadPlannerChat();
    }, intervalMs);
    return () => window.clearInterval(poll);
  }, [view, plannerBusy, loadPlannerChat]);

  useEffect(() => {
    void loadPlanAndStatus();
    void loadLogs();
    void loadShell();
    void loadEvals();
    const logTimer = window.setInterval(() => void loadLogs(), 2000);
    const statusTimer = window.setInterval(() => void loadPlanAndStatus(), 10000);
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void loadLiveStatus();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(logTimer);
      window.clearInterval(statusTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadPlanAndStatus, loadLiveStatus, loadLogs, loadShell, loadEvals]);

  const [pipelineClockMs, setPipelineClockMs] = useState(() => Date.now());

  const hasActiveExecution = Boolean(
    (status?.activeRuns && status.activeRuns.length > 0) ||
    status?.activeRun ||
    (status?.liveAgents?.pipelines && status.liveAgents.pipelines.length > 0) ||
    (status?.liveAgents?.workers && status.liveAgents.workers.length > 0)
  );

  useEffect(() => {
    const intervalMs = hasActiveExecution ? 1500 : 4000;
    const liveTimer = window.setInterval(() => void loadLiveStatus(), intervalMs);
    return () => window.clearInterval(liveTimer);
  }, [hasActiveExecution, loadLiveStatus]);

  useEffect(() => {
    if (!hasActiveExecution) return;
    setPipelineClockMs(Date.now());
    const tick = window.setInterval(() => setPipelineClockMs(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, [hasActiveExecution]);

  const formatElapsedDuration = (startedAt?: string) => {
    if (!startedAt) return "0s";
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) return "0s";
    const totalSec = Math.max(0, Math.floor((pipelineClockMs - start) / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s`;
    if (mins > 0) return `${mins}m ${String(secs).padStart(2, "0")}s`;
    return `${secs}s`;
  };

  useEffect(() => {
    if (autoScroll && logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  useEffect(() => {
    if (chatBoxRef.current) {
      chatBoxRef.current.scrollTop = chatBoxRef.current.scrollHeight;
    }
  }, [shellMessages]);

  const handleSetFocus = async () => {
    const res = await fetch("/api/focus", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, epic: epic || null }),
    });
    if (res.ok) {
      flash(`Active focus saved: ${repo}${epic ? ` Epic #${epic}` : " (all queued)"}`);
      await Promise.all([loadPlanAndStatus(), loadShell()]);
    }
  };

  const handleRunNext = async (ignoreWipLimit = false) => {
    const res = await fetch("/api/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo, epic: epic || null, maxSubtasks: 1, driver: runDriver, ignoreWipLimit }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && data.error === "waiting_on_open_prs") {
      const list = (data.open || [])
        .map((it: { issue: number; pr: number | null; stage: string }) => `#${it.issue}${it.pr ? ` (PR #${it.pr})` : ""}: ${String(it.stage).replaceAll("_", " ")}`)
        .join("\n");
      // The owner asked explicitly: explain the wait and let them start the next issue anyway.
      if (await confirmDialog("Start the next issue anyway?", { message: `New work is waiting: ${data.open?.length ?? 0} PRs are open or not yet deployed (limit ${data.limit}).\n\n${list}\n\nStart the next issue anyway?`, confirmLabel: "Start anyway" })) {
        await handleRunNext(true);
      } else {
        flash("Not started: waiting for open PRs (see the banner on the Build view)");
      }
      return;
    }
    flash(res.ok ? `Started pass on ${repo}${epic ? ` #${epic}` : ""} (${runDriver})` : data.error || "Failed to start");
    await loadLiveStatus();
    void Promise.all([loadPlanAndStatus(), loadLogs()]);
    if (res.ok) {
      window.setTimeout(() => void loadLiveStatus(), 800);
    }
  };

  const handleShepherd = async () => {
    const res = await fetch("/api/shepherd", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo }),
    });
    const data = await res.json().catch(() => ({}));
    flash(res.ok ? `Started PR Pilot on ${repo}` : data.error || "Failed to start");
    await loadLogs();
  };

  const handleApprove = async (issueNumber: number, triggerRun: boolean) => {
    setApprovingIssue(issueNumber);
    try {
      const res = await fetch(`/api/issues/${issueNumber}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo,
          comment: approvalNotes[issueNumber] || "",
          triggerRun,
        }),
      });
      const data = await res.json().catch(() => ({}));
      flash(
        res.ok
          ? `Approved #${issueNumber}${data.runStarted ? ` & resumed on ${data.driver}` : " & queued (all parallel slots currently busy)"}`
          : data.error || "Approval failed"
      );
      if (res.ok) {
        setApprovalNotes((prev) => ({ ...prev, [issueNumber]: "" }));
        await Promise.all([loadPlanAndStatus(), loadLogs(), loadShell()]);
      }
    } finally {
      setApprovingIssue(null);
    }
  };

  const handleDeferIssue = async (issueNumber: number, deferred: boolean, itemRepo?: string) => {
    setApprovingIssue(issueNumber);
    try {
      const repoName = itemRepo ? itemRepo.split("/").pop() || repo : repo;
      const res = await fetch(`/api/issues/${issueNumber}/defer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo: repoName, deferred }),
      });
      const data = await res.json().catch(() => ({}));
      flash(res.ok
        ? deferred
          ? `Deferred #${issueNumber} — it stays out of the queue until you return it`
          : `Returned #${issueNumber} to the queue`
        : data.error || "Could not update deferral");
      if (res.ok) await loadPlanAndStatus();
    } finally {
      setApprovingIssue(null);
    }
  };

  const handleResumeIssue = async (issueNumber: number, itemRepo?: string) => {
    setApprovingIssue(issueNumber);
    try {
      const repoName = itemRepo ? itemRepo.split("/").pop() || repo : repo;
      const res = await fetch(`/api/issues/${issueNumber}/resume`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo: repoName,
          epic: epic || null,
          driver: runDriver,
        }),
      });
      const data = await res.json().catch(() => ({}));
      flash(
        res.ok
          ? `Resumed #${issueNumber} from preserved worktree (${runDriver})`
          : data.error || "Resume failed"
      );
      if (res.ok) {
        await loadLiveStatus();
        void Promise.all([loadPlanAndStatus(), loadLogs()]);
        window.setTimeout(() => void loadLiveStatus(), 800);
      }
    } finally {
      setApprovingIssue(null);
    }
  };

  const handleCloseIssue = async (issueNumber: number, runNext: boolean) => {
    setApprovingIssue(issueNumber);
    try {
      const res = await fetch(`/api/issues/${issueNumber}/close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          repo,
          comment: approvalNotes[issueNumber] || "",
          runNext,
        }),
      });
      const data = await res.json().catch(() => ({}));
      flash(
        res.ok
          ? `Closed #${issueNumber}${data.runStarted ? " & started next item" : ""}`
          : data.error || "Close failed"
      );
      if (res.ok) {
        setApprovalNotes((prev) => ({ ...prev, [issueNumber]: "" }));
        await Promise.all([loadPlanAndStatus(), loadLogs(), loadShell(), loadEpics(repo, true)]);
      }
    } finally {
      setApprovingIssue(null);
    }
  };

  const handleShellSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = shellInput.trim();
    if (!text || shellBusy) return;
    setShellInput("");
    setShellBusy(true);
    try {
      const res = await fetch("/api/agent/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          message: text,
          repo,
          driver: shellDriver,
          targetIssue: shellTargetIssue ? Number(shellTargetIssue) : null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.messages) setShellMessages(data.messages);
      if (data.focus?.epic) setEpic(String(data.focus.epic));
      await Promise.all([loadPlanAndStatus(), loadLogs()]);
    } finally {
      setShellBusy(false);
    }
  };

  const repoFull = plan?.repo || `Tanver-Hasan/${repo}`;
  const liveWorkers = status?.liveAgents?.workers || [];
  const livePipelines = status?.liveAgents?.pipelines || [];
  // What the Research & Plan agent is doing right now (file reads, commands), shown while it works.
  const plannerActivity = liveWorkers.find((w) => (w as LiveWorker & { purpose?: string | null }).purpose === "planner")?.currentAction || "";
  // A fixer is running for an issue exactly while a live worker with role "fixer" exists for it.
  const fixerIssues = new Set(liveWorkers.filter((w) => w.role === "fixer" && w.issueNumber).map((w) => Number(w.issueNumber)));
  const followedPipeline =
    livePipelines.find((p) => p.key === selectedPipelineKey) || livePipelines[0] || null;
  const followedIssue = followedPipeline ? String(followedPipeline.issueNumber) : "";
  let pipelineStreamCursor = followedIssue;
  if (followedIssue) {
    let count = 0;
    let ts = "";
    for (const entry of logs) {
      if (String(entry.issue ?? "") !== followedIssue) continue;
      count += 1;
      ts = String(entry.ts || "");
    }
    pipelineStreamCursor = `${followedIssue}:${count}:${ts}`;
  }

  useLayoutEffect(() => {
    const el = pipelineStreamRef.current;
    if (!el) return;
    const issueChanged = pipelineIssueRef.current !== followedIssue;
    pipelineIssueRef.current = followedIssue;
    if (issueChanged && !pipelineFollow) setPipelineFollow(true);
    if (pipelineFollow || issueChanged) el.scrollTop = el.scrollHeight;
  }, [pipelineStreamCursor, pipelineFollow, view, followedIssue]);
  const recentSubagents = status?.liveAgents?.recentSubagents || [];
  const activeRunsList = status?.activeRuns || (status?.activeRun ? [status.activeRun] : []);
  const maxSlots = status?.concurrency || plan?.concurrency || 2;
  const slotsFull = activeRunsList.length >= maxSlots;
  const totalActiveSubagents = liveWorkers.reduce((acc, w) => acc + w.subagents.filter((s) => s.status === "running").length, 0);
  // The queue rail only earns its column on Build and Overview; elsewhere the content gets the width.
  const showRightRail = view === "backlog" || view === "overview";
  // Smooth cross-fade between views where the browser supports it (reduced motion: instant).
  const changeView = useCallback((next: ViewId) => {
    const doc = document as Document & { startViewTransition?: (update: () => void) => unknown };
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!doc.startViewTransition || reduce) {
      setView(next);
      return;
    }
    doc.startViewTransition(() => flushSync(() => setView(next)));
  }, []);
  // Lists that change on every poll animate items in, out and into place instead of jumping.
  const [pipelinesListRef] = useAutoAnimate<HTMLDivElement>();
  const [trackedListRef] = useAutoAnimate<HTMLUListElement>();
  const [workersListRef] = useAutoAnimate<HTMLUListElement>();
  const [deployListRef] = useAutoAnimate<HTMLUListElement>();

  // One navigation list for the desktop sidebar and the mobile menu, so the two can't drift apart.
  const navItems = [
    { id: "overview", label: "How it works", icon: GitBranch, count: 0 },
    { id: "planner", label: "Research & Plan", icon: Sparkles, count: plannerDraft?.subtasks?.length ?? plannerMessages.length },
    { id: "backlog", label: "Build", icon: Layers, count: plan?.eligible?.length ?? 0 },
    { id: "agents", label: "Live agents & logs", icon: Activity, count: liveWorkers.length + totalActiveSubagents },
    { id: "sdlc", label: "Deploys & evals", icon: Workflow, count: evalsData?.lessons?.length ?? 0 },
    { id: "security", label: "Security", icon: ShieldAlert, count: securityAudit?.totalEvents ?? 0 },
    { id: "subscriptions", label: "Subscriptions", icon: Cpu, count: Object.keys(status?.models || {}).length || 4 },
    { id: "shell", label: "Agent shell", icon: Terminal, count: shellMessages.length },
    { id: "capabilities", label: "Skills & MCP", icon: Wrench, count: (status?.skills?.length ?? 0) + (status?.mcp?.length ?? 0) },
    { id: "rules", label: "Rules", icon: BookCheck, count: status?.rulesPending ?? 0 },
    { id: "health", label: "Pipeline health", icon: Activity, count: 0, hint: "What each issue is doing and, if nothing, why; with its full trace" },
    { id: "research", label: "Research queue", icon: Sparkles, count: 0, hint: "Stopped issues the research agent is handling: what waits, what it decided, what is left for you" },
    {
      id: "inbox",
      label: "Needs you",
      icon: BookCheck,
      count: overview?.needsYou.total ?? status?.inboxCount ?? 0,
      hint: overview ? `${overview.needsYou.decisions} decisions · ${overview.needsYou.ready} ready to queue${overview.needsYou.other ? ` · ${overview.needsYou.other} other` : ""}` : undefined,
    },
    {
      id: "blocked",
      label: "Blocked",
      icon: Ban,
      count: overview?.blocked ?? (status?.items || []).filter((it) => it.stage === "blocked" && !(it as { deferred?: boolean }).deferred).length,
      hint: "Issues the factory stopped on and that need a retry, instructions or a decision",
    },
  ] as const;
  // Grouped by what you do: the work first, then watching it, then setting it up. A count is shown only where it is
  // something to act on.
  const NAV_LAYOUT: Array<{ title: string; ids: string[] }> = [
    { title: "Work", ids: ["inbox", "backlog", "blocked", "research", "planner"] },
    { title: "Monitor", ids: ["health", "agents", "sdlc", "overview"] },
    { title: "Configure", ids: ["rules", "security", "subscriptions", "capabilities", "shell"] },
  ];
  const NAV_COUNTED = new Set<string>(["inbox", "blocked", "backlog", "agents", "rules"]);
  const navGroups = NAV_LAYOUT.map((group) => ({
    title: group.title,
    items: group.ids.map((id) => navItems.find((item) => item.id === id)).filter((item): item is (typeof navItems)[number] => Boolean(item)),
  }));
  const logIssues = Array.from(
    new Set(logs.map((l) => (l.issue != null ? String(l.issue) : null)).filter((x): x is string => Boolean(x)))
  );
  const filteredLogs = logs.filter((l) => {
    if (logFilter !== "all" && l.level !== logFilter) return false;
    if (logIssueFilter !== "all" && String(l.issue ?? "") !== logIssueFilter) return false;
    return true;
  });
  // Items that need you (blocked / waiting for approval) first, then most recently updated.
  const needsYou = (stage: string) => stage === "blocked" || stage === "needs_owner_approval";
  const trackedItems = [...(status?.items || [])].sort(
    (a, b) => Number(needsYou(b.stage)) - Number(needsYou(a.stage)) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
  const isRunning = Boolean(status?.activeRun || liveWorkers.length > 0 || livePipelines.length > 0);
  const epicPct = plan?.epic?.progress?.percentCompleted ?? 0;

  const explainSkipReason = (s: SkippedItem) => {
    if (s.reason === "area_overlap_with_active_worker") {
      return `Parallel guard: shares area (${(s.conflictingAreas || []).join(", ")}) with an active worker to avoid merge conflicts.`;
    }
    if (s.reason === "waiting_on_dependencies") {
      return `Blocked by open dependency: ${s.openDeps.map((d) => `#${d}`).join(", ")} must close first.`;
    }
    if (s.reason === "already_in_progress") {
      return "Currently being worked on by an active factory pipeline.";
    }
    if (s.reason === "factory_blocked") {
      return "Paused after exhausting retries — check Tracked Factory Runs for exact error & retry button.";
    }
    if (s.reason === "needs_owner_approval") {
      return "Waiting for your architecture/product decision (approve inline in Tracked Runs or Agent Shell).";
    }
    return "";
  };

  const expiredMcp = (status?.mcp || []).filter((item) => item.login === "expired");
  const mcpSignInBusy = cfBusy ? "cloudflare-api" : awsBusy ? "aws-mcp" : null;
  const startMcpSignIn = (name: string) => {
    const path = name === "aws-mcp" ? "/api/mcp/aws/oauth/start" : "/api/mcp/cloudflare/oauth/start";
    const label = name === "aws-mcp" ? "AWS" : "Cloudflare";
    if (name === "aws-mcp") setAwsBusy(true);
    else setCfBusy(true);
    void fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: name === "aws-mcp" ? JSON.stringify({ region: awsRegion }) : "{}",
    })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
        if (!res.ok || !data.url) {
          flash(data.error || `Could not start ${label} sign-in`);
          return;
        }
        window.open(data.url, "_blank", "noopener,noreferrer");
        flash(`Approve ${label} in the new tab. This prompt closes when the login is saved.`);
      })
      .finally(() => {
        if (name === "aws-mcp") setAwsBusy(false);
        else setCfBusy(false);
      });
  };

  return (
    <div className="factory-canvas min-h-screen text-slate-100">
      <a
        href="#main-content"
        className="skip-link fixed left-3 top-3 z-50 rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white shadow-lg"
      >
        Skip to main content
      </a>

      {/* Top Command Bar */}
      <header className="mobile-safe-top sticky top-0 z-30 border-b border-white/[0.08] bg-[#070b14]/90 backdrop-blur-xl shadow-[0_8px_32px_rgba(0,0,0,0.45)]">
        <div className="mx-auto flex max-w-[1800px] flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 sm:px-5 sm:py-3">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              aria-expanded={mobileMenuOpen}
              className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/12 bg-surface-2 text-slate-200 transition hover:border-white/25 hover:bg-surface-4 lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <div
              className="squircle relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-500 via-indigo-500 to-violet-600 text-xs font-black tracking-tight text-white ring-1 ring-white/20 shadow-[0_0_28px_rgba(59,130,246,0.4)] sm:h-10 sm:w-10 sm:text-sm"
              aria-hidden="true"
            >
              VX
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-sm font-bold tracking-tight text-white sm:text-[15px]">Sigilen Factory</h1>
                
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-slate-400 sm:text-xs">
                <span
                  className={`inline-block h-2 w-2 shrink-0 rounded-full ${isRunning
                      ? "animate-pulse bg-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.85)]"
                      : "bg-emerald-400/80"
                    }`}
                  aria-hidden="true"
                />
                <span className="truncate">
                  {isRunning
                    ? `Running · ${liveWorkers.length}w${totalActiveSubagents > 0 ? ` +${totalActiveSubagents}s` : ""}`
                    : "Subscription Mode Ready"}
                </span>
              </div>
            </div>
          </div>

          {/* Mobile Quick Actions (visible < md) */}
          <div className="flex items-center gap-1.5 md:hidden">
            <button
              type="button"
              onClick={() => setMobileControlsOpen((v) => !v)}
              aria-expanded={mobileControlsOpen}
              className={`inline-flex min-h-9 items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-semibold transition ${mobileControlsOpen
                  ? "border-blue-400/50 bg-blue-500/20 text-blue-100"
                  : "border-white/12 bg-surface-2 text-slate-200"
                }`}
            >
              <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Controls</span>
            </button>
            <button
              type="button"
              onClick={() => void handleRunNext()}
              disabled={slotsFull}
              className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-gradient-to-r from-blue-600 to-indigo-600 px-3 py-1 text-xs font-semibold text-white shadow-sm ring-1 ring-white/15 disabled:opacity-45"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Run ({activeRunsList.length}/{maxSlots})</span>
            </button>
          </div>

          <div
            className={`${mobileControlsOpen ? "flex" : "hidden"
              } w-full flex-col gap-2 pt-1 md:flex md:w-auto md:flex-row md:flex-wrap md:items-center md:gap-2.5 md:pt-0`}
          >
            {/* Target Focus Cluster */}
            <div className="flex flex-col gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.025] p-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:p-1">
              <label htmlFor="repo-select" className="sr-only">
                Target repository
              </label>
              <select
                id="repo-select"
                value={repo}
                onChange={(e) => {
                  setRepo(e.target.value);
                  setEpic("");
                }}
                className="control-input min-h-9 w-full rounded-lg px-2.5 py-1 text-xs font-medium sm:min-h-8 sm:w-auto"
              >
                {REPOS.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>

              <label htmlFor="epic-select" className="sr-only">
                Target Epic
              </label>
              <select
                id="epic-select"
                value={epic}
                onChange={(e) => setEpic(e.target.value)}
                className="control-input min-h-9 w-full rounded-lg px-2.5 py-1 text-xs font-medium sm:min-h-8 sm:w-auto sm:max-w-[270px]"
              >
                <option value="">All queued issues (no epic)</option>
                {(() => {
                  const activeEpics = epics.filter((ep) => ep.progress.total > 0 && ep.progress.completed < ep.progress.total);
                  const doneEpics = epics.filter((ep) => ep.progress.total > 0 && ep.progress.completed >= ep.progress.total);
                  const emptyEpics = epics.filter((ep) => ep.progress.total === 0);
                  return (
                    <>
                      {activeEpics.length > 0 && (
                        <optgroup label={`Active Epics (${activeEpics.length})`}>
                          {activeEpics.map((ep) => (
                            <option key={ep.number} value={String(ep.number)}>
                              ● #{ep.number} {ep.title.slice(0, 38)} ({ep.progress.completed}/{ep.progress.total})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {doneEpics.length > 0 && (
                        <optgroup label={`Completed Epics (${doneEpics.length})`}>
                          {doneEpics.map((ep) => (
                            <option key={ep.number} value={String(ep.number)}>
                              ✓ [DONE] #{ep.number} {ep.title.slice(0, 32)} ({ep.progress.completed}/{ep.progress.total})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {emptyEpics.length > 0 && (
                        <optgroup label={`No Sub-Issues / Parked (${emptyEpics.length})`}>
                          {emptyEpics.map((ep) => (
                            <option key={ep.number} value={String(ep.number)}>
                              ○ [0 items] #{ep.number} {ep.title.slice(0, 30)}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </>
                  );
                })()}
              </select>

              <button
                type="button"
                onClick={handleSetFocus}
                className="min-h-8 rounded-lg border border-white/10 bg-surface-3 px-2.5 py-1 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-surface-4"
              >
                Set Focus
              </button>
            </div>

            {/* Execution Action Cluster */}
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void Promise.all([loadPlanAndStatus(), loadLogs(), loadShell(), loadEpics(repo, true)])}
                aria-label="Refresh factory data"
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/10 bg-surface-2 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-surface-4"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                Refresh
              </button>
              <label htmlFor="run-driver-select" className="sr-only">
                Coding provider
              </label>
              <select
                id="run-driver-select"
                value={runDriver}
                onChange={(e) => setRunDriver(e.target.value)}
                className="control-input min-h-9 rounded-lg px-2.5 py-1.5 text-xs font-medium"
              >
                <option value="auto">Provider: Auto</option>
                <option value="claude">Provider: Claude</option>
                <option value="antigravity">Provider: Antigravity</option>
                <option value="cursor">Provider: Cursor</option>
                <option value="devin">Provider: Devin</option>
              </select>

              <PauseControl flash={flash} />
              <button
                type="button"
                onClick={handleShepherd}
                className="min-h-9 rounded-lg border border-white/10 bg-surface-2 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-white/25 hover:bg-surface-4 disabled:opacity-45"
              >
                PR Pilot
              </button>
              <button
                type="button"
                onClick={() => void handleRunNext()}
                disabled={slotsFull}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-gradient-to-r from-blue-600 to-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-[0_4px_16px_rgba(37,99,235,0.35)] ring-1 ring-white/15 transition hover:from-blue-500 hover:to-indigo-500 disabled:opacity-45"
              >
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                Run Next ({activeRunsList.length}/{maxSlots})
              </button>
            </div>
          </div>
        </div>
      </header>

      <div className={`mx-auto grid max-w-[1800px] grid-cols-1 gap-4 px-3 py-3 pb-24 sm:gap-5 sm:px-5 sm:py-5 lg:grid-cols-[248px_minmax(0,1fr)] lg:pb-6 ${showRightRail ? "xl:grid-cols-[248px_minmax(0,1fr)_324px]" : "xl:grid-cols-[248px_minmax(0,1fr)]"}`}>
        {/* Sidebar Navigation (desktop; mobile uses slide-over drawer + bottom bar) */}
        <aside className="hidden min-w-0 flex-col gap-4 lg:flex">
          <nav aria-label="Primary" className="panel-surface squircle flex flex-col gap-1 rounded-2xl p-2">
            {navGroups.map((group) => (
              <div key={group.title} className="flex flex-col gap-1">
                <div className="px-3 pb-0.5 pt-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">{group.title}</div>
                {group.items.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={"hint" in item ? item.hint : undefined}
                  aria-current={active ? "page" : undefined}
                  onClick={() => changeView(item.id)}
                  className={`relative flex min-h-10 items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition ${active
                      ? "border-blue-500/40 bg-gradient-to-r from-blue-500/20 to-indigo-500/10 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                      : "border-transparent bg-transparent text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                    }`}
                >
                  {active && (
                    <span
                      className="absolute inset-y-2 left-0 hidden w-0.5 rounded-full bg-blue-400 lg:block"
                      aria-hidden="true"
                    />
                  )}
                  <span className="flex items-center gap-2.5">
                    <Icon className={`h-4 w-4 shrink-0 ${active ? "text-blue-300" : "text-slate-500"}`} aria-hidden="true" />
                    <span className="whitespace-nowrap">{item.label}</span>
                  </span>
                  <span
                    className={`${NAV_COUNTED.has(item.id) && Number(item.count) > 0 ? "" : "hidden "}rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${active ? "bg-blue-500/25 text-blue-200" : "bg-white/[0.06] text-slate-400"
                      }`}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
              </div>
            ))}
          </nav>

          {/* Compact Runtime Summary Card */}
          <div className="panel-surface squircle hidden rounded-2xl p-4 lg:flex lg:flex-col lg:gap-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Runtime</span>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                online
              </span>
            </div>
            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Mode</span>
                <span className="font-mono text-slate-200">{status?.executionMode || "docker"}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Merge</span>
                <span className="font-mono text-violet-300">{status?.mergePolicy || "auto-low-risk"}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Cron</span>
                <span className="font-mono text-emerald-300">
                  {status?.cron?.direct ? "$0 direct" : status?.cron?.schedule || "—"}
                </span>
              </div>
            </div>
            <div className="border-t border-white/[0.07] pt-3 text-[11px] text-slate-400">
              <div className="font-semibold text-slate-300">Implementer chain</div>
              <div className="mt-0.5 font-mono text-blue-300">{status?.drivers?.implementer || "—"}</div>
              <div className="mt-2 font-semibold text-slate-300">Verifier chain</div>
              <div className="mt-0.5 font-mono text-emerald-300">{status?.drivers?.verifier || "—"}</div>
            </div>
          </div>
        </aside>

        {/* Main Workspace */}
        <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-col gap-5 outline-none [&>*]:min-w-0">
          {!showRightRail && (
            <div className="hidden xl:block">
              <McpLoginPrompt items={expiredMcp} busy={mcpSignInBusy} onSignIn={startMcpSignIn} />
            </div>
          )}
          {/* Status Toast (Polite Live Region) */}
          <div aria-live="polite" className="min-h-0">
            {toast && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs font-medium text-emerald-200 shadow-lg">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <span>{toast}</span>
              </div>
            )}
          </div>

          {/* VIEW 0: SDLC DESIGN (stages, durable workflows, security layers) */}
          {view === "overview" && (
            <SdlcSystemMap
              counts={{
                queued: plan?.eligible?.length ?? 0,
                implementing: livePipelines.filter((p) => p.phase === "implementing").length,
                gateA: livePipelines.filter((p) => p.phase === "gate_a").length,
                gateB: livePipelines.filter((p) => p.phase === "gate_b").length,
                openPrs: (status?.items || []).filter((it) => it.stage === "pr_open" || it.stage === "ready_for_review").length,
                deploying: (status?.items || []).filter((it) => it.stage === "merged" || it.stage === "monitoring_deploy").length,
                needsYou: (status?.items || []).filter((it) => it.stage === "needs_owner_approval").length,
                waiting: (status?.items || []).filter((it) => it.stage === "waiting_dependency").length,
                blocked: (status?.items || []).filter((it) => it.stage === "blocked").length,
              }}
            />
          )}
          {view === "overview" && (
            <details className="panel-surface squircle rounded-2xl p-4">
              <summary className="cursor-pointer text-sm font-semibold text-white">
                Reference: the seven stages in detail, durable workflows, security layers and rules
              </summary>
              <div className="mt-4">
            <SdlcLiveDiagram
              rules={status?.rules ?? null}
              onOpenRules={() => changeView("rules")}
              metrics={{
                planMessages: plannerMessages.length,
                planBusy: plannerBusy,
                draftSubtasks: plannerDraft?.subtasks?.length ?? 0,
                queuedCount: plan?.eligible?.length ?? 0,
                implementingIssues: livePipelines.filter((p) => p.phase === "implementing" && p.issueNumber > 0).map((p) => p.issueNumber),
                gateAIssues: livePipelines
                  .filter((p) => p.phase === "gate_a" && !fixerIssues.has(p.issueNumber))
                  .map((p) => p.issueNumber),
                bugbotIssues: livePipelines.filter((p) => p.phase === "bugbot" && p.issueNumber > 0).map((p) => p.issueNumber),
                buildFixingIssues: livePipelines
                  .filter((p) => (p.phase === "gate_a" || p.phase === "gate_b") && fixerIssues.has(p.issueNumber))
                  .map((p) => p.issueNumber),
                gateBIssues: livePipelines
                  .filter((p) => (p.phase === "gate_b" && !fixerIssues.has(p.issueNumber)) || p.phase === "creating_pr")
                  .map((p) => p.issueNumber),
                securityElevatedCount: livePipelines.filter((p) => p.securityElevated).length,
                secBlocks: (securityAudit?.secretBlocks ?? 0) + (securityAudit?.supplyChainBlocks ?? 0),
                secPassed: securityAudit?.securityReviewsPassed ?? 0,
                openPrIssues: (status?.items || [])
                  .filter((it) => it.stage === "pr_open" || it.stage === "ready_for_review")
                  .map((it) => it.prNumber || it.issueNumber),
                creatingPrCount: livePipelines.filter((p) => p.phase === "creating_pr").length,
                prReviewCount: (status?.items || []).filter(
                  (it) => it.stage === "pr_open" || it.stage === "ready_for_review"
                ).length,
                prGateBCount: livePipelines.filter((p) => p.phase === "pr_gate_b").length,
                prFixingCount: livePipelines.filter(
                  (p) => (p.phase === "pr_review" && fixerIssues.has(p.issueNumber)) || p.phase === "pr_gate_b"
                ).length,
                deployingCount: (status?.items || []).filter((it) => it.stage === "merged").length,
                monitoringCount: (status?.items || []).filter((it) => it.stage === "monitoring_deploy").length,
                deployedCount: (status?.items || []).filter((it) => it.stage === "deployed").length,
                evalRuns: evalsData?.evals?.totalRuns ?? 0,
                firstPassPct: evalsData?.evals?.firstPassRatePct ?? 0,
                lessonsCount: evalsData?.lessons?.length ?? 0,
                maintainDrift: Boolean(maintainReport && !maintainReport.ok),
                decisionsWaiting: (status?.items || []).filter((it) => it.stage === "needs_owner_approval" || it.stage === "blocked").length,
              }}
              onOpenWorkspace={(step) => {
                const map: Record<number, { target: ViewId; sectionId: string }> = {
                  1: { target: "planner", sectionId: "sdlc-stage-plan" },
                  2: { target: "planner", sectionId: "sdlc-stage-design" },
                  3: { target: "backlog", sectionId: "main-content" },
                  4: { target: "security", sectionId: "main-content" },
                  5: { target: "backlog", sectionId: "main-content" },
                  6: { target: "sdlc", sectionId: "sdlc-stage-deploy" },
                  7: { target: "sdlc", sectionId: "sdlc-stage-evals" },
                };
                const dest = map[step];
                if (!dest) return;
                changeView(dest.target);
                if (step === 1) setPlannerWorkspaceTab("chat");
                if (step === 2) {
                  setPlannerWorkspaceTab("plan");
                  setPlannerPreviewTab("spec");
                }
                window.setTimeout(() => {
                  document.getElementById(dest.sectionId)?.scrollIntoView({ behavior: "smooth", block: "start" });
                }, 60);
              }}
            />
              </div>
            </details>
          )}

          {/* Top KPI Strip + Active Execution Pipelines (Build view only) */}
          {view === "backlog" && (
            <>
              <DurableRuns />
              {status?.wip && status.wip.limit > 0 && status.wip.open.length >= status.wip.limit && (
                <div role="status" className="rounded-2xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-[12px] text-amber-100">
                  <div className="font-semibold">
                    New work is waiting: {status.wip.open.length} PR{status.wip.open.length === 1 ? " is" : "s are"} still open or not yet
                    deployed (limit {status.wip.limit}).
                  </div>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    {status.wip.open.map((it) => (
                      <a
                        key={it.issue}
                        href={it.pr && status?.wip?.repo ? `https://github.com/${status.wip.repo}/pull/${it.pr}` : undefined}
                        target="_blank"
                        rel="noreferrer"
                        className="rounded-md border border-amber-500/30 bg-black/20 px-2 py-0.5 font-mono text-[11px] text-amber-200 hover:text-white"
                        title={it.title}
                      >
                        #{it.issue}
                        {it.pr ? ` · PR #${it.pr}` : ""} · {it.stage.replaceAll("_", " ")}
                      </a>
                    ))}
                  </div>
                  {(() => {
                    const blocked = status.wip.open.filter((it) => it.stage === "blocked");
                    return blocked.length > 0 ? (
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] text-amber-200/90">Blocked after fix attempts:</span>
                        {blocked.map((it) => (
                          <button
                            key={`retry-${it.issue}`}
                            type="button"
                            className="btn"
                            disabled={approvingIssue === it.issue}
                            onClick={() => void handleApprove(it.issue, true)}
                            title="Reset the fixer's attempts and work on this PR now"
                          >
                            Retry #{it.issue}
                            {it.pr ? ` (PR #${it.pr})` : ""}
                          </button>
                        ))}
                        {blocked.length > 1 && (
                          <button
                            type="button"
                            className="btn"
                            disabled={approvingIssue !== null}
                            onClick={async () => {
                              for (const [idx, it] of blocked.entries()) await handleApprove(it.issue, idx === blocked.length - 1);
                            }}
                          >
                            Retry all {blocked.length}
                          </button>
                        )}
                      </div>
                    ) : null;
                  })()}
                  <div className="mt-1 text-[11px] text-amber-200/80">
                    Merge or close them, retry the blocked ones (or raise FACTORY_MAX_OPEN_PRS) and the factory picks up the next issue.
                  </div>
                </div>
              )}
              {status?.coordinator && (
                <CoordinatorBar coordinator={status.coordinator} onRun={() => void fetch("/api/coordinator/run", { method: "POST" }).then(() => flash("Coordinator started"))} />
              )}
              <div className="grid grid-cols-1 gap-3.5">
                {/* Multi-Epic Progress Card */}
                <div className="panel-surface-interactive squircle rounded-2xl p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Active Epics
                    </span>
                    <div className="flex items-center gap-1.5">
                      <span className="rounded-full bg-blue-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-300">
                        {epics.filter((ep) => ep.progress.total > 0 && ep.progress.completed < ep.progress.total).length} active
                      </span>
                      <Layers className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                    </div>
                  </div>
                  <div className="mt-2 flex items-baseline justify-between gap-2">
                    <span className="truncate font-mono text-lg font-bold tracking-tight text-white tabular-nums">
                      {plan?.epic ? `#${plan.epic.number} ${plan.epic.title.slice(0, 34)}` : "All Queued"}
                    </span>
                    <span className="shrink-0 font-mono text-xs font-semibold tabular-nums text-emerald-300">
                      {plan?.epic?.progress
                        ? `${plan.epic.progress.completed}/${plan.epic.progress.total} (${epicPct}%)`
                        : `${plan?.eligible?.length ?? 0} ready`}
                    </span>
                  </div>
                  <progress
                    value={epicPct}
                    max={100}
                    aria-label="Epic completion progress"
                    className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-emerald-400 [&::-webkit-progress-bar]:bg-slate-800/90 [&::-webkit-progress-value]:bg-gradient-to-r [&::-webkit-progress-value]:from-blue-500 [&::-webkit-progress-value]:to-emerald-400"
                  />
                  {(() => {
                    const openActiveEpics = epics.filter(
                      (ep) => ep.progress.total > 0 && ep.progress.completed < ep.progress.total
                    );
                    if (openActiveEpics.length <= 1) return null;
                    return (
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                        {openActiveEpics.slice(0, 6).map((ep) => {
                          const isCur = String(ep.number) === String(epic);
                          return (
                            <button
                              key={ep.number}
                              type="button"
                              onClick={() => setEpic(String(ep.number))}
                              title={ep.title}
                              className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold transition ${isCur
                                  ? "border-blue-400/60 bg-blue-500/20 text-blue-200"
                                  : "border-white/10 bg-white/[0.03] text-slate-400 hover:border-white/25 hover:text-slate-200"
                                }`}
                            >
                              #{ep.number} ({ep.progress.completed}/{ep.progress.total})
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* LIVE PIPELINE STEPPER BANNER (visible whenever any issue is actively executing) */}
              {livePipelines.length > 0 && (() => {
                const activeSelectedPipeline =
                  livePipelines.find((p) => p.key === selectedPipelineKey) || livePipelines[0];
                const selectedIssueStr = String(activeSelectedPipeline.issueNumber);
                const selectedPipelineWorkers = liveWorkers.filter(
                  (w) =>
                    w.issueNumber === activeSelectedPipeline.issueNumber ||
                    (w.issueNumber == null && livePipelines.length === 1)
                );
                const selectedPipelineLogs = (pipelineStreamLogs.length > 0 && String(pipelineStreamLogs[0]?.issue ?? "") === selectedIssueStr ? pipelineStreamLogs : logs)
                  .filter(
                    (entry) =>
                      String(entry.issue ?? "") === selectedIssueStr ||
                      (typeof entry.target === "string" &&
                        entry.target.includes(`-issue-${selectedIssueStr}/`))
                  )
                  .slice(-200);

                return (
                  <section className="squircle rounded-2xl border border-emerald-500/30 bg-gradient-to-b from-[#0d161b] to-[#0a0f18] p-5 shadow-[inset_0_1px_0_rgba(255,255,255,0.05),0_12px_36px_rgba(0,0,0,0.4)]">
                    <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
                          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                          <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-emerald-400" />
                        </span>
                        <h2 className="text-xs font-bold uppercase tracking-wider text-emerald-200">
                          Active Execution Pipelines
                        </h2>
                        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-emerald-200">
                          {livePipelines.length}/{maxSlots} slots
                        </span>
                        <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] font-medium text-emerald-300/80">
                          Auto-sync · 1.5s
                        </span>
                      </div>
                      <span className="text-xs text-slate-400">
                        Click any pipeline card to view its dedicated logs &amp; live worker output
                      </span>
                    </div>
                    <div ref={pipelinesListRef} className="grid grid-cols-1 gap-3.5 lg:grid-cols-2 [&>*]:min-w-0">
                      {livePipelines.map((p) => {
                        const showPrGateAB =
                          p.phase === "pr_gate_b" ||
                          Boolean(p.prFixTriggered) ||
                          /resolving \d+ review|after (?:review|conflict|CI) fix|Gate B \(Independent Verifier\) on/i.test(
                            p.currentStep || ""
                          );
                        const stages = showPrGateAB
                          ? ([
                              { id: "implementing", label: "1. Implement" },
                              { id: "gate_a", label: "2. Gate A" },
                              { id: "bugbot", label: "3. Bugbot" },
                              { id: "gate_b", label: "4. Gate B" },
                              { id: "creating_pr", label: "5. Open PR" },
                              { id: "pr_review", label: "6. PR Review" },
                              { id: "pr_gate_b", label: "7. Gate A + B" },
                              { id: "deploying", label: "8. PR Merge" },
                              { id: "monitoring_deploy", label: "9. Monitor" },
                              { id: "deployed", label: "10. Deployed" },
                            ] as const)
                          : ([
                              { id: "implementing", label: "1. Implement" },
                              { id: "gate_a", label: "2. Gate A" },
                              { id: "bugbot", label: "3. Bugbot" },
                              { id: "gate_b", label: "4. Gate B" },
                              { id: "creating_pr", label: "5. Open PR" },
                              { id: "pr_review", label: "6. PR Review" },
                              { id: "deploying", label: "7. PR Merge" },
                              { id: "monitoring_deploy", label: "8. Monitor" },
                              { id: "deployed", label: "9. Deployed" },
                            ] as const);
                        const normalizedPhase = p.phase === "awaiting_deploy" ? "pr_review" : p.phase;
                        const curIdx = stages.findIndex((s) => s.id === normalizedPhase);
                        const isSelected = activeSelectedPipeline.key === p.key;
                        const selectThis = () => {
                          setSelectedPipelineKey(p.key);
                          setLogIssueFilter(String(p.issueNumber));
                        };
                        return (
                          <div
                            key={p.key}
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            onClick={selectThis}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                selectThis();
                              }
                            }}
                            className={`cursor-pointer rounded-xl border p-4 text-left transition ${isSelected
                                ? "border-emerald-400/75 bg-[#0a131a] ring-1 ring-emerald-400/50 shadow-[0_0_24px_rgba(16,185,129,0.14)]"
                                : "border-white/[0.08] bg-surface-1 hover:border-white/20 hover:bg-[#0b111c]"
                              }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2">
                                  {p.issueNumber > 0 ? (
                                    <a
                                      href={`https://github.com/${p.repo}/issues/${p.issueNumber}`}
                                      target="_blank"
                                      rel="noreferrer"
                                      onClick={(e) => e.stopPropagation()}
                                      className="truncate text-sm font-semibold text-white hover:underline"
                                      title={`Open issue #${p.issueNumber} on GitHub: ${p.title}`}
                                    >
                                      #{p.issueNumber} {p.title}
                                    </a>
                                  ) : (
                                    <span className="truncate text-sm font-semibold text-white" title={p.title}>
                                      {p.title}
                                    </span>
                                  )}
                                  {(() => {
                                    // Once the PR exists, link it too.
                                    const tracked = (status?.items || []).find((it) => it.repo === p.repo && it.issueNumber === p.issueNumber);
                                    const prNum = tracked?.prNumber;
                                    if (!prNum) return null;
                                    return (
                                      <a
                                        href={tracked?.prUrl || `https://github.com/${p.repo}/pull/${prNum}`}
                                        target="_blank"
                                        rel="noreferrer"
                                        onClick={(e) => e.stopPropagation()}
                                        className="shrink-0 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-200 hover:underline"
                                        title={`Open PR #${prNum} on GitHub`}
                                      >
                                        PR #{prNum} ↗
                                      </a>
                                    );
                                  })()}
                                  {isSelected && (
                                    <span className="shrink-0 rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-emerald-300">
                                      Inspecting
                                    </span>
                                  )}
                                </div>
                                <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-400">
                                  <span className="truncate">{p.repo}</span>
                                  {p.activeDriver && (
                                    <span className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-violet-200">
                                      <Bot className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      <span className="truncate">{p.activeDriver}/{p.activeModel || "default"}</span>
                                    </span>
                                  )}
                                  {p.securityElevated && (
                                    <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-200">
                                      <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      Gate B-Sec
                                    </span>
                                  )}
                                </div>
                              </div>
                              <span
                                title={p.startedAt ? `Started at ${new Date(p.startedAt).toLocaleTimeString()}` : "Elapsed pipeline duration"}
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-cyan-400/30 bg-cyan-500/10 px-2 py-1 font-mono text-[11px] font-semibold tabular-nums text-cyan-200"
                              >
                                <Clock className="h-3 w-3 shrink-0 text-cyan-300" aria-hidden="true" />
                                {formatElapsedDuration(p.startedAt)}
                              </span>
                            </div>

                            <div
                              title={p.currentStep}
                              className="active-gate-glow mt-2.5 flex items-center gap-2 rounded-lg border border-emerald-400/45 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-emerald-200"
                            >
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-300" aria-hidden="true" />
                              <span className="min-w-0 truncate">{p.currentStep}</span>
                            </div>

                            {/* Every step by name, the current one highlighted; labels wrap instead of being cut off. */}
                            <ol className="mt-3.5 flex flex-wrap gap-1.5" aria-label="Pipeline progress">
                              {stages.map((st, idx) => {
                                const isDone = idx < curIdx;
                                const isActive = idx === curIdx;
                                const cls = isActive
                                  ? "active-gate-glow border-emerald-400/70 bg-emerald-500/20 text-emerald-100"
                                  : isDone
                                    ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300/90"
                                    : "border-white/[0.07] bg-white/[0.02] text-slate-500";
                                return (
                                  <li
                                    key={st.id}
                                    aria-current={isActive ? "step" : undefined}
                                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border px-2 py-1 text-[11px] font-semibold tracking-tight transition ${cls}`}
                                  >
                                    {isActive && (
                                      <span className="relative flex h-2 w-2 shrink-0" aria-hidden="true">
                                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
                                        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-300" />
                                      </span>
                                    )}
                                    {isDone && <span aria-hidden="true">✓</span>}
                                    <span>{st.label}</span>
                                  </li>
                                );
                              })}
                            </ol>
                            {(p.rulesLoaded !== undefined || p.semgrepFindings !== undefined || p.rulesChecked) && (
                              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]" aria-label="Rules applied to this issue">
                                <span className="font-semibold text-slate-400">Rules</span>
                                {p.rulesLoaded !== undefined && (
                                  <span className="rounded-md border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-slate-300" title="Project rules the implementer and fixers follow">
                                    Implement: {p.rulesLoaded} project rules
                                  </span>
                                )}
                                {p.semgrepFindings !== undefined && (
                                  <span
                                    className={`rounded-md border px-1.5 py-0.5 ${p.semgrepFindings > 0 ? "border-amber-500/35 bg-amber-500/10 text-amber-200" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"}`}
                                    title={p.semgrepFired?.join(", ") || "No new Semgrep findings"}
                                  >
                                    Bugbot: {p.semgrepFindings > 0 ? `${p.semgrepFindings} new finding${p.semgrepFindings === 1 ? "" : "s"} → fixer` : "clean"}
                                  </span>
                                )}
                                {p.rulesChecked && (
                                  <span
                                    className={`rounded-md border px-1.5 py-0.5 ${p.rulesCited?.length ? "border-rose-500/35 bg-rose-500/10 text-rose-200" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"}`}
                                    title={p.rulesCited?.join("; ") || "Gate B found no broken project rule"}
                                  >
                                    Gate B: {p.rulesCited?.length ? `broke "${p.rulesCited[0]}"${p.rulesCited.length > 1 ? ` +${p.rulesCited.length - 1}` : ""}` : "no rule broken"}
                                  </span>
                                )}
                              </div>
                            )}

                            {(p.reworkNote || (p.gateBDefects && p.gateBDefects.length > 0)) && (
                              <div className="mt-3 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] p-3 text-xs">
                                <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                                  <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-300" aria-hidden="true" />
                                  <span>{p.reworkNote || "Gate B fixing defects — will re-verify Gate A"}</span>
                                </div>
                                {p.gateBSummary && (
                                  <p className="mt-1 text-[11px] leading-relaxed text-amber-100/85">
                                    {p.gateBSummary}
                                  </p>
                                )}
                                {p.gateBDefects && p.gateBDefects.length > 0 && (
                                  <ul className="mt-2 space-y-1" role="list">
                                    {p.gateBDefects.map((d, i) => (
                                      <li key={`${d.file || "defect"}-${i}`} className="flex items-start gap-2 text-[11px] text-slate-200">
                                        <span className="mt-0.5 shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold uppercase text-amber-200">
                                          {d.severity}
                                        </span>
                                        <span className="min-w-0">
                                          {d.file && <code className="mr-1.5 text-amber-300">{d.file}</code>}
                                          {d.issue}
                                        </span>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </div>
                            )}

                            {p.checks.length > 0 && (
                              <div className="mt-3 flex flex-wrap gap-1.5 border-t border-white/[0.07] pt-3">
                                {p.checks.map((ck) => {
                                  const cls =
                                    ck.status === "running"
                                      ? "active-gate-glow border-emerald-400/75 bg-emerald-500/20 text-emerald-100"
                                      : ck.status === "passed"
                                        ? "border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-300"
                                        : ck.status === "failed"
                                          ? "border-rose-500/50 bg-rose-500/15 text-rose-200"
                                          : "border-white/[0.07] bg-white/[0.02] text-slate-500";
                                  return (
                                    <span
                                      key={ck.name}
                                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] tabular-nums ${cls}`}
                                    >
                                      {ck.status === "running" ? (
                                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-300" aria-hidden="true" />
                                      ) : ck.status === "passed" ? (
                                        <span aria-hidden="true">✓</span>
                                      ) : ck.status === "failed" ? (
                                        <span aria-hidden="true">✗</span>
                                      ) : (
                                        <span aria-hidden="true">·</span>
                                      )}
                                      <span>{ck.name}</span>
                                      {ck.durationMs != null && (
                                        <span className="opacity-75">{(ck.durationMs / 1000).toFixed(1)}s</span>
                                      )}
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* Isolated Live Logs & Worker Stream for the Selected Pipeline */}
                    <div className="mt-4 rounded-xl border border-white/[0.08] bg-surface-0 p-3.5">
                      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-bold text-emerald-300">
                            Pipeline #{activeSelectedPipeline.issueNumber} Live Stream
                          </span>
                          {activeSelectedPipeline.activeDriver && (
                            <span className="rounded bg-violet-500/15 px-2 py-0.5 font-mono text-[11px] text-violet-200">
                              {activeSelectedPipeline.activeDriver}/{activeSelectedPipeline.activeModel || "default"}
                            </span>
                          )}
                          <span className="text-[11px] text-slate-400">
                            {selectedPipelineLogs.length} events
                          </span>
                        </div>
                        <label htmlFor="pipeline-autoscroll" className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-semibold text-slate-300">
                          <input
                            id="pipeline-autoscroll"
                            type="checkbox"
                            checked={pipelineFollow}
                            onChange={(event) => {
                              const on = event.target.checked;
                              setPipelineFollow(on);
                              if (on && pipelineStreamRef.current) {
                                pipelineStreamRef.current.scrollTop = pipelineStreamRef.current.scrollHeight;
                              }
                            }}
                          />
                          Auto-scroll
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            setLogIssueFilter(selectedIssueStr);
                            changeView("agents");
                          }}
                          className="rounded-lg border border-white/10 bg-surface-3 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-surface-4"
                        >
                          Open Full Logs for #{activeSelectedPipeline.issueNumber}
                        </button>
                      </div>

                      {selectedPipelineWorkers.length > 0 && (
                        <div className="mb-2.5 flex flex-wrap items-center gap-2 rounded-lg border border-blue-500/20 bg-blue-500/[0.06] px-3 py-1.5 text-[11px]">
                          <span className="font-semibold text-blue-200">
                            {selectedPipelineWorkers[0].driver}/{selectedPipelineWorkers[0].model} ({selectedPipelineWorkers[0].role})
                          </span>
                          <span className="truncate font-mono text-cyan-300">
                            {selectedPipelineWorkers[0].currentAction}
                          </span>
                        </div>
                      )}

                      <div
                        ref={pipelineStreamRef}
                        role="region"
                        aria-label={`Live stream for pipeline ${activeSelectedPipeline.issueNumber}`}
                        onScroll={(event) => {
                          const el = event.currentTarget;
                          const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
                          const atEnd = gap < 48;
                          setPipelineFollow((prev) => (prev === atEnd ? prev : atEnd));
                        }}
                        className="factory-scroll max-h-[320px] space-y-1 overflow-y-auto font-mono text-[11px] leading-relaxed"
                        style={{ overflowAnchor: "none" }}
                      >
                        {selectedPipelineLogs.length === 0 ? (
                          <div className="py-4 text-center text-slate-500">
                            Waiting for log events from #{activeSelectedPipeline.issueNumber}…
                          </div>
                        ) : (
                          selectedPipelineLogs.map((entry, idx) => {
                            const time = formatLocalTime(entry.ts);
                            const { badges, message } = formatLogSummary(entry);
                            const lvlColor =
                              entry.level === "error"
                                ? "text-rose-400"
                                : entry.level === "warn"
                                  ? "text-amber-300"
                                  : "text-blue-400";
                            const msgColor =
                              entry.level === "error"
                                ? "text-rose-200"
                                : entry.level === "warn"
                                  ? "text-amber-200/90"
                                  : entry.event === "worker_thinking"
                                    ? "italic text-slate-400"
                                    : entry.event === "worker_tool"
                                      ? "text-cyan-300"
                                      : entry.event === "worker_tool_done"
                                        ? "text-emerald-300/90"
                                        : "text-slate-300";
                            return (
                              <div key={`${entry.ts}-${idx}`} className="grid grid-cols-[60px_42px_1fr] items-baseline gap-2 rounded px-1 py-0.5 hover:bg-white/[0.03]">
                                <span className="tabular-nums text-slate-500">{time}</span>
                                <span className={`font-bold uppercase ${lvlColor}`}>{entry.level}</span>
                                <div className="min-w-0 break-words">
                                  <span className="font-semibold text-slate-100">{entry.event}</span>
                                  {badges.map((b, bi) => (
                                    <span
                                      key={`${b}-${bi}`}
                                      className="ml-1.5 inline-block rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] font-semibold text-slate-200"
                                    >
                                      {b}
                                    </span>
                                  ))}
                                  {message && <span className={`ml-2 ${msgColor}`}>{message}</span>}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  </section>
                );
              })()}
            </>
          )}

          {/* VIEW 1: BACKLOG & TRACKED RUNS */}
          {view === "backlog" && (
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              {/* Eligible Backlog + Skipped */}
              <div className="flex flex-col gap-5">
                <section className="panel-surface squircle rounded-2xl p-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">Eligible Backlog</h2>
                    <span className="rounded-full border border-blue-500/35 bg-blue-500/15 px-2.5 py-0.5 text-xs font-semibold text-blue-300">
                      {plan?.eligible?.length ?? 0} ready
                    </span>
                  </div>
                  <ul className="factory-scroll flex max-h-[380px] flex-col gap-2.5 overflow-y-auto pr-1" role="list">
                    {(plan?.eligible || []).length === 0 ? (
                      <li className="rounded-xl border border-dashed border-white/10 p-5 text-center text-xs text-slate-400">
                        No eligible subtasks right now.
                      </li>
                    ) : (
                      (plan?.eligible || []).map((item) => (
                        <li
                          key={item.number}
                          className="rounded-xl border border-white/[0.07] bg-surface-2 p-3.5 transition hover:border-white/15"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <a
                              href={`https://github.com/${repoFull}/issues/${item.number}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-100 hover:text-blue-300"
                            >
                              <span>#{item.number} {item.title}</span>
                              {(item.unblocks ?? 0) > 0 && (
                                <span className="ml-1.5 rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-violet-200" title="Other queued issues depend on this one, so it is built first">
                                  builds first: unblocks {item.unblocks}
                                </span>
                              )}
                              <ExternalLink className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
                            </a>
                            <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stageBadgeClass(item.tier)}`}>
                              {item.tier}
                            </span>
                          </div>
                          <div className="mt-2 flex flex-wrap gap-1.5">
                            {item.labels.map((l) => (
                              <span key={l} className="rounded-md bg-white/[0.06] px-2 py-0.5 text-[11px] text-slate-400">
                                {l}
                              </span>
                            ))}
                          </div>
                        </li>
                      ))
                    )}
                  </ul>
                </section>

                <section className="panel-surface squircle rounded-2xl p-5">
                  <div className="mb-3 flex items-center justify-between">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">Skipped / Waiting</h2>
                    <span className="rounded-full border border-amber-500/35 bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-300">
                      {plan?.skipped?.length ?? 0}
                    </span>
                  </div>
                  <ul className="factory-scroll flex max-h-[280px] flex-col gap-2.5 overflow-y-auto pr-1" role="list">
                    {(plan?.skipped || []).length === 0 ? (
                      <li className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-400">
                        None skipped.
                      </li>
                    ) : (
                      (plan?.skipped || []).map((s) => (
                        <li key={s.number} className="rounded-xl border border-white/[0.07] bg-surface-2 p-3">
                          <div className="flex items-start justify-between gap-2">
                            <a
                              href={`https://github.com/${repoFull}/issues/${s.number}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-xs font-semibold text-slate-200 hover:text-blue-300"
                            >
                              #{s.number} {s.title}
                            </a>
                            <span className="shrink-0 rounded-full border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-300">
                              {s.reason}
                            </span>
                          </div>
                          {explainSkipReason(s) && (
                            <div className="mt-1.5 text-[11px] text-slate-400">
                              {explainSkipReason(s)}
                            </div>
                          )}
                        </li>
                      ))
                    )}
                  </ul>
                </section>
              </div>

              {/* Tracked Factory Runs with Reasons & Inline Approvals */}
              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">Tracked Factory Runs</h2>
                  <span className="rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-0.5 text-xs font-semibold text-slate-300">
                    {trackedItems.length} tracked
                  </span>
                </div>
                <ul ref={trackedListRef} className="factory-scroll flex max-h-[700px] flex-col gap-3 overflow-y-auto pr-1" role="list">
                  {trackedItems.length === 0 ? (
                    <li className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-slate-400">
                      No runs tracked yet. Click &ldquo;Run Next Subtask&rdquo; to start.
                    </li>
                  ) : (
                    trackedItems.map((it) => {
                      const needsAction = it.stage === "needs_owner_approval" || it.stage === "blocked";
                      // Only surface reason on stages that still need attention or are waiting —
                      // a cleared/stale "Gate A failed …" must not stick on gate_a_passed / Gate B.
                      const showReason =
                        Boolean(it.reason) &&
                        (needsAction || it.stage === "queued" || String(it.stage).startsWith("waiting"));
                      // Waiting on the owner: no details or buttons here, one link to Needs you, where it is handled.
                      if (needsAction && !it.deferred) {
                        return (
                          <li
                            key={`${it.repo}#${it.issueNumber}`}
                            id={`tracked-${it.issueNumber}`}
                            className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.05] px-4 py-3 ${focusIssue === it.issueNumber ? "ring-2 ring-amber-400/80" : ""}`}
                          >
                            <span className="min-w-0 text-sm font-semibold text-white">
                              <span className="font-mono text-slate-400">#{it.issueNumber}</span> {it.title}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setFocusIssue(it.issueNumber);
                                changeView("inbox");
                              }}
                              className="inline-flex shrink-0 items-center gap-1 text-xs font-semibold text-amber-200 hover:text-amber-100 hover:underline"
                            >
                              Open in Needs you →
                            </button>
                          </li>
                        );
                      }
                      return (
                        <li
                          key={`${it.repo}#${it.issueNumber}`}
                          id={`tracked-${it.issueNumber}`}
                          className={`rounded-xl border border-white/[0.08] bg-surface-2 p-4 transition-shadow ${focusIssue === it.issueNumber ? "ring-2 ring-amber-400/80" : ""}`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <a
                              href={`https://github.com/${it.repo}/issues/${it.issueNumber}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-sm font-semibold text-white hover:text-blue-300"
                            >
                              #{it.issueNumber} {it.title}
                            </a>
                            <span className={`shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${stageBadgeClass(displayStage(it) === "waiting to resume" ? "paused_rate_limit" : it.stage)}`}>
                              {displayStage(it)}
                            </span>
                          </div>

                          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                            {it.lastDriver && (
                              <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-200">
                                <Bot className="h-3 w-3" aria-hidden="true" />
                                {it.lastDriver}{it.lastModel ? `/${it.lastModel}` : ""}
                              </span>
                            )}
                            {it.branch && (
                              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-blue-300">
                                <GitBranch className="h-3 w-3" aria-hidden="true" />
                                {it.branch}
                              </span>
                            )}
                            {it.prUrl && (
                              <a href={it.prUrl} target="_blank" rel="noopener noreferrer" className="font-semibold text-emerald-300 hover:underline">
                                PR #{it.prNumber}
                              </a>
                            )}
                          </div>

                          {showReason && (
                            <div className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs leading-relaxed text-rose-100">
                              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-rose-300">
                                <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                                Details
                              </div>
                              <ReadableDetails text={it.reason ?? ""} />
                            </div>
                          )}

                          {it.deferred && (
                            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-500/40 bg-slate-500/10 px-3 py-2 text-xs">
                              <span className="text-slate-300">Deferred — an engineer set this aside</span>
                              <button
                                type="button"
                                disabled={approvingIssue === it.issueNumber}
                                onClick={() => void handleDeferIssue(it.issueNumber, false, it.repo)}
                                className="inline-flex min-h-8 items-center rounded-lg border border-white/15 bg-surface-3 px-3 py-1 text-xs font-semibold text-slate-100 hover:bg-surface-4 disabled:opacity-45"
                              >
                                Return to queue
                              </button>
                            </div>
                          )}

                          {mergeDraft?.issue === it.issueNumber && it.prNumber && (
                            <form
                              className="mt-3 rounded-lg border border-emerald-500/30 bg-emerald-500/[0.06] p-3"
                              onSubmit={(e) => {
                                e.preventDefault();
                                setMergeDraft({ ...mergeDraft, busy: true });
                                void fetch(`/api/issues/${it.issueNumber}/merge-anyway`, {
                                  method: "POST",
                                  headers: { "content-type": "application/json" },
                                  body: JSON.stringify({ repo: it.repo, reason: mergeDraft.reason }),
                                })
                                  .then(async (res) => {
                                    const data = await res.json().catch(() => ({}));
                                    flash(res.ok ? `Merged PR #${it.prNumber}${data.followUp ? `; findings tracked in #${data.followUp}` : ""}` : data.error || "Merge failed");
                                    setMergeDraft(res.ok ? null : { ...mergeDraft, busy: false });
                                  })
                                  .then(() => loadPlanAndStatus());
                              }}
                            >
                              <label htmlFor={`merge-reason-${it.issueNumber}`} className="block text-xs font-semibold text-emerald-100">
                                Merge PR #{it.prNumber} anyway
                              </label>
                              <p className="mt-0.5 text-[11px] text-slate-400">
                                Open review threads get this reason and are resolved, the findings go into a follow-up issue, and branch protection still applies.
                              </p>
                              <textarea
                                id={`merge-reason-${it.issueNumber}`}
                                value={mergeDraft.reason}
                                onChange={(e) => setMergeDraft({ ...mergeDraft, reason: e.target.value })}
                                rows={2}
                                className="mt-2 w-full rounded-md border border-white/10 bg-surface-2 px-2 py-1.5 text-xs text-slate-100"
                              />
                              <div className="mt-2 flex justify-end gap-2">
                                <button type="button" className="btn" onClick={() => setMergeDraft(null)} disabled={mergeDraft.busy}>
                                  Cancel
                                </button>
                                <button type="submit" className="btn btn-primary" disabled={mergeDraft.busy || !mergeDraft.reason.trim()}>
                                  {mergeDraft.busy ? "Merging…" : `Merge PR #${it.prNumber}`}
                                </button>
                              </div>
                            </form>
                          )}
                          {!it.deferred && !["deployed", "completed"].includes(it.stage) && (
                            <div className="mt-3 flex justify-end gap-2">
                              {it.prNumber && ["blocked", "needs_owner_approval", "pr_open", "ready_for_review"].includes(it.stage) && (
                                <button
                                  type="button"
                                  onClick={() => setMergeDraft({ issue: it.issueNumber, reason: "Accepted as open questions; tracked in a follow-up issue." })}
                                  className="inline-flex min-h-8 items-center rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20"
                                  title="Merge this PR despite open review findings"
                                >
                                  Merge anyway
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={approvingIssue === it.issueNumber}
                                onClick={() => void handleDeferIssue(it.issueNumber, true, it.repo)}
                                className="inline-flex min-h-8 items-center rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1 text-xs font-semibold text-slate-300 hover:bg-white/[0.08] disabled:opacity-45"
                              >
                                Defer for later
                              </button>
                            </div>
                          )}

                          {!it.deferred && ["implementing", "gate_a_passed", "gate_b_rework", "paused_rate_limit"].includes(it.stage) &&
                            !livePipelines.some((p) => p.issueNumber === it.issueNumber) && (
                              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] px-3 py-2 text-xs">
                                <span className="text-amber-200">
                                  Interrupted — worktree &amp; checkpoint preserved
                                </span>
                                <button
                                  type="button"
                                  disabled={approvingIssue === it.issueNumber || slotsFull}
                                  onClick={() => void handleResumeIssue(it.issueNumber, it.repo)}
                                  className="inline-flex min-h-8 items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-45"
                                >
                                  <Play className="h-3 w-3" aria-hidden="true" />
                                  Resume ({runDriver === "auto" ? "Auto" : runDriver})
                                </button>
                              </div>
                            )}

                          {needsAction && (
                            <div className="mt-3 border-t border-white/[0.08] pt-3">
                              <label
                                htmlFor={`approval-${it.issueNumber}`}
                                className="mb-1.5 block text-xs font-semibold text-slate-300"
                              >
                                Owner approval / instructions for #{it.issueNumber}
                              </label>
                              <textarea
                                id={`approval-${it.issueNumber}`}
                                value={approvalNotes[it.issueNumber] || ""}
                                onChange={(e) =>
                                  setApprovalNotes((prev) => ({ ...prev, [it.issueNumber]: e.target.value }))
                                }
                                placeholder="Enter decisions or instructions (posted to GitHub & sent to the coding LLM)..."
                                className="min-h-[64px] w-full resize-y rounded-lg border border-white/10 bg-[#090d16] p-2.5 text-xs text-slate-100 placeholder:text-slate-500"
                              />
                              <div className="mt-2 flex flex-wrap justify-end gap-2">
                                <button
                                  type="button"
                                  disabled={approvingIssue === it.issueNumber}
                                  onClick={() => void handleCloseIssue(it.issueNumber, false)}
                                  className="min-h-8 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
                                >
                                  Close Issue
                                </button>
                                <button
                                  type="button"
                                  disabled={approvingIssue === it.issueNumber}
                                  onClick={() => void handleCloseIssue(it.issueNumber, true)}
                                  className="min-h-8 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                                >
                                  Close &amp; Run Next
                                </button>
                                {!/already merged|in-repository deliverables/i.test(it.reason || "") && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={approvingIssue === it.issueNumber}
                                      onClick={() => void handleApprove(it.issueNumber, false)}
                                      title={it.prNumber && it.stage === "blocked" ? "Reset the fixer's attempts; it works on the PR again on the next pass" : undefined}
                                      className="min-h-8 rounded-lg border border-white/15 bg-surface-3 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-surface-4 disabled:opacity-50"
                                    >
                                      {it.prNumber && it.stage === "blocked" ? "Retry on next pass" : "Approve & Queue"}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={approvingIssue === it.issueNumber}
                                      onClick={() => void handleApprove(it.issueNumber, true)}
                                      className="min-h-8 rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                                    >
                                      {it.prNumber && it.stage === "blocked"
                                        ? `Retry fixing PR #${it.prNumber} now`
                                        : `Approve & Run (${runDriver === "auto" ? "Auto" : runDriver})`}
                                    </button>
                                    {it.prNumber && it.stage === "blocked" && (
                                      <p className="basis-full text-[11px] text-slate-400">
                                        The PR fixer stopped after its fix attempts. Retrying resets them and works on PR #{it.prNumber} again
                                        (it now reads the CI job logs and reproduces failures first). Instructions above are passed to it.
                                      </p>
                                    )}
                                  </>
                                )}
                              </div>
                            </div>
                          )}
                        </li>
                      );
                    })
                  )}
                </ul>
              </section>
            </div>
          )}

          {/* VIEW 2: LIVE AGENTS, SUBAGENTS & TERMINAL LOGS */}
          {view === "agents" && (
            <div id="sdlc-stage-build" className="scroll-mt-24 grid grid-cols-1 gap-5 xl:grid-cols-[0.9fr_1.3fr]">
              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                    Running Agents &amp; Subagents
                  </h2>
                  <span className="rounded-full border border-violet-500/35 bg-violet-500/15 px-2.5 py-0.5 text-xs font-semibold text-violet-200">
                    {liveWorkers.length} live
                  </span>
                </div>

                {liveWorkers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-slate-400">
                    No active worker containers right now. When a worker spawns internal subagents (Claude Agent/Task, Antigravity subagents), they appear live in this tree.
                  </div>
                ) : (
                  <ul ref={workersListRef} className="flex flex-col gap-3" aria-label="Running agents">
                    {liveWorkers.map((w) => (
                      <li key={w.id} className="rounded-xl border border-blue-500/30 bg-blue-500/[0.07] p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-2 text-xs font-bold text-white">
                            <Workflow className="h-4 w-4 text-blue-400" aria-hidden="true" />
                            {w.driver}/{w.model} · {w.role}
                            {w.issueNumber ? <span className="font-mono text-blue-200">#{w.issueNumber}</span> : null}
                            <span className="font-mono text-[11px] font-normal text-slate-400">{formatElapsed(w.startedAt)}</span>
                          </span>
                          <span className="rounded-full bg-blue-500/20 px-2 py-0.5 font-mono text-[11px] text-blue-200">
                            {w.currentAction}
                          </span>
                        </div>
                        {w.activity && w.activity.length > 0 && (
                          <div className="factory-scroll mt-2.5 max-h-[210px] space-y-1.5 overflow-y-auto rounded-lg border border-white/[0.06] bg-[#070b13] p-2.5 text-[11px]">
                            {w.activity.slice(-12).map((act, i) => (
                              <div key={`${act.ts}-${i}`} className="flex items-start gap-2 leading-snug">
                                <span className="shrink-0 font-mono text-[11px] text-slate-500">
                                  {formatLocalTime(act.ts)}
                                </span>
                                {act.kind === "thinking" ? (
                                  <span className="italic text-slate-400">💭 {act.text}</span>
                                ) : act.kind === "tool" ? (
                                  <span className="font-mono text-cyan-300">
                                    ⚙ {act.text}{act.detail ? <span className="text-slate-400"> {act.detail}</span> : null}
                                  </span>
                                ) : act.kind === "subagent" ? (
                                  <span className="font-semibold text-violet-300">
                                    ↳ {act.text}{act.detail ? ` — ${act.detail}` : ""}
                                  </span>
                                ) : (
                                  <span className="text-slate-200">{act.text}</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        {w.subagents.length > 0 && (
                          <ul className="mt-2.5 space-y-2 border-l border-violet-500/40 pl-3" aria-label="Subagents">
                            {w.subagents.map((s) => (
                              <li key={s.id} className="rounded-lg bg-surface-1 p-2.5 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-violet-200">
                                    ↳ {s.role} ({s.toolName})
                                  </span>
                                  <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stageBadgeClass(s.status)}`}>
                                    {s.status}
                                  </span>
                                </div>
                                {s.description && <p className="mt-1 text-[11px] text-slate-400">{s.description}</p>}
                              </li>
                            ))}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                )}

                {recentSubagents.length > 0 && (
                  <div className="mt-5">
                    <h3 className="mb-2 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      Recent Subagents ({recentSubagents.length})
                    </h3>
                    <ul className="factory-scroll flex max-h-[240px] flex-col gap-2 overflow-y-auto pr-1" role="list">
                      {recentSubagents
                        .slice()
                        .reverse()
                        .map((s) => (
                          <li key={s.id} className="rounded-lg border border-white/[0.07] bg-surface-2 p-2.5 text-xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-slate-200">
                                {s.driver} → {s.role}
                              </span>
                              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stageBadgeClass(s.status)}`}>
                                {s.status}
                              </span>
                            </div>
                            {s.description && <p className="mt-1 text-[11px] text-slate-400">{s.description}</p>}
                          </li>
                        ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">Live Factory Logs</h2>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {logIssues.length > 0 && (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setLogIssueFilter("all")}
                          className={`rounded-md px-2 py-1 text-[11px] font-semibold ${logIssueFilter === "all" ? "bg-violet-600 text-white" : "bg-white/[0.06] text-slate-400 hover:text-white"
                            }`}
                        >
                          All issues
                        </button>
                        {logIssues.map((iss) => (
                          <button
                            key={iss}
                            type="button"
                            onClick={() => setLogIssueFilter(iss)}
                            className={`rounded-md px-2 py-1 text-[11px] font-semibold ${logIssueFilter === iss ? "bg-violet-600 text-white" : "bg-white/[0.06] text-slate-400 hover:text-white"
                              }`}
                          >
                            #{iss}
                          </button>
                        ))}
                      </div>
                    )}
                    {(["all", "info", "warn", "error"] as const).map((lvl) => (
                      <button
                        key={lvl}
                        type="button"
                        onClick={() => setLogFilter(lvl)}
                        className={`rounded-md px-2 py-1 text-[11px] font-semibold uppercase ${logFilter === lvl ? "bg-blue-600 text-white" : "bg-white/[0.06] text-slate-400 hover:text-white"
                          }`}
                      >
                        {lvl}
                      </button>
                    ))}
                    <label htmlFor="autoscroll-toggle" className="inline-flex cursor-pointer items-center gap-1.5 text-slate-300">
                      <input
                        id="autoscroll-toggle"
                        type="checkbox"
                        checked={autoScroll}
                        onChange={(e) => setAutoScroll(e.target.checked)}
                      />
                      Auto-scroll
                    </label>
                    <button
                      type="button"
                      onClick={async () => {
                        if (!(await confirmDialog("Clear the log buffer?", { message: "This clears the recent logs for everyone viewing this factory.", confirmLabel: "Clear logs", danger: true }))) return;
                        await fetch("/api/logs/clear", { method: "POST" });
                        await loadLogs();
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.05] px-2 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/10"
                    >
                      <Trash2 className="h-3 w-3" aria-hidden="true" />
                      Clear
                    </button>
                  </div>
                </div>

                <div
                  ref={logBoxRef}
                  className="factory-scroll h-[60vh] max-h-[520px] min-h-[280px] overflow-y-auto rounded-xl border border-white/[0.08] bg-surface-0 p-3 font-mono text-xs leading-relaxed"
                >
                  {filteredLogs.length === 0 ? (
                    <div className="p-6 text-center text-slate-500">No log events matching filter.</div>
                  ) : (
                    filteredLogs.map((entry, idx) => {
                      const time = formatLocalTime(entry.ts);
                      const { badges, message } = formatLogSummary(entry);
                      const lvlColor =
                        entry.level === "error"
                          ? "text-rose-400"
                          : entry.level === "warn"
                            ? "text-amber-300"
                            : "text-blue-400";
                      const msgColor =
                        entry.level === "error"
                          ? "text-rose-200"
                          : entry.level === "warn"
                            ? "text-amber-200/90"
                            : entry.event === "worker_thinking"
                              ? "italic text-slate-400"
                              : entry.event === "worker_tool"
                                ? "text-cyan-300"
                                : entry.event === "worker_tool_done"
                                  ? "text-emerald-300/90"
                                  : "text-slate-300";
                      return (
                        <div key={`${entry.ts}-${idx}`} className="grid grid-cols-[64px_44px_1fr] items-baseline gap-2 rounded px-1.5 py-1 hover:bg-white/[0.03]">
                          <span className="tabular-nums text-slate-500">{time}</span>
                          <span className={`font-bold uppercase ${lvlColor}`}>{entry.level}</span>
                          <div className="min-w-0 break-words">
                            <span className="font-semibold text-slate-100">{entry.event}</span>
                            {badges.map((b, bi) => (
                              <span
                                key={`${b}-${bi}`}
                                className="ml-1.5 inline-block rounded bg-white/[0.07] px-1.5 py-0.5 text-[11px] font-semibold text-slate-200"
                              >
                                {b}
                              </span>
                            ))}
                            {message && <span className={`ml-2 ${msgColor}`}>{message}</span>}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </section>
            </div>
          )}

          {/* VIEW 3: AGENT SHELL & APPROVALS */}
          {view === "shell" && (
            <section className="squircle flex flex-col gap-4 rounded-2xl border border-white/[0.08] bg-[#0d121d] p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-bold text-white">Subscription Agent Shell</h2>
                  <p className="text-xs text-slate-400">
                    Talk directly to the exact LLM coding your issue ($0 metered API) or run{" "}
                    <code className="text-blue-300">/focus epic 1128</code>,{" "}
                    <code className="text-blue-300">/focus issue 538</code>,{" "}
                    <code className="text-blue-300">/approve 538 &lt;decision&gt;</code>.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor="shell-target-agent" className="text-xs font-medium text-slate-400">
                    Active Agent
                  </label>
                  <select
                    id="shell-target-agent"
                    value={shellTargetIssue}
                    onChange={(e) => setShellTargetIssue(e.target.value)}
                    className="min-h-9 max-w-[260px] rounded-lg border border-white/10 bg-surface-2 px-3 py-1.5 text-xs font-semibold text-slate-100"
                  >
                    <option value="">General ({repo} repo)</option>
                    {livePipelines.map((p) => (
                      <option key={p.key} value={String(p.issueNumber)}>
                        ● #{p.issueNumber} ({p.activeDriver || "auto"} · {p.phase})
                      </option>
                    ))}
                  </select>
                  <label htmlFor="shell-driver" className="text-xs font-medium text-slate-400">
                    LLM
                  </label>
                  <select
                    id="shell-driver"
                    value={shellDriver}
                    onChange={(e) => setShellDriver(e.target.value)}
                    className="min-h-9 rounded-lg border border-white/10 bg-surface-2 px-3 py-1.5 text-xs font-semibold text-slate-100"
                  >
                    <option value="auto">Auto (exact coding LLM → failover)</option>
                    <option value="claude">Claude Code</option>
                    <option value="antigravity">Antigravity Pro</option>
                    <option value="cursor">Cursor CLI</option>
                    <option value="devin">Devin CLI</option>
                  </select>
                </div>
              </div>

              {livePipelines.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-400">Send to:</span>
                  <button
                    type="button"
                    onClick={() => setShellTargetIssue("")}
                    className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold transition ${shellTargetIssue === ""
                        ? "border-blue-500/45 bg-blue-500/20 text-blue-200"
                        : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200"
                      }`}
                  >
                    General
                  </button>
                  {livePipelines.map((p) => {
                    const active = shellTargetIssue === String(p.issueNumber);
                    return (
                      <button
                        key={p.key}
                        type="button"
                        onClick={() => setShellTargetIssue(String(p.issueNumber))}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-mono text-[11px] font-semibold transition ${active
                            ? "border-emerald-500/45 bg-emerald-500/20 text-emerald-200"
                            : "border-white/10 bg-white/[0.03] text-slate-300 hover:border-emerald-500/30 hover:text-white"
                          }`}
                      >
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                        #{p.issueNumber} · {p.activeDriver || "auto"}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                {[
                  { label: "Focus Epic #541", cmd: "/focus epic 541" },
                  { label: "Focus Epic #1128", cmd: "/focus epic 1128" },
                  { label: "Audit #537 status", cmd: "Summarize what is left on #537 in this repo." },
                ].map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    onClick={() => setShellInput(chip.cmd)}
                    className="rounded-full border border-white/10 bg-white/[0.04] px-3 py-1 text-xs text-slate-300 hover:border-blue-500/40 hover:text-white"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>

              <div
                ref={chatBoxRef}
                className="factory-scroll flex h-[430px] flex-col gap-3 overflow-y-auto rounded-xl border border-white/[0.08] bg-surface-0 p-4 text-xs"
              >
                {shellMessages.length === 0 ? (
                  <div className="my-auto text-center text-slate-500">
                    Ask your subscription agent anything about <span className="font-mono text-slate-300">{repoFull}</span>, or run a <span className="font-mono text-blue-300">/focus</span> or <span className="font-mono text-emerald-300">/approve</span> command.
                  </div>
                ) : (
                  shellMessages.map((m, idx) => (
                    <div
                      key={`${m.ts}-${idx}`}
                      className={`max-w-[90%] whitespace-pre-wrap break-words rounded-xl px-3.5 py-2.5 leading-relaxed ${m.role === "user"
                          ? "self-end bg-blue-600/25 border border-blue-500/40 text-blue-50"
                          : m.role === "system"
                            ? "self-start bg-emerald-500/10 border border-emerald-500/30 text-emerald-200"
                            : "self-start bg-surface-2 border border-white/[0.08] text-slate-100"
                        }`}
                    >
                      <div className="mb-1 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                        {m.role} {m.driver ? `· ${m.driver}` : ""}
                      </div>
                      {m.text}
                    </div>
                  ))
                )}
              </div>

              <form onSubmit={handleShellSubmit} className="flex flex-wrap gap-2">
                <label htmlFor="shell-input" className="sr-only">
                  Message or command for Agent Shell
                </label>
                <input
                  id="shell-input"
                  type="text"
                  value={shellInput}
                  onChange={(e) => setShellInput(e.target.value)}
                  placeholder="Ask agent, or type: /focus epic 1128 · /focus issue 538 · /approve 538 <decision>"
                  className="min-h-10 min-w-[240px] flex-1 rounded-xl border border-white/10 bg-[#090d16] px-3.5 py-2 text-xs text-slate-100 placeholder:text-slate-500"
                />
                <button
                  type="submit"
                  disabled={shellBusy || !shellInput.trim()}
                  className="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-45"
                >
                  <Send className="h-3.5 w-3.5" aria-hidden="true" />
                  {shellBusy ? "Thinking..." : "Send"}
                </button>
              </form>
            </section>
          )}

          {/* VIEW 4: INTERACTIVE FRONTIER RESEARCH & PLANNING STUDIO (FLAT TAB ARCHITECTURE) */}
          {view === "planner" && (
            <div className="flex flex-col gap-4">
              {plannerLinkedIssue && (
                <DecisionBar
                  issue={plannerLinkedIssue}
                  repo={repo}
                  repoFull={repoFull}
                  lastAnswer={[...plannerMessages].reverse().find((m) => m.role === "assistant")?.text || ""}
                  onDone={(message) => {
                    flash(message);
                    void loadPlannerChat();
                    void loadPlanAndStatus();
                  }}
                  onAskDraft={() =>
                    void sendPlannerMessage(
                      `Draft a revised plan (epic and subtasks) that replaces #${plannerLinkedIssue.number}, based on our discussion. Keep each subtask small and declare dependencies.`
                    )
                  }
                />
              )}
              {/* Top Middle Workspace Tab Bar */}
              <div
                role="tablist"
                aria-label="Research and Planning workspace tabs"
                className="panel-surface squircle flex flex-wrap items-center justify-between gap-2 rounded-2xl p-2"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={plannerWorkspaceTab === "chat"}
                    onClick={() => setPlannerWorkspaceTab("chat")}
                    className={`inline-flex min-h-9 items-center gap-2 rounded-xl border px-3.5 py-1.5 text-xs font-semibold transition ${plannerWorkspaceTab === "chat"
                        ? "border-violet-500/45 bg-gradient-to-r from-violet-500/20 to-indigo-500/15 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                        : "border-transparent text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                      }`}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-violet-300" aria-hidden="true" />
                    <span>Interactive Research &amp; Architecture Chat</span>
                    <span className="rounded-full bg-white/[0.08] px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-200">
                      {plannerMessages.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="tab"
                    aria-selected={plannerWorkspaceTab === "plan"}
                    onClick={() => setPlannerWorkspaceTab("plan")}
                    className={`inline-flex min-h-9 items-center gap-2 rounded-xl border px-3.5 py-1.5 text-xs font-semibold transition ${plannerWorkspaceTab === "plan"
                        ? "border-emerald-500/45 bg-gradient-to-r from-emerald-500/20 to-teal-500/15 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                        : "border-transparent text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                      }`}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-300" aria-hidden="true" />
                    <span>Draft Plan &amp; Owner Approval</span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold ${plannerPublished?.epic
                          ? "bg-emerald-500/25 text-emerald-200"
                          : plannerDraft
                            ? "bg-amber-500/25 text-amber-200"
                            : "bg-white/[0.08] text-slate-400"
                        }`}
                    >
                      {plannerPublished?.epic
                        ? `#${plannerPublished.epic.number}`
                        : plannerDraft
                          ? `${plannerDraft.subtasks?.length ?? 0} ready`
                          : "empty"}
                    </span>
                  </button>
                </div>

              </div>

              {/* TAB 1: Full-Width Slack-Style Interactive Research Chat */}
              {plannerWorkspaceTab === "chat" && (
                <div className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                  {(() => {
                    const current = plannerThreads.find((t) => t.active);
                    const btn = "btn lg:hidden";
                    return (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          aria-label="Conversation"
                          value={current?.id || ""}
                          disabled={plannerBusy || plannerThreads.length < 2}
                          onChange={(e) => void plannerThreadAction(`/api/planner/threads/${e.target.value}/open`, "POST")}
                          className="select-control max-w-[18rem] truncate lg:hidden"
                        >
                          {plannerThreads.length === 0 && <option value="">New conversation</option>}
                          {plannerThreads.map((t) => (
                            <option key={t.id} value={t.id}>
                              {t.title}
                              {t.hasDraft ? " · draft" : ""}
                              {t.published ? " · published" : ""}
                            </option>
                          ))}
                        </select>
                        <button type="button" className={btn} disabled={plannerBusy} onClick={() => void plannerThreadAction("/api/planner/threads", "POST", { repo })}>
                          + New chat
                        </button>
                        {current?.id && (
                          <>
                            <button
                              type="button"
                              className={btn}
                              onClick={async () => {
                                const title = await promptDialog("Rename conversation", current.title, { confirmLabel: "Rename" });
                                if (title?.trim()) void plannerThreadAction(`/api/planner/threads/${current.id}`, "PATCH", { title });
                              }}
                            >
                              Rename
                            </button>
                            <button
                              type="button"
                              className={`${btn} btn-danger`}
                              disabled={plannerBusy}
                              onClick={async () => {
                                if (await confirmDialog(`Delete "${current.title}"?`, { message: "This cannot be undone.", confirmLabel: "Delete", danger: true })) {
                                  void plannerThreadAction(`/api/planner/threads/${current.id}`, "DELETE");
                                }
                              }}
                            >
                              Delete
                            </button>
                          </>
                        )}
                        {plannerEditing && <span className="text-amber-300">Editing your last message: send to replace it</span>}
                      </div>
                    );
                  })()}
                  <label className="flex items-center gap-1">
                    Mode
                    <select
                      value={plannerMode}
                      onChange={(e) => setPlannerMode(e.target.value === "quick" ? "quick" : "deep")}
                      className="select-control"
                    >
                      <option value="deep">Deep research + plan</option>
                      <option value="quick">Quick answer</option>
                    </select>
                  </label>
                  {plannerBusy && plannerActivity && <span className="truncate text-sky-300">Now: {plannerActivity}</span>}
                </div>
              )}
              {plannerWorkspaceTab === "chat" && (
                <div className="lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-3">
                  <ConversationList
                    threads={plannerThreads}
                    busy={plannerBusy}
                    onNew={() => void plannerThreadAction("/api/planner/threads", "POST", { repo })}
                    onOpen={(id) => void plannerThreadAction(`/api/planner/threads/${id}/open`, "POST")}
                    onRename={(id, title) => void plannerThreadAction(`/api/planner/threads/${id}`, "PATCH", { title })}
                    onDelete={async (id, title) => {
                      if (await confirmDialog(`Delete "${title}"?`, { message: "This cannot be undone.", confirmLabel: "Delete", danger: true })) {
                        void plannerThreadAction(`/api/planner/threads/${id}`, "DELETE");
                      }
                    }}
                  />
                <PlannerSlackChat
                  repo={repo}
                  messages={plannerMessages}
                  input={plannerInput}
                  onInputChange={setPlannerInput}
                  onSend={sendPlannerMessage}
                  onStop={async () => {
                    try {
                      const res = await fetch("/api/planner/chat/stop", { method: "POST" });
                      const data = await res.json().catch(() => null);
                      setPlannerBusy(false);
                      setPlannerLiveStream(null);
                      if (data?.messages) setPlannerMessages(data.messages);
                      flash("Stopped research generation");
                    } catch {
                      setPlannerBusy(false);
                      setPlannerLiveStream(null);
                    }
                  }}
                  busy={plannerBusy}
                  liveStream={plannerLiveStream}
                  onRetry={() => void retryPlanner()}
                  onEditLast={(text) => {
                    setPlannerInput(text);
                    setPlannerEditing(true);
                  }}
                  frontierDriver={plannerFrontier.driver}
                  frontierModel={plannerFrontier.model}
                  hasDraft={Boolean(plannerDraft)}
                  draftSubtaskCount={plannerDraft?.subtasks?.length ?? 0}
                  onOpenDraftTab={() => setPlannerWorkspaceTab("plan")}
                />
                </div>
              )}

              {/* TAB 2: Full-Width Draft Plan Review & Human Approval Gate */}
              {plannerWorkspaceTab === "plan" && (
                <section id="sdlc-stage-design" role="tabpanel" className="scroll-mt-24 panel-surface squircle flex min-h-[640px] flex-col overflow-hidden rounded-2xl">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] px-5 py-3.5">
                    <div>
                      <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                        Draft Plan &amp; Owner Approval
                      </h2>
                      <p className="mt-0.5 text-[11px] text-slate-400">
                        Review proposed Epic, subtasks, <code className="text-slate-300">intent.md</code> &amp; <code className="text-slate-300">spec.md</code> before creating GitHub issues.
                      </p>
                    </div>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${plannerPublished?.epic
                          ? stageBadgeClass("completed")
                          : plannerDraft
                            ? stageBadgeClass("needs_owner_approval")
                            : "border-white/10 bg-white/[0.04] text-slate-400"
                        }`}
                    >
                      {plannerPublished?.epic
                        ? `Published #${plannerPublished.epic.number}`
                        : plannerDraft
                          ? "Ready for Approval"
                          : "Awaiting Draft"}
                    </span>
                  </div>

                  {!plannerDraft ? (
                    <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                      <div className="max-w-xs space-y-2">
                        <p className="text-xs font-semibold text-slate-300">No draft plan generated yet</p>
                        <p className="text-[11px] text-slate-500">
                          Chat with the researcher on the left until you align on an approach, then click <strong>Draft Epic &amp; Subtasks Plan</strong> to review and approve it here.
                        </p>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="border-b border-white/[0.07] bg-white/[0.02] px-5 py-3">
                        <div className="text-xs font-bold text-white">{plannerDraft.epic?.title}</div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                          <span>{plannerDraft.subtasks?.length ?? 0} atomic subtasks</span>
                          {plannerDraft.driver && (
                            <span className="font-mono text-violet-300">
                              · {plannerDraft.driver}/{plannerDraft.model || "frontier"}
                            </span>
                          )}
                        </div>
                        <div className="mt-2.5 flex items-center gap-1.5">
                          {(
                            [
                              { id: "subtasks", label: `Subtasks (${plannerDraft.subtasks?.length ?? 0})` },
                              { id: "intent", label: "intent.md" },
                              { id: "spec", label: "spec.md" },
                            ] as const
                          ).map((t) => (
                            <button
                              key={t.id}
                              type="button"
                              onClick={() => setPlannerPreviewTab(t.id)}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition ${plannerPreviewTab === t.id
                                  ? "border-violet-500/40 bg-violet-500/20 text-violet-200"
                                  : "border-white/10 bg-white/[0.03] text-slate-400 hover:text-slate-200"
                                }`}
                            >
                              {t.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="factory-scroll flex-1 overflow-y-auto p-4 text-xs">
                        {plannerPreviewTab === "subtasks" && (
                          <PlanDraftEditor
                            draft={plannerDraft as never}
                            disabled={plannerBusy || plannerPublishing || Boolean(plannerPublished?.epic)}
                            onSaved={(draft) => setPlannerDraft(draft as never)}
                            onRegenerate={(instruction) => void sendPlannerMessage(instruction)}
                            published={plannerPublished as never}
                          />
                        )}
                        {plannerPreviewTab === "intent" && (
                          <div className="whitespace-pre-wrap rounded-xl border border-white/[0.07] bg-surface-1 p-3.5 text-[11px] leading-relaxed text-slate-300">
                            {plannerDraft.intent_md || "No intent.md provided in this draft."}
                          </div>
                        )}
                        {plannerPreviewTab === "spec" && (
                          <div className="whitespace-pre-wrap rounded-xl border border-white/[0.07] bg-surface-1 p-3.5 text-[11px] leading-relaxed text-slate-300">
                            {plannerDraft.spec_md || "No spec.md provided in this draft."}
                          </div>
                        )}
                      </div>

                      {/* Explicit Approval Action Footer */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.08] bg-surface-1/90 px-4 py-3">
                        {plannerPublished?.epic?.url ? (
                          <a
                            href={plannerPublished.epic.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300 hover:underline"
                          >
                            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                            Published Epic #{plannerPublished.epic.number} ({plannerPublished.subtasks?.length ?? 0} subtasks)
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                          </a>
                        ) : (
                          <span className="text-[11px] text-slate-400">
                            Edit subtasks above, or ask in chat for bigger changes.
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={plannerPublishing || plannerBusy || Boolean(plannerPublished?.epic)}
                          onClick={() => void handleApprovePublishPlan()}
                          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-gradient-to-r from-emerald-600 to-teal-600 px-4 py-1.5 text-xs font-semibold text-white shadow-[0_4px_16px_rgba(16,185,129,0.3)] ring-1 ring-white/15 transition hover:from-emerald-500 hover:to-teal-500 disabled:opacity-45"
                        >
                          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                          {plannerPublishing
                            ? "Publishing to GitHub..."
                            : plannerPublished?.epic
                              ? "Approved & Published"
                              : "Approve & Publish to GitHub"}
                        </button>
                      </div>
                    </>
                  )}
                </section>
              )}
            </div>
          )}

          {/* VIEW 5: DEPLOYS, EVALS & MAINTAIN */}
          {view === "sdlc" && (
            <div className="flex flex-col gap-5">

              {/* Phase 5: Post-Merge Deployment Watcher */}
              <section id="sdlc-stage-deploy" className="scroll-mt-24 panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-md border border-blue-500/35 bg-blue-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-300">
                        PHASE 5
                      </span>
                      <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                        Post-Merge Deployment Watcher &amp; Live Canary
                      </h2>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Automatically tracks <code className="text-slate-200">deploy*</code> workflows on <code className="text-slate-200">main</code> after every PR merge and runs live canary probes before advancing.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleShepherd}
                    className="rounded-lg border border-white/10 bg-surface-3 px-3 py-1.5 text-[11px] font-semibold text-slate-200 transition hover:border-white/25 hover:bg-surface-4"
                  >
                    Poll Deploys Now
                  </button>
                </div>
                {(() => {
                  // Every post-merge state, newest first (monitoring and unverified deploys were hidden before).
                  const deployTracked = (status?.items || [])
                    .filter((it) => ["merged", "monitoring_deploy", "deploy_failed", "deploy_unverified", "deploy_skipped", "deployed"].includes(it.stage))
                    .sort((a, b) =>
                      String((b as Record<string, any>).mergedAt || (b as Record<string, any>).updatedAt || "").localeCompare(
                        String((a as Record<string, any>).mergedAt || (a as Record<string, any>).updatedAt || "")
                      )
                    );
                  const deployLabel: Record<string, string> = {
                    merged: "deploying",
                    monitoring_deploy: "monitoring",
                    deploy_failed: "deploy failed",
                    deploy_unverified: "not verified",
                    deploy_skipped: "no deploy run",
                    deployed: "deployed",
                  };
                  const deployBadge = (stage: string) =>
                    stage === "deployed"
                      ? stageBadgeClass("completed")
                      : stage === "deploy_failed"
                        ? stageBadgeClass("failed")
                        : stage === "deploy_unverified"
                          ? "bg-amber-500/15 text-amber-200 border-amber-500/35"
                          : stage === "deploy_skipped"
                            ? "bg-slate-500/15 text-slate-300 border-slate-500/35"
                            : stageBadgeClass("running");
                  const ago = (iso?: string) => {
                    const ms = Date.now() - Date.parse(iso || "");
                    if (!Number.isFinite(ms) || ms < 0) return "";
                    const min = Math.round(ms / 60_000);
                    return min < 60 ? `${min}m ago` : min < 2880 ? `${Math.round(min / 60)}h ago` : `${Math.round(min / 1440)}d ago`;
                  };
                  if (deployTracked.length === 0) {
                    return (
                      <p className="rounded-xl border border-dashed border-white/10 p-3.5 text-center text-xs text-slate-400">
                        No merged PRs awaiting or recently verified for deployment yet.
                      </p>
                    );
                  }
                  return (
                    <>
                    <ul ref={deployListRef} className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3" role="list">
                      {deployTracked.slice(0, 9).map((it) => (
                        <li
                          key={`${it.repo}#${it.issueNumber}`}
                          className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-surface-2/90 px-3 py-2.5 text-xs"
                        >
                          <div className="min-w-0">
                            <div className="font-mono font-semibold text-slate-100">
                              #{it.issueNumber}
                              {it.prNumber ? (
                                <a
                                  href={`https://github.com/${it.repo}/pull/${it.prNumber}`}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="ml-1 text-blue-300 hover:text-blue-200"
                                >
                                  · PR #{it.prNumber}
                                </a>
                              ) : null}
                            </div>
                            <div className="truncate text-[11px] text-slate-400">{it.title || it.repo}</div>
                            <div className="text-[11px] text-slate-500">
                              {ago((it as Record<string, any>).mergedAt || (it as Record<string, any>).updatedAt)}
                            </div>
                          </div>
                          <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${deployBadge(it.stage)}`}>
                            {deployLabel[it.stage] || it.stage.replaceAll("_", " ")}
                          </span>
                        </li>
                      ))}
                    </ul>
                    {deployTracked.length > 9 && (
                      <p className="mt-2 text-[11px] text-slate-500">+{deployTracked.length - 9} older deploys not shown</p>
                    )}
                    </>
                  );
                })()}
              </section>

              <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
                {/* Phase 6: Production Control Bands & Maintain Monitor */}
                <section id="sdlc-stage-maintain" className="scroll-mt-24 panel-surface squircle rounded-2xl p-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                        Phase 6 · Maintain Control Bands (<code className="text-emerald-300">bands.yaml</code>)
                      </h2>
                      <p className="mt-0.5 text-xs text-slate-400">
                        Max latency: {evalsData?.bands?.maxLatencyMs ?? 2500}ms · Auto-files remediation issues on drift
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={maintainBusy}
                        onClick={() => void runMaintainCheck(false)}
                        className="rounded-lg border border-white/10 bg-surface-3 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-surface-4 disabled:opacity-50"
                      >
                        {maintainBusy ? "Probing..." : "Run Live Check"}
                      </button>
                      <button
                        type="button"
                        disabled={maintainBusy}
                        onClick={() => void runMaintainCheck(true)}
                        className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        Check &amp; File Issues
                      </button>
                    </div>
                  </div>
                  {maintainReport ? (
                    <ul className="space-y-2" role="list">
                      {maintainReport.reports.map((r) => (
                        <li key={r.service} className="rounded-xl border border-white/[0.07] bg-surface-2 px-3 py-2.5 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono font-semibold text-slate-100">{r.service}</span>
                            <div className="flex items-center gap-2">
                              <span className="font-mono text-[11px] text-slate-400">{r.durationMs}ms</span>
                              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${r.verdict === "PASS" ? stageBadgeClass("completed") : stageBadgeClass("failed")}`}>
                                {r.verdict}
                              </span>
                            </div>
                          </div>
                          {r.verdict !== "PASS" && r.reasons?.[0] && (
                            <p className="mt-1 break-all font-mono text-[11px] text-rose-200/90">{r.reasons[0]}</p>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-slate-400">
                      Click <strong>Run Live Check</strong> to probe live deployed services against <code className="text-slate-300">config/bands.yaml</code>.
                    </p>
                  )}
                </section>

                {/* Phase 4: Factory Evals & Cross-Issue Lessons */}
                <section id="sdlc-stage-evals" className="scroll-mt-24 panel-surface squircle rounded-2xl p-5">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                      Phase 4 · Factory Evals &amp; Learned Repo Lessons
                    </h2>
                    <button
                      type="button"
                      onClick={() => void loadEvals()}
                      className="rounded-lg border border-white/10 bg-surface-3 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-surface-4"
                    >
                      Refresh
                    </button>
                  </div>
                  <div className="mb-3 grid grid-cols-4 gap-2 text-center">
                    <div className="rounded-lg border border-white/[0.07] bg-surface-2 p-2">
                      <div className="text-base font-bold text-white">{evalsData?.evals?.totalRuns ?? 0}</div>
                      <div className="text-[11px] text-slate-400">Runs</div>
                    </div>
                    <div className="rounded-lg border border-white/[0.07] bg-surface-2 p-2">
                      <div className="text-base font-bold text-emerald-300">{evalsData?.evals?.firstPassRatePct ?? 0}%</div>
                      <div className="text-[11px] text-slate-400">1st Pass</div>
                    </div>
                    <div className="rounded-lg border border-white/[0.07] bg-surface-2 p-2">
                      <div className="text-base font-bold text-amber-300">{evalsData?.evals?.totalGateBDefectsCaught ?? 0}</div>
                      <div className="text-[11px] text-slate-400">Gate B Catches</div>
                    </div>
                    <div className="rounded-lg border border-white/[0.07] bg-surface-2 p-2">
                      <div className="text-base font-bold text-blue-300">{evalsData?.evals?.avgDurationSec ?? 0}s</div>
                      <div className="text-[11px] text-slate-400">Avg Time</div>
                    </div>
                  </div>
                  <LeadTimePanel />
                  <EvalQualityPanel evals={evalsData?.evals as Record<string, any> | undefined} regression={evalsData?.regression} />
                  {(evalsData?.evals?.byModel?.length ?? 0) > 0 && (
                    <div className="mb-3 rounded-xl border border-white/[0.07] bg-surface-1 p-2.5">
                      <div className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                        Per-Model Eval Scorecards
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left font-mono text-[11px]">
                          <thead className="text-[11px] text-slate-500">
                            <tr>
                              <th className="pb-1 pr-2 font-semibold">Driver / Model</th>
                              <th className="pb-1 px-1.5 text-right font-semibold">Runs</th>
                              <th className="pb-1 px-1.5 text-right font-semibold">Ship %</th>
                              <th className="pb-1 px-1.5 text-right font-semibold">1st Pass</th>
                              <th className="pb-1 px-1.5 text-right font-semibold">Avg</th>
                              <th className="pb-1 pl-1.5 text-right font-semibold">Defects</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-white/[0.05] text-slate-200">
                            {(evalsData?.evals?.byModel ?? []).map((m) => (
                              <tr
                                key={m.key}
                                className={(m as Record<string, any>).enoughData === false ? "opacity-60" : ""}
                                title={(m as Record<string, any>).enoughData === false ? "Fewer than 5 finished attempts: not enough data to rank" : undefined}
                              >
                                <td className="py-1 pr-2 text-blue-300">{m.key}</td>
                                <td className="py-1 px-1.5 text-right tabular-nums">{m.runs}</td>
                                <td className="py-1 px-1.5 text-right tabular-nums text-sky-300">
                                  {m.shipRatePct ?? m.firstPassRatePct}%
                                  {(m as Record<string, any>).shipCi?.n ? (
                                    <span className="ml-1 text-[11px] text-slate-500">
                                      {(m as Record<string, any>).shipCi.lo}–{(m as Record<string, any>).shipCi.hi}
                                    </span>
                                  ) : null}
                                </td>
                                <td className="py-1 px-1.5 text-right tabular-nums text-emerald-300">{m.firstPassRatePct}%</td>
                                <td className="py-1 px-1.5 text-right tabular-nums text-slate-400">{m.avgDurationSec}s</td>
                                <td className="py-1 pl-1.5 text-right tabular-nums text-amber-300">{m.defectsCaught}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-[11px] font-semibold text-slate-300">
                      Auto-Injected Repo Lessons ({evalsData?.lessons?.length ?? 0})
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const res = await fetch("/api/evals/consolidate", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ repo }),
                        });
                        const data = await res.json().catch(() => ({}));
                        if (res.ok) {
                          flash(`Consolidated lessons: ${data.beforeCount} → ${data.afterCount} (${data.removed} merged/cleaned)`);
                          await loadEvals();
                        }
                      }}
                      className="rounded-md border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 text-[11px] font-semibold text-violet-200 hover:bg-violet-500/25"
                    >
                      Consolidate &amp; Clean
                    </button>
                  </div>
                  {(evalsData?.lessons?.length ?? 0) === 0 ? (
                    <p className="mt-1.5 rounded-lg border border-dashed border-white/10 p-3 text-xs text-slate-500">
                      Lessons will populate automatically as Gate A, Gate B, Devin Review, CI &amp; Deploys catch recurring patterns.
                    </p>
                  ) : (
                    <ul className="factory-scroll mt-2 max-h-[220px] space-y-1.5 overflow-y-auto pr-1" role="list">
                      {(evalsData?.lessons ?? []).map((l) => (
                        <li key={l.id} className="rounded-lg border border-white/[0.07] bg-surface-2 px-3 py-2 text-[11px] text-slate-200">
                          <span className="mr-1.5 rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[11px] text-violet-200">
                            {l.source}{l.count > 1 ? ` ×${l.count}` : ""}
                          </span>
                          {(l.packages?.length ?? 0) > 0 && (
                            <span className="mr-1.5 rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[11px] text-blue-300">
                              {l.packages!.slice(0, 2).join(",")}
                            </span>
                          )}
                          {l.count >= 3 && (
                            <span className="mr-1.5 rounded bg-emerald-500/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                              AGENTS.md candidate
                            </span>
                          )}
                          {l.rule}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>

              {/* Enterprise Agent Security Posture & Audit Trail */}
              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-300">
                        5-LAYER SECURITY
                      </span>
                      <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
                        Enterprise Coding Agent Security &amp; Audit Trail
                      </h2>
                    </div>
                    <p className="mt-1 text-xs text-slate-400">
                      Hardened containers, non-overridable managed policy, 0-token secret &amp; VoidZero/pnpm supply-chain guard, and Cloudflare + Sigilen Gate B-Sec skills.
                    </p>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px]">
                    <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-emerald-300">
                      Sec PASS: {securityAudit?.securityReviewsPassed ?? 0}
                    </span>
                    <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 text-amber-300">
                      Secret/Supply Blocks: {(securityAudit?.secretBlocks ?? 0) + (securityAudit?.supplyChainBlocks ?? 0)}
                    </span>
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-2.5 text-xs md:grid-cols-2 xl:grid-cols-4">
                  <div className="rounded-xl border border-white/[0.07] bg-surface-2/90 p-3">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Container Sandbox</div>
                    <div className="mt-1 font-mono text-[11px] text-emerald-300">
                      {securityAudit?.controls?.containerHardening || "--cap-drop=ALL · no-new-privileges · pids-limit=256"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.07] bg-surface-2/90 p-3">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Managed Policy</div>
                    <div className="mt-1 font-mono text-[11px] text-blue-300">
                      {securityAudit?.controls?.managedPolicy || "/etc/claude-code/managed-settings.json (ro)"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.07] bg-surface-2/90 p-3">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Supply-Chain Guard</div>
                    <div className="mt-1 font-mono text-[11px] text-amber-300">
                      {securityAudit?.controls?.supplyChainGuard || "pnpm-workspace.yaml · .npmrc · lifecycle scripts"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-white/[0.07] bg-surface-2/90 p-3">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">Gate B-Sec Skills</div>
                    <div className="mt-1 font-mono text-[11px] text-violet-300">
                      {(securityAudit?.controls?.securitySkills || ["cloudflare-security-review", "security-audit", "threat-model-review"]).join(" · ")}
                    </div>
                  </div>
                </div>
                {(securityAudit?.recent?.length ?? 0) > 0 && (
                  <div className="mt-3.5 border-t border-white/[0.07] pt-3">
                    <div className="mb-2 text-[11px] font-semibold text-slate-300">Recent Security Audit Events</div>
                    <ul className="factory-scroll max-h-[160px] space-y-1.5 overflow-y-auto pr-1 text-[11px]" role="list">
                      {(securityAudit?.recent ?? []).slice(0, 10).map((ev, idx) => (
                        <li
                          key={`${ev.ts}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-surface-1 px-3 py-1.5"
                        >
                          <div className="flex items-center gap-2 truncate">
                            <span className="font-mono text-[11px] text-slate-500">{formatLocalTime(ev.ts)}</span>
                            {ev.issue && <span className="font-mono font-semibold text-blue-300">#{ev.issue}</span>}
                            <span className="truncate font-mono text-slate-200">{ev.event}</span>
                          </div>
                          <span
                            className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${ev.event === "gate_a_sec_blocked" || ev.passed === false
                                ? stageBadgeClass("failed")
                                : stageBadgeClass("completed")
                              }`}
                          >
                            {ev.event === "gate_a_sec_blocked" ? "BLOCKED" : ev.passed ? "PASS" : "FAIL"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* VIEW 6: SECURITY PIPELINE, MANUAL SECURITY REVIEW & AUDIT TRAIL */}
          {view === "security" && (
            <SecurityCenterView
              repo={repo}
              securityAudit={securityAudit}
              secPrInput={secPrInput}
              onSecPrInputChange={setSecPrInput}
              secScopeInput={secScopeInput}
              onSecScopeInputChange={setSecScopeInput}
              secSelectedDrivers={secSelectedDrivers}
              onSecSelectedDriversChange={setSecSelectedDrivers}
              secReviewBusy={secReviewBusy}
              secReviewResult={secReviewResult}
              onRefreshAudit={loadEvals}
              onRunAudit={async () => {
                setSecReviewBusy(true);
                try {
                  const res = await fetch("/api/security/review", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      repo,
                      prNumber: secPrInput.trim() || null,
                      scope: secScopeInput.trim(),
                      drivers: secSelectedDrivers,
                    }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (res.ok) {
                    setSecReviewResult(data);
                    flash(`Security review complete: ${data.verdict} (${data.driver})`);
                    await loadEvals();
                  } else {
                    flash(data.error || "Security review failed");
                  }
                } finally {
                  setSecReviewBusy(false);
                }
              }}
            />
          )}

          {/* VIEW 7: DEDICATED SUBSCRIPTIONS & LLM PROVIDERS */}
          {view === "subscriptions" && (
            <section className="panel-surface squircle rounded-2xl p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <Cpu className="h-4 w-4 text-violet-400" aria-hidden="true" />
                    <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                      Flat-Rate Subscriptions, Model Tiers &amp; Cooldowns
                    </h2>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Claude Opus is checked first; parallel tasks automatically distribute across all healthy providers ($0 metered API).
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {Object.keys(status?.cooldowns || {}).length > 0 && (
                    <button
                      type="button"
                      disabled={clearingCooldown !== null || probingDrivers}
                      onClick={() => void clearCooldown("all")}
                      className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-100 hover:bg-amber-500/20 disabled:opacity-50"
                    >
                      {clearingCooldown === "all" ? "Ending…" : "End All Cooldowns"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={probingDrivers || clearingCooldown !== null}
                    onClick={async () => {
                      setProbingDrivers(true);
                      try {
                        const res = await fetch("/api/drivers/probe", { method: "POST" });
                        flash(res.ok ? "Probed all subscriptions for live quota" : "Probe failed");
                        await Promise.all([loadPlanAndStatus(), loadLogs()]);
                      } finally {
                        setProbingDrivers(false);
                      }
                    }}
                    className="rounded-lg bg-gradient-to-r from-violet-600 to-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:from-violet-500 hover:to-indigo-500 disabled:opacity-50"
                  >
                    {probingDrivers ? "Checking Limits..." : "Check Limits"}
                  </button>
                </div>
              </div>
              <ul className="grid grid-cols-1 gap-3.5 md:grid-cols-2" role="list">
                {Object.entries(status?.models || {}).map(([name, tiers]) => {
                  const cd = status?.cooldowns?.[name];
                  const health = status?.driverHealth?.[name];
                  const devinLoggedIn = name === "devin" && !cd && health?.status === "healthy";
                  const badgeLabel = cd
                    ? `cooldown (${cd.reason})`
                    : devinLoggedIn
                      ? "logged in"
                      : name === "devin" && health?.status === "unconfigured"
                        ? "not logged in"
                        : health?.status || "ready";
                  const badgeStyle =
                    health?.status === "unconfigured"
                      ? stageBadgeClass("unconfigured")
                      : cd || health?.status === "rate_limited" || health?.status === "auth_error"
                        ? stageBadgeClass("blocked")
                        : stageBadgeClass("connected");
                  return (
                    <li key={name} className="rounded-xl border border-white/[0.08] bg-surface-2/90 p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold capitalize text-white">{name}</span>
                        <span className={`rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${badgeStyle}`}>
                          {badgeLabel}
                        </span>
                      </div>
                      {(devinLoggedIn || health?.detail) && (
                        <div className="mt-1.5 text-xs text-slate-400">
                          {devinLoggedIn ? "Logged in" : health?.detail}
                        </div>
                      )}
                      <div className="mt-3 space-y-1.5 rounded-lg bg-surface-1 p-2.5 font-mono text-[11px] text-slate-300">
                        <div className="flex items-center justify-between gap-2">
                          <span>high: <span className="text-rose-300">{tiers.high}</span></span>
                          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-slate-400">
                            {getModelContextWindow(tiers.high)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span>std:  <span className="text-blue-300">{tiers.standard}</span></span>
                          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-slate-400">
                            {getModelContextWindow(tiers.standard)}
                          </span>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <span>fast: <span className="text-emerald-300">{tiers.fast}</span></span>
                          <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[11px] text-slate-400">
                            {getModelContextWindow(tiers.fast)}
                          </span>
                        </div>
                      </div>
                      {cd && (
                        <div className="mt-3 flex items-center justify-between gap-2 border-t border-white/[0.07] pt-2.5">
                          <span className="text-xs text-amber-200/90">
                            Expires in: <time dateTime={cd.until}>{formatCooldownRemaining(cd.until)}</time>
                          </span>
                          <button
                            type="button"
                            disabled={clearingCooldown !== null}
                            onClick={() => void clearCooldown(name)}
                            className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-1 text-xs font-semibold text-amber-100 hover:bg-amber-500/20 disabled:opacity-50"
                          >
                            {clearingCooldown === name ? "Ending…" : "End cooldown"}
                          </button>
                        </div>
                      )}

                      {/* CLI login: Claude and Cursor OAuth, Devin manual-token flow */}
                      {(name === "claude" || name === "cursor" || name === "devin") && (() => {
                        const oauth = oauthSessions[name];
                        const authDetail = health?.detail || "";
                        const creditProblem = /credit balance|insufficient[_\s-]?quota/i.test(authDetail);
                        const tokenExpired =
                          !creditProblem &&
                          (health?.status === "auth_error" || cd?.reason === "auth_or_credit_error");
                        const isActive =
                          oauth &&
                          ["starting", "waiting_for_approval", "waiting_for_code", "completing"].includes(oauth.status);
                        const showRenew =
                          (name === "devin" && (health?.status === "unconfigured" || health?.status === "error" || !health?.status)) ||
                          tokenExpired ||
                          Boolean(isActive) ||
                          oauth?.status === "failed";
                        if (!showRenew) return null;
                        return (
                          <div className="mt-3 border-t border-white/[0.07] pt-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] text-slate-400">
                                {oauth?.status === "completed"
                                  ? name === "devin"
                                    ? "✓ Devin CLI session saved to the auth volume"
                                    : "✓ Token renewed & saved to auth volume"
                                  : tokenExpired || (name === "devin" && health?.status === "unconfigured")
                                    ? name === "devin"
                                      ? "Not signed in — log in with the Devin CLI"
                                      : "Token expired — renew from browser"
                                    : name === "devin"
                                      ? "Devin CLI session"
                                      : "Subscription OAuth session"}
                              </span>
                              <div className="flex items-center gap-1.5">
                                {isActive && (
                                  <button
                                    type="button"
                                    onClick={async () => {
                                      await fetch(`/api/drivers/${name}/oauth/cancel`, { method: "POST" });
                                      setOauthSessions((prev) => {
                                        const copy = { ...prev };
                                        delete copy[name];
                                        return copy;
                                      });
                                    }}
                                    className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11px] font-semibold text-slate-300 hover:bg-white/[0.1]"
                                  >
                                    Cancel
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={oauthStarting === name}
                                  onClick={async () => {
                                    setOauthStarting(name);
                                    try {
                                      const res = await fetch(`/api/drivers/${name}/oauth/start`, { method: "POST" });
                                      const data = await res.json().catch(() => ({}));
                                      if (res.ok && data.session) {
                                        setOauthSessions((prev) => ({ ...prev, [name]: data.session }));
                                        flash(
                                          name === "devin"
                                            ? "Started Devin CLI login — open the link, then paste the code"
                                            : `Started ${name} OAuth login — open the link to approve`
                                        );
                                      } else {
                                        flash(data.error || `Failed to start ${name} OAuth login`);
                                      }
                                    } finally {
                                      setOauthStarting(null);
                                    }
                                  }}
                                  className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-50 ${tokenExpired || (name === "devin" && health?.status === "unconfigured")
                                      ? "border-amber-400/50 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30"
                                      : "border-violet-400/35 bg-violet-500/12 text-violet-200 hover:bg-violet-500/22"
                                    }`}
                                >
                                  {oauthStarting === name
                                    ? "Starting…"
                                    : isActive
                                      ? name === "devin"
                                        ? "Restart login"
                                        : "Restart OAuth"
                                      : name === "devin"
                                        ? "Login"
                                        : "Renew OAuth"}
                                </button>
                              </div>
                            </div>

                            {oauth && oauth.status !== "completed" && (
                              <div className="mt-2.5 space-y-2 rounded-xl border border-violet-500/25 bg-[#090e1a] p-3 text-[11.5px]">
                                {oauth.authUrl ? (
                                  <>
                                    <p className="text-slate-300">{oauth.hint}</p>
                                    <div className="flex flex-wrap items-center gap-2">
                                      <a
                                        href={oauth.authUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-1.5 rounded-lg bg-gradient-to-r from-blue-600 to-indigo-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:from-blue-500 hover:to-indigo-500"
                                      >
                                        Open {name === "devin" ? "Devin" : name} login
                                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          void navigator.clipboard?.writeText(oauth.authUrl || "");
                                          flash("Copied OAuth login URL");
                                        }}
                                        className="rounded-lg border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-[11px] font-medium text-slate-300 hover:bg-white/[0.08]"
                                      >
                                        Copy URL
                                      </button>
                                    </div>
                                    {oauth.needsCode ? (
                                      <form
                                        onSubmit={async (e) => {
                                          e.preventDefault();
                                          const code = (oauthCodeInputs[name] || "").trim();
                                          if (!code) return;
                                          setOauthSubmitting(name);
                                          try {
                                            const res = await fetch(`/api/drivers/${name}/oauth/code`, {
                                              method: "POST",
                                              headers: { "content-type": "application/json" },
                                              body: JSON.stringify({ code }),
                                            });
                                            const data = await res.json().catch(() => ({}));
                                            if (res.ok && data.session) {
                                              setOauthSessions((prev) => ({ ...prev, [name]: data.session }));
                                              setOauthCodeInputs((prev) => ({ ...prev, [name]: "" }));
                                              flash(`Submitted ${name} OAuth code — completing renewal…`);
                                            } else {
                                              flash(data.error || "Failed to submit OAuth code");
                                            }
                                          } finally {
                                            setOauthSubmitting(null);
                                          }
                                        }}
                                        className="flex flex-col gap-2 pt-1 sm:flex-row"
                                      >
                                        <input
                                          type="text"
                                          value={oauthCodeInputs[name] || ""}
                                          onChange={(e) =>
                                            setOauthCodeInputs((prev) => ({ ...prev, [name]: e.target.value }))
                                          }
                                          placeholder={
                                            name === "devin"
                                              ? "Paste the Devin CLI code here…"
                                              : "Paste OAuth code from Claude here…"
                                          }
                                          className="control-input min-h-8 flex-1 rounded-lg px-2.5 py-1 font-mono text-xs placeholder:text-slate-500"
                                        />
                                        <button
                                          type="submit"
                                          disabled={oauthSubmitting === name || !(oauthCodeInputs[name] || "").trim()}
                                          className="rounded-lg bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-45"
                                        >
                                          {oauthSubmitting === name ? "Saving…" : "Submit Code"}
                                        </button>
                                      </form>
                                    ) : (
                                      <div className="flex items-center gap-2 text-[11px] text-emerald-300/90">
                                        <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" aria-hidden="true" />
                                        Waiting for browser approval — token auto-saves as soon as you approve.
                                      </div>
                                    )}
                                  </>
                                ) : oauth.status === "failed" ? (
                                  <div className="text-rose-300">{oauth.error || "OAuth login failed."}</div>
                                ) : (
                                  <div className="text-slate-400">Starting OAuth container and generating login link…</div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}

                      {/* Antigravity Auth Info */}
                      {name === "antigravity" && (
                        <div className="mt-3 border-t border-white/[0.07] pt-2.5 text-[11px] text-slate-400">
                          Google OAuth persists in <code className="text-slate-300">sigilen-factory-agent-auth</code> (renew locally via <code className="text-slate-300">worker-shell</code> → <code className="text-slate-300">agy</code> if expired).
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* VIEW 8: SKILLS & MCP SERVERS */}
          {view === "rules" && <RulesView repo={repo} />}
          {view === "health" && <PipelineHealth repoFull={repoFull} />}
          {view === "research" && <ResearchQueue repoFull={repoFull} onDiscuss={(issue) => void startDiscussion(issue)} onOpenBlocked={() => changeView("blocked")} />}
          {view === "inbox" && (
            <InboxView
              repoFull={repoFull}
              focusIssue={focusIssue}
              onOpen={(v, issue) => {
                if (issue) setFocusIssue(issue);
                changeView(v);
              }}
              onDiscuss={(issue) => void startDiscussion(issue)}
              flash={flash}
            />
          )}
          {view === "blocked" && (
            <BlockedView
              repo={repo}
              repoFull={repoFull}
              onOpenResearch={() => changeView("research")}
              flash={flash}
              onDiscuss={(issue) => void startDiscussion(issue)}
              onShowCard={(issue) => {
                setFocusIssue(issue);
                changeView("backlog");
              }}
            />
          )}
          {view === "capabilities" && (
            <div className="grid grid-cols-1 gap-5 xl:grid-cols-2">
              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">Loaded Skills</h2>
                </div>
                <ul className="flex flex-col gap-2.5" role="list">
                  {(status?.skills || []).map((s) => (
                    <li key={s.name} className="rounded-xl border border-white/[0.07] bg-surface-2 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-white">{s.name}</span>
                        <span className="rounded-full border border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-300">
                          {s.source}
                        </span>
                      </div>
                      <p className="mt-1.5 text-xs text-slate-400">{s.description}</p>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="panel-surface squircle rounded-2xl p-5">
                <div className="mb-3 flex items-center gap-2">
                  <Wrench className="h-4 w-4 text-blue-400" aria-hidden="true" />
                  <h2 className="text-xs font-bold uppercase tracking-wider text-slate-300">MCP Servers</h2>
                </div>
                <ul className="flex flex-col gap-2.5" role="list">
                  {(status?.mcp || []).map((m) => (
                    <li key={m.name} className="rounded-xl border border-white/[0.07] bg-surface-2 p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold text-white">{m.name}</span>
                        <span className="flex items-center gap-1.5">
                          {m.mode === "code" && (
                            <span className="rounded-full border border-blue-400/40 bg-blue-500/15 px-2 py-0.5 text-[11px] font-semibold text-blue-200">
                              code mode
                            </span>
                          )}
                          <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${stageBadgeClass(m.status)}`}>
                            {m.status}
                          </span>
                        </span>
                      </div>
                      <div className="mt-1.5 font-mono text-[11px] text-blue-300">{m.url}</div>
                      <div className="mt-1 text-[11px] text-slate-400">{m.detail || m.auth}</div>
                      {m.name === "cloudflare-api" && (
                        <div className="mt-3 flex flex-col gap-2 border-t border-white/[0.07] pt-3">
                          <div className="text-[11px] text-slate-400">
                            {m.status === "connected" ? "Signed in. Token saved for troubleshooting." : m.auth}
                            {m.tools?.length ? ` Tools: ${m.tools.join(", ")}.` : ""}
                          </div>
                          {m.status !== "connected" && (
                            <>
                              <button
                                type="button"
                                disabled={cfBusy}
                                className="rounded-lg border border-blue-400/40 bg-blue-500/15 px-3 py-1.5 text-left text-[11px] font-semibold text-blue-200 disabled:opacity-50"
                                onClick={() => {
                                  setCfBusy(true);
                                  void fetch("/api/mcp/cloudflare/oauth/start", { method: "POST" })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
                                      if (!res.ok || !data.url) {
                                        flash(data.error || "Could not start Cloudflare sign-in");
                                        return;
                                      }
                                      window.open(data.url, "_blank", "noopener,noreferrer");
                                      flash("Approve Cloudflare in the new tab. This page updates when the token is saved.");
                                    })
                                    .finally(() => setCfBusy(false));
                                }}
                              >
                                Sign in with Cloudflare
                              </button>
                              <form
                                className="flex flex-col gap-2"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  setCfBusy(true);
                                  void fetch("/api/mcp/cloudflare/token", {
                                    method: "POST",
                                    headers: { "content-type": "application/json" },
                                    body: JSON.stringify({ token: cfToken }),
                                  })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { error?: string };
                                      if (!res.ok) {
                                        flash(data.error || "Token was not accepted");
                                        return;
                                      }
                                      setCfToken("");
                                      flash("Cloudflare token saved. Code mode is ready.");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setCfBusy(false));
                                }}
                              >
                                <label className="text-[11px] text-slate-400" htmlFor="cf-mcp-token">
                                  Or paste a read-only API token
                                </label>
                                <input
                                  id="cf-mcp-token"
                                  type="password"
                                  autoComplete="off"
                                  value={cfToken}
                                  onChange={(event) => setCfToken(event.target.value)}
                                  className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-[11px] text-slate-100"
                                />
                                <button
                                  type="submit"
                                  disabled={cfBusy || cfToken.trim().length < 20}
                                  className="rounded-lg border border-white/15 px-3 py-1.5 text-left text-[11px] font-semibold text-slate-200 disabled:opacity-50"
                                >
                                  Save token
                                </button>
                              </form>
                            </>
                          )}
                          {m.status === "connected" || m.status === "saved" || m.status === "auth_error" ? (
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={cfBusy}
                                className="rounded-lg border border-white/15 px-3 py-1.5 text-[11px] font-semibold text-slate-200 disabled:opacity-50"
                                onClick={() => {
                                  setCfBusy(true);
                                  void fetch("/api/mcp/cloudflare/probe", { method: "POST" })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; mcp?: { detail?: string } };
                                      flash(data.ok ? "Cloudflare code mode is connected." : data.mcp?.detail || "Cloudflare check failed");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setCfBusy(false));
                                }}
                              >
                                Check connection
                              </button>
                              <button
                                type="button"
                                disabled={cfBusy}
                                className="rounded-lg border border-rose-400/30 px-3 py-1.5 text-[11px] font-semibold text-rose-200 disabled:opacity-50"
                                onClick={() => {
                                  setCfBusy(true);
                                  void fetch("/api/mcp/cloudflare/token", { method: "DELETE" })
                                    .then(async () => {
                                      flash("Removed the saved Cloudflare token.");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setCfBusy(false));
                                }}
                              >
                                Remove token
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )}
                      {m.name === "aws-mcp" && (
                        <div className="mt-3 flex flex-col gap-2 border-t border-white/[0.07] pt-3">
                          <div className="text-[11px] text-slate-400">
                            {m.status === "connected" ? "Signed in. The short-lived token is saved and refreshed for troubleshooting." : m.auth}
                            {m.expiresAt ? ` Expires ${m.expiresAt.slice(0, 16)} UTC.` : ""}
                          </div>
                          {m.status !== "connected" && (
                            <>
                              <label className="text-[11px] text-slate-400" htmlFor="aws-mcp-region">
                                AWS Region for the MCP endpoint
                              </label>
                              <select
                                id="aws-mcp-region"
                                value={awsRegion}
                                onChange={(event) => setAwsRegion(event.target.value)}
                                className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 text-[11px] text-slate-100"
                              >
                                {["us-east-1", "us-west-2", "eu-west-1", "eu-west-2", "eu-central-1", "ap-southeast-1", "ap-southeast-2", "ap-northeast-1"].map((region) => (
                                  <option key={region} value={region}>{region}</option>
                                ))}
                              </select>
                              <button
                                type="button"
                                disabled={awsBusy}
                                className="rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-1.5 text-left text-[11px] font-semibold text-amber-100 disabled:opacity-50"
                                onClick={() => {
                                  setAwsBusy(true);
                                  void fetch("/api/mcp/aws/oauth/start", {
                                    method: "POST",
                                    headers: { "content-type": "application/json" },
                                    body: JSON.stringify({ region: awsRegion }),
                                  })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
                                      if (!res.ok || !data.url) {
                                        flash(data.error || "Could not start AWS sign-in");
                                        return;
                                      }
                                      window.open(data.url, "_blank", "noopener,noreferrer");
                                      flash("Approve AWS in the new tab. The short-lived token is saved when you finish.");
                                    })
                                    .finally(() => setAwsBusy(false));
                                }}
                              >
                                Sign in with AWS
                              </button>
                              <form
                                className="flex flex-col gap-2"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  setAwsBusy(true);
                                  void fetch("/api/mcp/aws/token", {
                                    method: "POST",
                                    headers: { "content-type": "application/json" },
                                    body: JSON.stringify({ token: awsToken, region: awsRegion }),
                                  })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { error?: string };
                                      if (!res.ok) {
                                        flash(data.error || "Token was not accepted");
                                        return;
                                      }
                                      setAwsToken("");
                                      flash("AWS short-lived token saved. Code mode is ready.");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setAwsBusy(false));
                                }}
                              >
                                <label className="text-[11px] text-slate-400" htmlFor="aws-mcp-token">
                                  Or paste a short-lived bearer token
                                </label>
                                <input
                                  id="aws-mcp-token"
                                  type="password"
                                  autoComplete="off"
                                  value={awsToken}
                                  onChange={(event) => setAwsToken(event.target.value)}
                                  className="rounded-lg border border-white/10 bg-black/30 px-2 py-1.5 font-mono text-[11px] text-slate-100"
                                />
                                <button
                                  type="submit"
                                  disabled={awsBusy || awsToken.trim().length < 20}
                                  className="rounded-lg border border-white/15 px-3 py-1.5 text-left text-[11px] font-semibold text-slate-200 disabled:opacity-50"
                                >
                                  Save token
                                </button>
                              </form>
                            </>
                          )}
                          {m.status === "connected" || m.status === "saved" || m.status === "auth_error" ? (
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={awsBusy}
                                className="rounded-lg border border-white/15 px-3 py-1.5 text-[11px] font-semibold text-slate-200 disabled:opacity-50"
                                onClick={() => {
                                  setAwsBusy(true);
                                  void fetch("/api/mcp/aws/probe", { method: "POST" })
                                    .then(async (res) => {
                                      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; mcp?: { detail?: string } };
                                      flash(data.ok ? "AWS code mode is connected." : data.mcp?.detail || "AWS check failed");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setAwsBusy(false));
                                }}
                              >
                                Check connection
                              </button>
                              <button
                                type="button"
                                disabled={awsBusy}
                                className="rounded-lg border border-rose-400/30 px-3 py-1.5 text-[11px] font-semibold text-rose-200 disabled:opacity-50"
                                onClick={() => {
                                  setAwsBusy(true);
                                  void fetch("/api/mcp/aws/token", { method: "DELETE" })
                                    .then(async () => {
                                      flash("Removed the saved AWS token.");
                                      await loadPlanAndStatus();
                                    })
                                    .finally(() => setAwsBusy(false));
                                }}
                              >
                                Remove token
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          )}
        </main>

        {/* Right Rail: Live Queue & Completed Tracker (collapsed by default) */}
        {showRightRail && (
        <aside aria-label="Queue and completed items" className="flex flex-col gap-4 xl:sticky xl:top-3 xl:self-start">
          <div className="hidden xl:block">
            <McpLoginPrompt items={expiredMcp} busy={mcpSignInBusy} onSignIn={startMcpSignIn} />
          </div>
          {/* Open by default: the rail is only shown on Build/Overview, where the queue is the point. */}
          <details open className="factory-accordion panel-surface squircle rounded-2xl p-4">
            <summary className="factory-accordion-summary rounded-lg py-0.5 text-[11px] font-bold uppercase tracking-wider text-slate-300 transition hover:text-white">
              <span className="flex flex-1 items-center justify-between gap-2">
                <span>Queue &amp; Progress</span>
                <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-slate-300">
                  {plan?.epic
                    ? `${plan?.completed?.length ?? plan?.closedCount ?? 0}/${plan?.epic?.progress?.total ?? (plan?.eligible?.length ?? 0) + (plan?.skipped?.length ?? 0) + (plan?.closedCount ?? 0)}`
                    : `${overview?.completed ?? 0} done`}
                </span>
              </span>
            </summary>

            <div className="mt-3 space-y-2.5">
              {/* Active / Running */}
              {livePipelines.length > 0 && (
                <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <summary className="factory-accordion-summary text-[11px] font-semibold text-emerald-300">
                    <span className="flex flex-1 items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5">
                        <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
                        Running Now
                      </span>
                      <span className="tabular-nums">{livePipelines.length}</span>
                    </span>
                  </summary>
                  <ul className="mt-2 space-y-1.5" role="list">
                    {livePipelines.map((p) => (
                      <li
                        key={p.key}
                        className="active-gate-glow rounded-xl border border-emerald-400/50 bg-emerald-500/10 px-3 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono font-semibold text-emerald-200">#{p.issueNumber}</span>
                          <span className="truncate font-mono text-[11px] text-emerald-300">{p.phase}</span>
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-200">{p.title}</div>
                        {p.activeDriver && (
                          <div className="mt-1 font-mono text-[11px] text-violet-300">
                            {p.activeDriver}/{p.activeModel || "default"}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {/* Picked before the queue, in this order: interrupted work resumes, then approved issues. */}
              {(overview?.waitingToResume.length ?? 0) > 0 && (
                <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <summary className="factory-accordion-summary text-[11px] font-semibold text-amber-300" title="Interrupted work with nothing running; resumed first when a slot and a CLI are free">
                    <span className="flex flex-1 items-center justify-between gap-2">
                      <span>Waiting to resume</span>
                      <span className="tabular-nums">{overview?.waitingToResume.length}</span>
                    </span>
                  </summary>
                  <ul className="mt-2 space-y-1.5" role="list">
                    {overview?.waitingToResume.map((e) => (
                      <li key={e.issue} className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <a href={`https://github.com/${plan?.repo}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="font-mono font-semibold text-slate-300 hover:text-white hover:underline">#{e.issue}</a>
                          <span className="rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300">{e.stage.replaceAll("_", " ")}</span>
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{e.title}</div>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {(overview?.approved.length ?? 0) > 0 && (
                <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <summary className="factory-accordion-summary text-[11px] font-semibold text-emerald-300" title="Approved or retried by you; picked before the queue">
                    <span className="flex flex-1 items-center justify-between gap-2">
                      <span>Approved (next)</span>
                      <span className="tabular-nums">{overview?.approved.length}</span>
                    </span>
                  </summary>
                  <ul className="mt-2 space-y-1.5" role="list">
                    {overview?.approved.map((e) => (
                      <li key={e.issue} className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs">
                        <a href={`https://github.com/${plan?.repo}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="font-mono font-semibold text-slate-300 hover:text-white hover:underline">#{e.issue}</a>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{e.title}</div>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {/* In Queue (Eligible Next) */}
              <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                <summary className="factory-accordion-summary text-[11px] font-semibold text-blue-300">
                  <span className="flex flex-1 items-center justify-between gap-2">
                    <span>In Queue (Ready)</span>
                    <span className="tabular-nums">{plan?.eligible?.length ?? 0}</span>
                  </span>
                </summary>
                <div className="mt-2">
                  {(plan?.eligible?.length ?? 0) === 0 ? (
                    <p className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-2 text-[11px] text-slate-500">
                      No eligible items ready right now.
                    </p>
                  ) : (
                    <ul className="space-y-1.5" role="list">
                      {(plan?.eligible ?? []).map((item) => (
                        <li
                          key={item.number}
                          className="rounded-xl border border-blue-500/25 bg-blue-500/[0.06] px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <a
                              href={`https://github.com/${plan?.repo}/issues/${item.number}`}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono font-semibold text-blue-300 hover:underline"
                            >
                              #{item.number}
                            </a>
                            <span className="rounded-full bg-blue-500/15 px-1.5 py-0.5 text-[11px] font-semibold uppercase text-blue-200">
                              {item.tier}
                            </span>
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-200">{item.title}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </details>

              {/* Blocked lives in its own view; the sidebar links to it with the same count as the nav badge. */}
              {(overview?.blocked ?? 0) > 0 && (
                <button type="button" onClick={() => changeView("blocked")} className="flex w-full items-center justify-between rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-3 py-2 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/[0.12]">
                  <span>Blocked: needs a retry or a decision</span>
                  <span className="tabular-nums">{overview?.blocked} →</span>
                </button>
              )}

              {/* Waiting on other issues (dependencies) */}
              {(plan?.skipped?.length ?? 0) > 0 && (
                <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                  <summary className="factory-accordion-summary text-[11px] font-semibold text-amber-300">
                    <span className="flex flex-1 items-center justify-between gap-2">
                      <span>{(plan?.skipped ?? []).every((s) => s.reason === "waiting_on_dependencies") ? "Waiting on other issues" : "Waiting / not ready"}</span>
                      <span className="tabular-nums">{plan?.skipped?.length ?? 0}</span>
                    </span>
                  </summary>
                  <ul className="mt-2 space-y-1.5" role="list">
                    {(plan?.skipped ?? []).map((item) => (
                      <li
                        key={item.number}
                        className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <a
                            href={`https://github.com/${plan?.repo}/issues/${item.number}`}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono font-semibold text-slate-300 hover:text-white hover:underline"
                          >
                            #{item.number}
                          </a>
                          <span className="truncate rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-300">
                            {item.openDeps?.length ? `waits #${item.openDeps.join(", #")}` : item.reason.replaceAll("_", " ")}
                          </span>
                        </div>
                        <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-400">{item.title}</div>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {/* Completed */}
              <details className="factory-accordion rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2">
                <summary className="factory-accordion-summary text-[11px] font-semibold text-emerald-300">
                  <span className="flex flex-1 items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                      Completed
                    </span>
                    <span className="tabular-nums">{plan?.completed?.length ?? plan?.closedCount ?? 0}</span>
                  </span>
                </summary>
                <div className="mt-2">
                  {(plan?.completed?.length ?? 0) === 0 ? (
                    <p className="rounded-lg border border-white/[0.05] bg-white/[0.02] px-2.5 py-2 text-[11px] text-slate-500">
                      No completed items in this view yet.
                    </p>
                  ) : (
                    <ul className="factory-scroll max-h-[380px] space-y-1.5 overflow-y-auto pr-1" role="list">
                      {(plan?.completed ?? []).map((item) => (
                        <li
                          key={item.number}
                          className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.05] px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <a
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-mono font-semibold text-emerald-300 hover:underline"
                            >
                              <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                              #{item.number}
                            </a>
                            <ExternalLink className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-300">{item.title}</div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </details>
            </div>
          </details>
        </aside>
        )}
      </div>

      {/* Mobile Slide-Over Navigation Drawer (< lg) */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-50 flex lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation menu"
          onKeyDown={(e) => {
            if (e.key === "Escape") setMobileMenuOpen(false);
          }}
        >
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setMobileMenuOpen(false)}
            className="fixed inset-0 bg-black/70 backdrop-blur-sm"
          />
          <div className="mobile-safe-top relative z-10 flex h-full w-[82vw] max-w-[300px] flex-col border-r border-white/10 bg-[#080d17] shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-3.5">
              <div className="flex items-center gap-2.5">
                <span className="squircle flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500 via-indigo-500 to-violet-600 text-xs font-black text-white">
                  VX
                </span>
                <div>
                  <div className="text-xs font-bold text-white">Sigilen Factory</div>
                  <div className="font-mono text-[11px] text-slate-400">Navigation Menu</div>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close menu"
                onClick={() => setMobileMenuOpen(false)}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-white/10 bg-white/[0.04] text-slate-300 hover:bg-white/[0.1] hover:text-white"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <nav aria-label="Mobile full navigation" className="factory-scroll flex-1 space-y-1 overflow-y-auto p-3">
              {navGroups.map((group) => (
                <div key={group.title} className="flex flex-col gap-1">
                  <div className="px-3 pb-0.5 pt-2 text-[10px] font-bold uppercase tracking-wider text-slate-500">{group.title}</div>
                  {group.items.map((item) => {
                const Icon = item.icon;
                const active = view === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      changeView(item.id);
                      setMobileMenuOpen(false);
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    className={`flex min-h-11 w-full items-center justify-between gap-2.5 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition ${active
                        ? "border-blue-500/40 bg-gradient-to-r from-blue-500/20 to-indigo-500/10 text-white"
                        : "border-transparent text-slate-300 hover:bg-white/[0.05] hover:text-white"
                      }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <Icon className={`h-4 w-4 shrink-0 ${active ? "text-blue-300" : "text-slate-500"}`} aria-hidden="true" />
                      <span>{item.label}</span>
                    </span>
                    <span
                      className={`${NAV_COUNTED.has(item.id) && Number(item.count) > 0 ? "" : "hidden "}rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${active ? "bg-blue-500/25 text-blue-200" : "bg-white/[0.06] text-slate-400"
                        }`}
                    >
                      {item.count}
                    </span>
                  </button>
                );
              })}
                </div>
              ))}
            </nav>

            <div className="mobile-bottom-nav border-t border-white/[0.08] bg-surface-0/90 px-4 pt-3 text-[11px] text-slate-400">
              <div className="flex items-center justify-between">
                <span>Mode</span>
                <span className="font-mono text-slate-200">{status?.executionMode || "docker"}</span>
              </div>
              <div className="mt-1 flex items-center justify-between">
                <span>Merge</span>
                <span className="font-mono text-violet-300">{status?.mergePolicy || "auto-low-risk"}</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {expiredMcp.length > 0 && (
        <div className="fixed bottom-24 right-3 z-50 w-[min(20rem,calc(100%-1.5rem))] xl:hidden">
          <McpLoginPrompt items={expiredMcp} busy={mcpSignInBusy} onSignIn={startMcpSignIn} />
        </div>
      )}

      {/* Mobile Bottom Navigation Bar (< lg) */}
      <nav
        aria-label="Mobile quick navigation"
        className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-40 border-t border-white/10 bg-[#070b14]/95 pt-1.5 backdrop-blur-xl lg:hidden"
      >
        <div className="mx-auto grid max-w-lg grid-cols-5 gap-1">
          {(
            [
              { id: "inbox", label: "Needs you", icon: BookCheck },
              { id: "backlog", label: "Build", icon: Layers },
              { id: "blocked", label: "Blocked", icon: Ban },
              { id: "agents", label: "Agents", icon: Activity },
              { id: "planner", label: "Plan", icon: Sparkles },
            ] as const
          ).map((tab) => {
            const Icon = tab.icon;
            const active = view === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => {
                  changeView(tab.id);
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
                className={`flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1 text-[11px] font-semibold transition ${active
                    ? "bg-blue-500/20 text-blue-200"
                    : "text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                  }`}
              >
                <span className="relative">
                  <Icon className={`h-4 w-4 ${active ? "text-blue-300" : "text-slate-500"}`} aria-hidden="true" />
                  {(() => {
                    const n = Number(navItems.find((item) => item.id === tab.id)?.count ?? 0);
                    return (tab.id === "inbox" || tab.id === "blocked") && n > 0 ? (
                      <span className="absolute -right-3 -top-1.5 min-w-4 rounded-full bg-amber-400 px-1 text-center font-mono text-[10px] font-bold leading-4 text-slate-950">{n}</span>
                    ) : null;
                  })()}
                </span>
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
      {dialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="app-dialog-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onKeyDown={(e) => e.key === "Escape" && closeDialog(null)}
        >
          <form
            className="w-full max-w-md rounded-xl border border-white/10 bg-surface-1 p-4 shadow-2xl"
            onSubmit={(e) => {
              e.preventDefault();
              closeDialog(dialog.input !== undefined ? dialog.input : true);
            }}
          >
            <h2 id="app-dialog-title" className="text-sm font-semibold text-white">
              {dialog.title}
            </h2>
            {dialog.message && <p className="mt-1.5 whitespace-pre-line text-xs text-slate-300">{dialog.message}</p>}
            {dialog.input !== undefined && (
              <input
                autoFocus
                aria-label={dialog.title}
                value={dialog.input}
                onChange={(e) => setDialog({ ...dialog, input: e.target.value })}
                className="mt-3 w-full rounded-md border border-white/10 bg-surface-2 px-2 py-1.5 text-sm text-slate-100"
              />
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="btn" onClick={() => closeDialog(null)}>
                Cancel
              </button>
              <button
                type="submit"
                autoFocus={dialog.input === undefined}
                disabled={dialog.input !== undefined && !dialog.input.trim()}
                className={`btn ${dialog.danger ? "btn-danger" : "btn-primary"}`}
              >
                {dialog.confirmLabel || "OK"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

