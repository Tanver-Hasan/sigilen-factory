import React, { useEffect, useId, useRef, useState } from "react";
import {
  ArrowDown,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Hash,
  Send,
  Sparkles,
  User,
} from "lucide-react";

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
}

interface PlannerSlackChatProps {
  repo: string;
  messages: PlannerChatMessage[];
  input: string;
  onInputChange: (value: string) => void;
  onSend: (textOverride?: string) => void | Promise<void>;
  busy: boolean;
  liveStream?: PlannerLiveStream | null;
  frontierDriver: string;
  frontierModel: string;
  hasDraft: boolean;
  draftSubtaskCount?: number;
  onOpenDraftTab?: () => void;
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

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key++}
          className="rounded border border-white/10 bg-[#151e32] px-1.5 py-0.5 font-mono text-[11px] text-sky-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key++} className="italic text-slate-200">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = match.index + token.length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-white/10 bg-[#080d18]">
      <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-3 py-1">
        <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-100"
        >
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="factory-scroll overflow-x-auto p-3 font-mono text-[11.5px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function SlackMessageBody({ text }: { text: string }) {
  const segments: Array<{ kind: "text" | "code"; lang?: string; content: string }> = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", content: text.slice(lastIndex, match.index) });
    }
    segments.push({ kind: "code", lang: match[1] || "", content: match[2].replace(/\n$/, "") });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", content: text.slice(lastIndex) });
  }

  return (
    <div className="space-y-1.5 text-[13px] leading-[1.6] text-slate-200">
      {segments.map((seg, sIdx) => {
        if (seg.kind === "code") {
          return <CodeBlock key={sIdx} lang={seg.lang || ""} code={seg.content} />;
        }
        const lines = seg.content.split("\n");
        const blocks: React.ReactNode[] = [];
        let listItems: Array<{ ordered: boolean; text: string }> = [];
        const flushList = (keySuffix: number) => {
          if (listItems.length === 0) return;
          const ordered = listItems[0].ordered;
          const Tag = ordered ? "ol" : "ul";
          blocks.push(
            <Tag
              key={`list-${sIdx}-${keySuffix}`}
              className={`my-1 space-y-1 pl-5 ${ordered ? "list-decimal" : "list-disc"} marker:text-slate-500`}
            >
              {listItems.map((it, i) => (
                <li key={i} className="pl-0.5">
                  {renderInlineMarkdown(it.text)}
                </li>
              ))}
            </Tag>
          );
          listItems = [];
        };

        lines.forEach((rawLine, lIdx) => {
          const line = rawLine.trimEnd();
          const trimmed = line.trim();
          if (!trimmed) {
            flushList(lIdx);
            return;
          }
          const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
          if (headingMatch) {
            flushList(lIdx);
            blocks.push(
              <div
                key={`h-${sIdx}-${lIdx}`}
                className="pt-1.5 text-[13.5px] font-semibold tracking-tight text-white"
              >
                {renderInlineMarkdown(headingMatch[2])}
              </div>
            );
            return;
          }
          const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
          if (ulMatch) {
            if (listItems.length > 0 && listItems[0].ordered) flushList(lIdx);
            listItems.push({ ordered: false, text: ulMatch[1] });
            return;
          }
          const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
          if (olMatch) {
            if (listItems.length > 0 && !listItems[0].ordered) flushList(lIdx);
            listItems.push({ ordered: true, text: olMatch[1] });
            return;
          }
          const quoteMatch = trimmed.match(/^>\s?(.*)$/);
          if (quoteMatch) {
            flushList(lIdx);
            blocks.push(
              <blockquote
                key={`q-${sIdx}-${lIdx}`}
                className="border-l-2 border-violet-400/50 pl-3 text-slate-300"
              >
                {renderInlineMarkdown(quoteMatch[1])}
              </blockquote>
            );
            return;
          }
          flushList(lIdx);
          blocks.push(
            <p key={`p-${sIdx}-${lIdx}`} className="break-words">
              {renderInlineMarkdown(line)}
            </p>
          );
        });
        flushList(lines.length);
        return <React.Fragment key={sIdx}>{blocks}</React.Fragment>;
      })}
    </div>
  );
}

export function PlannerSlackChat({
  repo,
  messages,
  input,
  onInputChange,
  onSend,
  busy,
  liveStream = null,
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
  const [showJumpButton, setShowJumpButton] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    if (!busy) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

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

  useEffect(() => {
    if (pinnedToBottomRef.current) {
      scrollToBottom(messages.length > 1);
    } else if (messages.length > 0) {
      setShowJumpButton(true);
    }
  }, [messages.length, busy, liveStream?.activity?.length, liveStream?.currentAction]);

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
      className="scroll-mt-24 panel-surface squircle relative flex h-[calc(100dvh-13.5rem)] min-h-[460px] max-h-[760px] flex-col overflow-hidden rounded-2xl lg:h-[720px]"
    >
      {/* Slack-style Channel Header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0c1220]/90 px-3.5 py-2.5 sm:px-5 sm:py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-violet-500/35 bg-violet-500/15 text-violet-300">
            <Hash className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-[13.5px] font-bold tracking-tight text-white">
                research-{repo.toLowerCase()}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                Read-only
              </span>
            </div>
            <p className="truncate text-[11px] text-slate-400">
              Architecture discovery, trade-off analysis &amp; subtask refinement · Nothing publishes until you approve
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            title="Frontier model used for research & planning turns"
            className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/35 bg-violet-500/12 px-2.5 py-1 font-mono text-[11px] font-semibold text-violet-200"
          >
            <Sparkles className="h-3 w-3 text-violet-300" aria-hidden="true" />
            <span>{frontierDriver}</span>
            <span className="text-violet-400/70">/</span>
            <span className="text-white">{frontierModel}</span>
          </span>
          {hasDraft && onOpenDraftTab && (
            <button
              type="button"
              onClick={onOpenDraftTab}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
            >
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              Review Draft ({draftSubtaskCount})
            </button>
          )}
          <span className="rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-1 font-mono text-[10.5px] text-slate-400">
            {messages.length} {messages.length === 1 ? "msg" : "msgs"}
          </span>
        </div>
      </header>

      {/* Slack-style Message Feed */}
      <div className="relative flex-1 overflow-hidden">
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          role="log"
          aria-live="polite"
          aria-relevant="additions"
          className="factory-scroll slack-chat-scroll h-full overflow-y-auto py-3"
        >
          {messages.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-5 px-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-violet-500/35 bg-gradient-to-br from-violet-500/20 to-blue-500/20 text-violet-200 shadow-lg">
                <Sparkles className="h-6 w-6" aria-hidden="true" />
              </div>
              <div className="max-w-md space-y-1.5">
                <div className="text-[15px] font-semibold text-white">
                  Welcome to #research-{repo.toLowerCase()}
                </div>
                <p className="text-xs leading-relaxed text-slate-400">
                  Powered by{" "}
                  <span className="rounded border border-violet-500/30 bg-violet-500/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-violet-200">
                    {frontierDriver}/{frontierModel}
                  </span>{" "}
                  — brainstorm architecture options, audit code paths, and refine subtasks before creating GitHub issues.
                </p>
              </div>
              <div className="grid w-full max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-3">
                {STARTER_PROMPTS.map((item) => (
                  <button
                    key={item.title}
                    type="button"
                    disabled={busy}
                    onClick={() => void onSend(item.prompt)}
                    className="group flex flex-col gap-1 rounded-xl border border-white/[0.08] bg-[#111827]/80 p-3 text-left transition hover:border-violet-400/40 hover:bg-violet-500/[0.09] disabled:opacity-45"
                  >
                    <span className="text-[11.5px] font-semibold text-slate-100 group-hover:text-white">
                      {item.title}
                    </span>
                    <span className="line-clamp-3 text-[11px] leading-snug text-slate-400 group-hover:text-slate-300">
                      {item.prompt}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex flex-col">
              {messages.map((m, idx) => {
                const prev = messages[idx - 1];
                const showDateDivider = idx === 0 || !isSameDay(prev.ts, m.ts);
                const grouped = !showDateDivider && isGroupedWithPrevious(prev, m);
                const isUser = m.role === "user";
                const timeStr = formatTime(m.ts);

                return (
                  <React.Fragment key={`${m.ts}-${idx}`}>
                    {showDateDivider && (
                      <div className="my-2 flex items-center gap-3 px-5">
                        <div className="h-px flex-1 bg-white/[0.08]" />
                        <span className="rounded-full border border-white/10 bg-[#0d1424] px-3 py-0.5 text-[10.5px] font-semibold text-slate-300">
                          {formatDayLabel(m.ts)}
                        </span>
                        <div className="h-px flex-1 bg-white/[0.08]" />
                      </div>
                    )}

                    <article
                      className={`slack-msg-in group relative flex gap-3 px-5 transition-colors hover:bg-white/[0.03] ${
                        grouped ? "py-0.5" : "mt-2 py-2"
                      }`}
                    >
                      {/* Left Avatar / Compact Hover Timestamp Gutter */}
                      <div className="w-9 shrink-0 pt-0.5">
                        {grouped ? (
                          <span className="block text-right font-mono text-[10px] text-slate-500 opacity-0 transition-opacity group-hover:opacity-100">
                            {timeStr}
                          </span>
                        ) : isUser ? (
                          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-blue-400/30 bg-gradient-to-br from-blue-500/25 to-indigo-500/25 text-blue-200 shadow-sm">
                            <User className="h-4 w-4" aria-hidden="true" />
                          </div>
                        ) : (
                          <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-violet-400/35 bg-gradient-to-br from-violet-500/25 to-fuchsia-500/20 text-violet-200 shadow-sm">
                            <Bot className="h-4 w-4" aria-hidden="true" />
                          </div>
                        )}
                      </div>

                      {/* Message Content */}
                      <div className="min-w-0 flex-1">
                        {!grouped && (
                          <div className="mb-0.5 flex flex-wrap items-baseline gap-2">
                            <span className="text-[13px] font-bold text-white">
                              {isUser ? "You" : "Research Planner"}
                            </span>
                            {isUser ? (
                              <span className="rounded bg-blue-500/15 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-blue-300">
                                Owner
                              </span>
                            ) : (
                              <span className="rounded bg-violet-500/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-violet-300">
                                {m.driver ? `${m.driver}/${m.model || "frontier"}` : "APP"}
                              </span>
                            )}
                            {timeStr && (
                              <time
                                dateTime={m.ts}
                                className="font-mono text-[10.5px] text-slate-500"
                              >
                                {timeStr}
                              </time>
                            )}
                          </div>
                        )}
                        <SlackMessageBody text={m.text} />
                      </div>

                      {/* Floating Slack-style Hover Action Toolbar */}
                      <div className="pointer-events-none absolute -top-2.5 right-4 flex items-center gap-0.5 rounded-lg border border-white/12 bg-[#11192b] p-0.5 opacity-0 shadow-lg transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
                        <button
                          type="button"
                          title="Copy message"
                          onClick={() => {
                            void navigator.clipboard?.writeText(m.text);
                            setCopiedIdx(idx);
                            window.setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1600);
                          }}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
                        >
                          {copiedIdx === idx ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-400" aria-hidden="true" />
                              <span className="text-emerald-300">Copied</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" aria-hidden="true" />
                              <span>Copy</span>
                            </>
                          )}
                        </button>
                      </div>
                    </article>
                  </React.Fragment>
                );
              })}

              {/* Slack-style Live Streaming Thinking, Tool Calls & Partial Response */}
              {busy && (() => {
                const activeDriver = liveStream?.driver || frontierDriver;
                const activeModel = liveStream?.model || frontierModel;
                const activities = liveStream?.activity || [];
                const thinkingEntries = activities.filter((a) => a.kind === "thinking");
                const toolEntries = activities.filter((a) => a.kind === "tool" || a.kind === "subagent");
                const textEntries = activities.filter((a) => a.kind === "text");
                const latestThinking = thinkingEntries[thinkingEntries.length - 1]?.text || "";
                const streamedText = textEntries.map((t) => t.text).join("\n").trim();

                return (
                  <article className="slack-msg-in mt-2 flex gap-3 px-5 py-2.5">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-violet-400/45 bg-violet-500/20 text-violet-200 shadow-sm">
                      <Bot className="h-4 w-4" aria-hidden="true" />
                    </div>
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-bold text-white">Research Planner</span>
                        <span className="rounded bg-violet-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-200">
                          {activeDriver}/{activeModel}
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
                          <span className="inline-flex items-center gap-0.5" aria-hidden="true">
                            <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-violet-400" style={{ animationDelay: "0ms" }} />
                            <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-violet-400" style={{ animationDelay: "160ms" }} />
                            <span className="slack-typing-dot h-1.5 w-1.5 rounded-full bg-violet-400" style={{ animationDelay: "320ms" }} />
                          </span>
                          <span className="font-mono text-slate-300">
                            {liveStream?.currentAction && liveStream.currentAction !== "initializing"
                              ? liveStream.currentAction
                              : `inspecting ${repo}`}
                          </span>
                          {elapsedSec > 0 && <span className="font-mono text-slate-500">· {elapsedSec}s</span>}
                        </span>
                      </div>

                      {/* Live Thinking Trace */}
                      {latestThinking && (
                        <div className="rounded-xl border border-violet-500/25 bg-violet-500/[0.06] px-3 py-2 text-[11.5px] leading-relaxed text-violet-200/90">
                          <div className="mb-0.5 font-mono text-[9.5px] font-bold uppercase tracking-wider text-violet-300">
                            Thinking
                          </div>
                          <div className="line-clamp-4 whitespace-pre-wrap">{latestThinking}</div>
                        </div>
                      )}

                      {/* Live Tool Call Pills */}
                      {toolEntries.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {toolEntries.slice(-5).map((t, idx) => (
                            <span
                              key={`${t.ts}-${idx}`}
                              className="inline-flex max-w-full items-center gap-1 rounded-md border border-white/10 bg-[#101829] px-2 py-0.5 font-mono text-[10px] text-slate-300"
                            >
                              <span className="text-sky-300">{t.text}</span>
                              {t.detail && <span className="truncate text-slate-400">{t.detail}</span>}
                            </span>
                          ))}
                        </div>
                      )}

                      {/* Live Streamed Partial Response */}
                      {streamedText && (
                        <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3.5 py-2.5">
                          <SlackMessageBody text={streamedText} />
                        </div>
                      )}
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
            className="absolute bottom-3 left-1/2 z-10 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-blue-400/40 bg-[#131d33]/95 px-3.5 py-1.5 text-[11px] font-semibold text-blue-100 shadow-lg backdrop-blur transition hover:bg-blue-600/30"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
            Jump to latest
          </button>
        )}
      </div>

      {/* Slack-style Unified Message Composer */}
      <form
        ref={formRef}
        onSubmit={(e) => {
          e.preventDefault();
          void onSend();
          textareaRef.current?.focus();
        }}
        className="border-t border-white/[0.08] bg-[#080d17]/95 px-4 py-3"
      >
        <div className="rounded-xl border border-white/[0.12] bg-[#101726] transition-colors focus-within:border-blue-400/55 focus-within:shadow-[0_0_0_3px_rgba(96,165,250,0.14)]">
          <label htmlFor={inputId} className="sr-only">
            Message #research-{repo.toLowerCase()}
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
            placeholder={`Message #research-${repo.toLowerCase()}…`}
            className="slack-composer-input factory-scroll block resize-none bg-transparent px-3.5 pt-3 pb-1.5 text-[13px] leading-relaxed text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />

          {/* Composer Bottom Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] px-2.5 py-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={busy || messages.length === 0}
                onClick={() =>
                  void onSend(
                    "Synthesize our research and decisions into a complete draft Epic + atomic Subtasks JSON plan (with intent_md, spec_md, file paths, acceptance criteria, and dependencies) for my review before publishing."
                  )
                }
                className="inline-flex min-h-7 items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/12 px-2.5 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-500/22 disabled:opacity-35"
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                Draft Epic &amp; Subtasks Plan
              </button>
              <span className="hidden text-[10.5px] text-slate-500 sm:inline">
                Enter to send · Shift+Enter for new line
              </span>
            </div>

            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Send message"
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold transition ${
                input.trim() && !busy
                  ? "bg-emerald-600 text-white shadow-sm hover:bg-emerald-500"
                  : "bg-white/[0.06] text-slate-500"
              }`}
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{busy ? "Thinking…" : "Send"}</span>
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

