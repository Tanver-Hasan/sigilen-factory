import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Hash,
  Send,
  Sparkles,
  Square,
  User,
} from "lucide-react";
import { MarkdownView } from "./MarkdownView";
import { getModelContextWindow } from "./model-meta";

export interface PlannerChatMessage {
  ts: string;
  role: "user" | "assistant" | "system";
  text: string;
  driver?: string;
  model?: string;
}

export interface PlannerLiveStream {
  id: string;
  driver: string;
  model: string;
  currentAction: string;
  startedAt: string;
  activity: Array<{ ts: string; kind: string; text: string; detail?: string }>;
  /** The reply as it is being written. */
  partialText?: string;
}

interface PlannerSlackChatProps {
  repo: string;
  messages: PlannerChatMessage[];
  input: string;
  onInputChange: (value: string) => void;
  onSend: (textOverride?: string) => void | Promise<void>;
  onStop?: () => void | Promise<void>;
  busy: boolean;
  liveStream?: PlannerLiveStream | null;
  frontierDriver: string;
  frontierModel: string;
  hasDraft: boolean;
  draftSubtaskCount?: number;
  onOpenDraftTab?: () => void;
  /** Regenerate the last answer. */
  onRetry?: () => void;
  /** Put the last message back in the composer to edit and resend. */
  onEditLast?: (text: string) => void;
}

const STARTER_PROMPTS = [
  {
    title: "Auth & session architecture",
    prompt:
      "Research our current auth/session architecture and propose 2-3 options for improvement with trade-offs.",
  },
  {
    title: "Scalability bottleneck audit",
    prompt:
      "Audit the codebase for the biggest scalability bottleneck and explain options before we plan.",
  },
  {
    title: "Passkey step-up MFA design",
    prompt:
      "Research what it takes to implement passkey step-up MFA, compare approaches, and wait for my decision.",
  },
];

function formatTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDayLabel(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "Today";
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return "Today";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function isSameDay(a: string, b: string): boolean {
  const da = new Date(a);
  const db = new Date(b);
  if (Number.isNaN(da.getTime()) || Number.isNaN(db.getTime())) return true;
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

function isGroupedWithPrevious(prev: PlannerChatMessage | undefined, cur: PlannerChatMessage): boolean {
  if (!prev || prev.role !== cur.role) return false;
  if (!isSameDay(prev.ts, cur.ts)) return false;
  const t1 = new Date(prev.ts).getTime();
  const t2 = new Date(cur.ts).getTime();
  if (Number.isNaN(t1) || Number.isNaN(t2)) return false;
  return Math.abs(t2 - t1) < 5 * 60 * 1000;
}

/**
 * Reveal streamed text progressively (like Claude Desktop) instead of whole paragraphs popping in.
 * Catches up quickly when far behind; instant with reduced motion or when the text is replaced.
 */
function useSmoothText(target: string, active: boolean) {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  useEffect(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (!active || reduce || !target.startsWith(shownRef.current)) {
      shownRef.current = target;
      setShown(target);
      return;
    }
    let raf = 0;
    const step = () => {
      const current = shownRef.current;
      if (current.length >= target.length) return;
      const next = target.slice(0, current.length + Math.max(3, Math.ceil((target.length - current.length) / 14)));
      shownRef.current = next;
      setShown(next);
      raf = window.requestAnimationFrame(step);
    };
    raf = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(raf);
  }, [target, active]);
  return shown;
}

function SlackMessageBody({ text }: { text: string }) {
  return <MarkdownView text={text} />;
}

export function PlannerSlackChat({
  repo,
  messages,
  input,
  onInputChange,
  onSend,
  onStop,
  busy,
  liveStream = null,
  onRetry,
  onEditLast,
  frontierDriver,
  frontierModel,
  hasDraft,
  draftSubtaskCount = 0,
  onOpenDraftTab,
}: PlannerSlackChatProps) {
  const inputId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const initialMessageCountRef = useRef(messages.length);
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  // The reply as it is being written, revealed smoothly.
  const liveText = (
    liveStream?.partialText ||
    (liveStream?.activity || [])
      .filter((a) => a.kind === "text")
      .map((a) => a.text)
      .join("\n")
  ).trim();
  const smoothLiveText = useSmoothText(liveText, busy);

  // Esc stops a running turn; the composer gets focus back when a turn ends.
  useEffect(() => {
    if (!busy || !onStop) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void onStop();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onStop]);
  const wasBusyRef = useRef(busy);
  useEffect(() => {
    if (wasBusyRef.current && !busy) textareaRef.current?.focus({ preventScroll: true });
    wasBusyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    // Count from when the turn really started, so a page refresh doesn't reset the timer.
    const started = Date.parse(liveStream?.startedAt || "") || Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [busy, liveStream?.startedAt]);

  const scrollToBottom = (smooth = true) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
    pinnedToBottomRef.current = true;
    setShowJumpButton(false);
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedToBottomRef.current) {
      if (messages.length > 0) setShowJumpButton(true);
      return;
    }
    const previous = el.style.scrollBehavior;
    el.style.scrollBehavior = "auto";
    el.scrollTop = el.scrollHeight;
    el.style.scrollBehavior = previous;
    setShowJumpButton(false);
  }, [messages, busy, liveStream?.activity?.length, liveStream?.currentAction]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom < 72;
    pinnedToBottomRef.current = nearBottom;
    setShowJumpButton(!nearBottom && messages.length > 0);
  };

  return (
    <section
      id="sdlc-stage-plan"
      role="tabpanel"
      className="scroll-mt-24 panel-surface squircle relative flex h-[calc(100dvh-13.5rem)] min-h-[500px] max-h-[820px] flex-col overflow-hidden rounded-2xl bg-[#0c1018] lg:h-[760px]"
    >
      {/* Minimal Claude Desktop-style Header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#0c1018]/95 px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-amber-400/30 bg-amber-500/12 text-amber-300">
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-white">
              {repo} Research &amp; Plan
            </h2>
            <span className="hidden rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300 sm:inline-flex">
              Read-only
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            title="Active frontier model & context window (falls back to cursor/grok-4.7-xhigh if Claude is cooling down)"
            className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.04] px-2.5 py-1 font-mono text-[11px] font-medium text-slate-200"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden="true" />
            <span>{frontierDriver}</span>
            <span className="text-slate-500">/</span>
            <span className="font-semibold text-white">{frontierModel}</span>
            <span className="rounded bg-white/[0.08] px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">
              {getModelContextWindow(frontierModel)}
            </span>
          </span>
          {hasDraft && onOpenDraftTab && (
            <button
              type="button"
              onClick={onOpenDraftTab}
              className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/15 px-3 py-1 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              Review Draft ({draftSubtaskCount})
            </button>
          )}
        </div>
      </header>

      {/* Centered Claude Desktop-style Reading Stream */}
      <div className="relative flex-1 overflow-hidden">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          className="factory-scroll slack-chat-scroll h-full overflow-y-auto px-4 py-6 sm:px-6"
          style={{ overflowAnchor: "none", scrollBehavior: "auto" }}
        >
          {messages.length === 0 ? (
            <div className="mx-auto flex h-full max-w-[740px] flex-col items-center justify-center gap-6 text-center">
              <div className="space-y-2">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl border border-amber-400/30 bg-gradient-to-br from-amber-500/20 to-orange-500/10 text-amber-300 shadow-lg">
                  <Sparkles className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="text-xl font-semibold tracking-tight text-white">
                  What shall we research in {repo}?
                </h3>
                <p className="mx-auto max-w-md text-[13px] leading-relaxed text-slate-400">
                  Using{" "}
                  <span className="font-mono font-medium text-slate-200">
                    {frontierDriver}/{frontierModel}
                  </span>{" "}
                  in read-only mode. Explore trade-offs, compare options, and approve a plan before anything touches GitHub.
                </p>
              </div>
              <div className="grid w-full grid-cols-1 gap-2.5 sm:grid-cols-3">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    disabled={busy}
                    onClick={() => void onSend(item.prompt)}
                    className="group flex flex-col gap-1.5 rounded-2xl border border-white/[0.08] bg-white/[0.025] p-3.5 text-left transition hover:border-white/20 hover:bg-white/[0.05] disabled:opacity-45"
                  >
                    <span className="text-[12.5px] font-semibold text-slate-100 group-hover:text-white">
                      {item.title}
                    </span>
                    <span className="line-clamp-3 text-[11.5px] leading-relaxed text-slate-400 group-hover:text-slate-300">
                      {item.prompt}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="mx-auto flex max-w-[780px] flex-col gap-6 pb-4">
              {messages.map((m, idx) => {
                const isUser = m.role === "user";
                const isLastUser = idx === messages.map((x) => x.role).lastIndexOf("user");
                const isLastAssistant = idx === messages.map((x) => x.role).lastIndexOf("assistant") && idx > messages.map((x) => x.role).lastIndexOf("user");
                const timeStr = formatTime(m.ts);
                const animate = idx === messages.length - 1 && messages.length > initialMessageCountRef.current;
                const enterClass = animate ? "slack-msg-in " : "";

                if (isUser) {
                  return (
                    <article key={`${m.ts}-${idx}`} className={`${enterClass}flex justify-end`}>
                      <div className="max-w-[85%] rounded-2xl border border-white/[0.09] bg-surface-4 px-4 py-3 text-[14px] leading-[1.65] text-slate-100 shadow-sm">
                        <div className="whitespace-pre-wrap break-words">{m.text}</div>
                        {(timeStr || (isLastUser && onEditLast && !busy)) && (
                          <div className="mt-1.5 flex items-center justify-end gap-2 font-mono text-[11px] text-slate-500">
                            {isLastUser && onEditLast && !busy && (
                              <button type="button" className="font-sans font-medium text-slate-400 hover:text-white" onClick={() => onEditLast(m.text)}>
                                Edit
                              </button>
                            )}
                            {timeStr}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                }

                return (
                  <article key={`${m.ts}-${idx}`} className={`${enterClass}group flex flex-col gap-2`}>
                    <div className="flex items-center gap-2">
                      <span className="flex h-6 w-6 items-center justify-center rounded-md border border-amber-400/30 bg-amber-500/12 text-amber-300">
                        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="text-[12.5px] font-semibold text-slate-200">
                        {m.driver ? `${m.driver}/${m.model || "frontier"}` : "Research Planner"}
                      </span>
                      {timeStr && (
                        <time dateTime={m.ts} className="font-mono text-[11px] text-slate-500">
                          {timeStr}
                        </time>
                      )}
                    </div>

                    {/* Clean borderless editorial Markdown response */}
                    <div className="pl-0 sm:pl-8">
                      <SlackMessageBody text={m.text} />

                      {/* Subtle Claude-style footer actions */}
                      <div className="mt-2.5 flex items-center gap-2 opacity-70 transition-opacity group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(m.text);
                            setCopiedIdx(idx);
                            window.setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1600);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-100"
                        >
                          {copiedIdx === idx ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                              <span className="text-emerald-300">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                        {isLastAssistant && onRetry && !busy && (
                          <button
                            type="button"
                            onClick={onRetry}
                            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-white"
                          >
                            <span aria-hidden="true">↻</span>
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}

              {/* Claude Desktop-style Live Thinking, Tool Calls & Streamed Response */}
              {busy && (() => {
                const activeDriver = liveStream?.driver || frontierDriver;
                const activeModel = liveStream?.model || frontierModel;
                const activities = liveStream?.activity || [];
                const thinkingEntries = activities.filter((a) => a.kind === "thinking");
                const toolEntries = activities.filter((a) => a.kind === "tool" || a.kind === "subagent");
                const textEntries = activities.filter((a) => a.kind === "text");
                const latestThinking = thinkingEntries[thinkingEntries.length - 1]?.text || "";
                const streamedText = smoothLiveText || textEntries.map((t) => t.text).join("\n").trim();

                return (
                  <article className="slack-msg-in flex flex-col gap-2.5">
                    <div className="flex items-center gap-2">
                      <span className="flex h-6 w-6 items-center justify-center rounded-md border border-amber-400/35 bg-amber-500/15 text-amber-300">
                        <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="text-[12.5px] font-semibold text-slate-200">
                        {activeDriver}/{activeModel}
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-[11.5px] text-slate-400">
                        <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                          <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-amber-400" style={{ animationDelay: "0ms" }} />
                          <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-amber-400" style={{ animationDelay: "160ms" }} />
                          <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-amber-400" style={{ animationDelay: "320ms" }} />
                        </span>
                        <span className="font-mono text-slate-300">
                          {liveStream?.currentAction && liveStream.currentAction !== "initializing"
                            ? liveStream.currentAction
                            : `Inspecting ${repo}`}
                        </span>
                        {elapsedSec > 0 && <span className="font-mono text-slate-500">· {elapsedSec}s</span>}
                      </span>
                    </div>

                    <div className="space-y-2.5 pl-0 sm:pl-8">
                      {(latestThinking || toolEntries.length > 0) && (
                        <details className="factory-accordion rounded-xl border border-white/[0.08] bg-white/[0.025] px-3.5 py-2.5" open>
                          <summary className="factory-accordion-summary text-[12px] font-medium text-slate-300">
                            <span>
                              {latestThinking ? "Thinking" : "Inspecting repository"}
                              {toolEntries.length > 0 ? ` · ${toolEntries.length} tool call${toolEntries.length === 1 ? "" : "s"}` : ""}
                              {elapsedSec > 0 ? ` (${elapsedSec}s)` : ""}
                            </span>
                          </summary>
                          <div className="mt-2 space-y-2 border-l-2 border-white/10 pl-3">
                            {latestThinking && (
                              <div className="line-clamp-5 whitespace-pre-wrap text-[12px] leading-relaxed text-slate-400">
                                {latestThinking}
                              </div>
                            )}
                            {toolEntries.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {toolEntries.slice(-6).map((t, idx) => (
                                  <span
                                    key={`${t.ts}-${idx}`}
                                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-white/10 bg-surface-1 px-2 py-0.5 font-mono text-[11px] text-slate-300"
                                  >
                                    <span className="text-amber-300">{t.text}</span>
                                    {t.detail && <span className="truncate text-slate-400">{t.detail}</span>}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </details>
                      )}

                      {streamedText && <SlackMessageBody text={streamedText} />}
                    </div>
                  </article>
                );
              })()}
            </div>
          )}
        </div>

        {/* Floating Jump-to-Latest Pill */}
        {showJumpButton && (
          <button
            type="button"
            onClick={() => scrollToBottom(true)}
            className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/15 bg-[#151c2c]/95 px-3.5 py-1.5 text-[11.5px] font-medium text-slate-100 shadow-lg backdrop-blur transition hover:bg-[#1e283e]"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
            Scroll to bottom
          </button>
        )}
      </div>

      {/* Centered Floating Claude Desktop-style Composer */}
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          void onSend();
          textareaRef.current?.focus();
        }}
        className="bg-gradient-to-t from-[#0c1018] via-[#0c1018]/95 to-transparent px-3 pt-2 pb-3.5 sm:px-6"
      >
        <div className="mx-auto max-w-[780px] rounded-2xl border border-white/[0.12] bg-[#141a26] shadow-[0_8px_30px_rgba(0,0,0,0.4)] transition-colors focus-within:border-white/25 focus-within:shadow-[0_0_0_3px_rgba(251,191,36,0.12)]">
          <label htmlFor={inputId} className="sr-only">
            Reply to {repo} Research &amp; Plan
          </label>
          <textarea
            id={inputId}
            ref={textareaRef}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (e.nativeEvent.isComposing || e.keyCode === 229) {
                  return;
                }
                formRef.current?.requestSubmit();
              }
            }}
            placeholder={`Ask about ${repo}, compare architectures, or request a draft plan…`}
            className="slack-composer-input factory-scroll block resize-none bg-transparent px-4 pt-3.5 pb-2 text-[14px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-2.5 pt-1">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy || messages.length === 0}
                onClick={() =>
                  void onSend(
                    "Synthesize our research and decisions into a complete draft Epic + atomic Subtasks JSON plan (with intent_md, spec_md, file paths, acceptance criteria, and dependencies) for my review before publishing."
                  )
                }
                className="inline-flex min-h-8 items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-2.5 py-1 text-[11.5px] font-medium text-slate-200 transition hover:border-amber-400/40 hover:bg-amber-500/12 hover:text-amber-200 disabled:opacity-35"
              >
                <Sparkles className="h-3.5 w-3.5 text-amber-300" aria-hidden="true" />
                Draft Plan
              </button>
              <span className="hidden font-mono text-[11px] text-slate-500 sm:inline">
                {frontierDriver}/{frontierModel} · {getModelContextWindow(frontierModel)}
              </span>
            </div>

            {busy && onStop ? (
              <button
                type="button"
                onClick={() => void onStop()}
                aria-label="Stop generating"
                title="Stop (Esc)"
                className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-rose-500/90 px-3 text-xs font-semibold text-white shadow-sm transition hover:bg-rose-500"
              >
                <Square className="h-3 w-3 fill-current" aria-hidden="true" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={busy || !input.trim()}
                aria-label="Send message"
                className={`inline-flex h-8 w-8 items-center justify-center rounded-xl transition ${
                  input.trim() && !busy
                    ? "bg-amber-500 text-slate-950 shadow-sm hover:bg-amber-400"
                    : "bg-white/[0.07] text-slate-500"
                }`}
              >
                <Send className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}

