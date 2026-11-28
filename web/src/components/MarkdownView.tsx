import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

function isSafeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe =
    /(`[^`]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*[^*]+\*\*|~~[^~]+~~|\*(?!\s)[^*]+(?<!\s)\*|(?<![\w])_(?!\s)[^_]+(?<!\s)_(?![\w]))/g;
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
          className="rounded border border-white/10 bg-[#151e32] px-1.5 py-0.5 font-mono text-[11.5px] text-sky-200"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (match[2] && match[3] && isSafeUrl(match[3])) {
      nodes.push(
        <a
          key={key++}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-blue-300 underline decoration-blue-400/40 underline-offset-2 transition hover:text-blue-200 hover:decoration-blue-300"
        >
          {renderInlineMarkdown(match[2])}
        </a>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key++} className="font-semibold text-white">
          {renderInlineMarkdown(token.slice(2, -2))}
        </strong>
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key++} className="text-slate-400 line-through">
          {renderInlineMarkdown(token.slice(2, -2))}
        </del>
      );
    } else if ((token.startsWith("*") && token.endsWith("*")) || (token.length > 2 && token.startsWith("_") && token.endsWith("_"))) {
      nodes.push(
        <em key={key++} className="italic text-slate-200">
          {renderInlineMarkdown(token.slice(1, -1))}
        </em>
      );
    } else {
      nodes.push(token);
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
    <div className="my-2.5 overflow-hidden rounded-xl border border-white/10 bg-[#080d18]">
      <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-3 py-1.5">
        <span className="font-mono text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-400 transition hover:bg-white/[0.06] hover:text-slate-100"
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

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = parseTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && trimmed.length >= 3;
}

/** `compact` renders at card size (12px, small headings) for factory comments shown inside cards, e.g. Blocked. */
export function MarkdownView({ text, className = "", compact = false }: { text: string; className?: string; compact?: boolean }) {
  const segments: Array<{ kind: "text" | "code"; lang?: string; content: string }> = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", content: text.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: "code",
      lang: match[1] || "",
      content: match[2].replace(/\r?\n$/, ""),
    });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ kind: "text", content: text.slice(lastIndex) });
  }

  return (
    <div className={`${compact ? "space-y-1.5 text-[12px] leading-relaxed" : "space-y-3 text-[14.5px] leading-[1.72]"} text-slate-200/95 ${className}`}>
      {segments.map((seg, sIdx) => {
        if (seg.kind === "code") {
          return <CodeBlock key={sIdx} lang={seg.lang || ""} code={seg.content} />;
        }

        const lines = seg.content.split(/\r?\n/);
        const blocks: React.ReactNode[] = [];
        let listItems: Array<{ ordered: boolean; text: string; checked?: boolean | null }> = [];

        const flushList = (keySuffix: number) => {
          if (listItems.length === 0) return;
          const ordered = listItems[0].ordered;
          const hasCheckboxes = listItems.some((it) => it.checked !== undefined && it.checked !== null);
          const Tag = ordered ? "ol" : "ul";
          blocks.push(
            <Tag
              key={`list-${sIdx}-${keySuffix}`}
              className={`my-1.5 space-y-1 ${
                hasCheckboxes
                  ? "list-none pl-1"
                  : ordered
                    ? "list-decimal pl-5 marker:text-slate-400"
                    : "list-disc pl-5 marker:text-slate-500"
              }`}
            >
              {listItems.map((it, i) => (
                <li key={i} className={hasCheckboxes ? "flex items-start gap-2" : "pl-0.5"}>
                  {hasCheckboxes && (
                    <span
                      className={`mt-1 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[11px] ${
                        it.checked
                          ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-300"
                          : "border-white/20 bg-white/[0.03] text-transparent"
                      }`}
                      aria-hidden="true"
                    >
                      ✓
                    </span>
                  )}
                  <span className="min-w-0 flex-1">{renderInlineMarkdown(it.text)}</span>
                </li>
              ))}
            </Tag>
          );
          listItems = [];
        };

        for (let i = 0; i < lines.length; i++) {
          const rawLine = lines[i].trimEnd();
          const trimmed = rawLine.trim();

          if (!trimmed) {
            flushList(i);
            continue;
          }

          // GFM Table: header row followed by | --- | --- | separator
          if (isTableRow(trimmed) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
            flushList(i);
            const headers = parseTableRow(trimmed);
            const rows: string[][] = [];
            i += 2; // skip header + separator
            while (i < lines.length && isTableRow(lines[i]) && lines[i].trim() !== "") {
              rows.push(parseTableRow(lines[i]));
              i++;
            }
            i--; // compensate for loop increment

            blocks.push(
              <div
                key={`tbl-${sIdx}-${i}`}
                tabIndex={0}
                role="region"
                aria-label="Data table"
                className="factory-scroll my-3.5 overflow-x-auto rounded-xl border border-white/[0.1] bg-surface-1"
              >
                <table className="w-full border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="border-b border-white/[0.1] bg-white/[0.04] text-[12px] font-semibold text-slate-100">
                      {headers.map((h, hIdx) => (
                        <th key={hIdx} scope="col" className="px-3.5 py-2.5 align-top">
                          {renderInlineMarkdown(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {rows.map((row, rIdx) => (
                      <tr key={rIdx} className="transition-colors hover:bg-white/[0.025]">
                        {headers.map((_, cIdx) => (
                          <td key={cIdx} className="px-3.5 py-2.5 align-top leading-relaxed text-slate-300">
                            {renderInlineMarkdown(row[cIdx] ?? "")}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
            continue;
          }

          // Horizontal rule
          if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
            flushList(i);
            blocks.push(<hr key={`hr-${sIdx}-${i}`} className="my-3 border-white/10" />);
            continue;
          }

          // Headings
          const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
          if (headingMatch) {
            flushList(i);
            const level = headingMatch[1].length;
            const headingCls = compact
              ? "mt-2 mb-0.5 text-[12.5px] font-semibold text-white"
              : level === 1
                ? "mt-5 mb-1.5 text-[18px] font-semibold tracking-tight text-white"
                : level === 2
                  ? "mt-5 mb-1.5 border-b border-white/[0.08] pb-1.5 text-[16px] font-semibold tracking-tight text-white"
                  : "mt-3.5 mb-1 text-[14.5px] font-semibold text-slate-100";
            blocks.push(
              <div key={`h-${sIdx}-${i}`} className={headingCls}>
                {renderInlineMarkdown(headingMatch[2])}
              </div>
            );
            continue;
          }

          // Checkbox list item
          const taskMatch = trimmed.match(/^[-*•]\s+\[([ xX])\]\s+(.+)$/);
          if (taskMatch) {
            if (listItems.length > 0 && listItems[0].ordered) flushList(i);
            listItems.push({
              ordered: false,
              checked: taskMatch[1].toLowerCase() === "x",
              text: taskMatch[2],
            });
            continue;
          }

          // Unordered list item
          const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
          if (ulMatch) {
            if (listItems.length > 0 && listItems[0].ordered) flushList(i);
            listItems.push({ ordered: false, text: ulMatch[1] });
            continue;
          }

          // Ordered list item
          const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
          if (olMatch) {
            if (listItems.length > 0 && !listItems[0].ordered) flushList(i);
            listItems.push({ ordered: true, text: olMatch[1] });
            continue;
          }

          // Blockquote
          const quoteMatch = trimmed.match(/^>\s?(.*)$/);
          if (quoteMatch) {
            flushList(i);
            blocks.push(
              <blockquote
                key={`q-${sIdx}-${i}`}
                className="my-1.5 border-l-2 border-violet-400/50 bg-violet-500/[0.04] py-1 pl-3 text-slate-300"
              >
                {renderInlineMarkdown(quoteMatch[1])}
              </blockquote>
            );
            continue;
          }

          flushList(i);
          blocks.push(
            <p key={`p-${sIdx}-${i}`} className="break-words">
              {renderInlineMarkdown(rawLine)}
            </p>
          );
        }

        flushList(lines.length);
        return <React.Fragment key={sIdx}>{blocks}</React.Fragment>;
      })}
    </div>
  );
}

