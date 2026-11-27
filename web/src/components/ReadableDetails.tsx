import React from "react";

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-white">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      const inner = part.slice(1, -1);
      const isPass = inner === "PASS";
      const isFail = inner === "FAIL";
      return (
        <code
          key={idx}
          className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
            isPass
              ? "bg-emerald-500/20 font-bold text-emerald-300"
              : isFail
                ? "bg-rose-500/25 font-bold text-rose-200"
                : "bg-black/35 text-slate-200"
          }`}
        >
          {inner}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function renderEvidenceOrCell(cell: string): React.ReactNode {
  const trimmed = cell.trim();
  const upper = trimmed.toUpperCase();
  if (upper === "PASS") {
    return (
      <span className="inline-block rounded-full border border-emerald-500/40 bg-emerald-500/20 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-300">
        PASS
      </span>
    );
  }
  if (upper === "FAIL" || upper === "BLOCKER" || upper === "MAJOR") {
    return (
      <span className="inline-block rounded-full border border-rose-500/40 bg-rose-500/20 px-2 py-0.5 font-mono text-[11px] font-bold text-rose-200">
        {upper}
      </span>
    );
  }
  if (upper === "MINOR" || upper === "WARNING") {
    return (
      <span className="inline-block rounded-full border border-amber-500/40 bg-amber-500/20 px-2 py-0.5 font-mono text-[11px] font-bold text-amber-200">
        {upper}
      </span>
    );
  }

  // Strip optional leading reviewer tag `[driver/model]` and render as a compact badge
  const tagMatch = trimmed.match(/^\[([a-z0-9_-]+\/[^\]]+)\]\s*([\s\S]*)$/i);
  const reviewerTag = tagMatch ? tagMatch[1] : null;
  const body = tagMatch ? tagMatch[2].trim() : trimmed;

  // Format comma-separated file:line references as tidy monospace chips
  const parts = body.split(/,\s+(?=(?:packages|apps|scripts|architecture|src|test)\/)/);
  if (parts.length >= 2) {
    return (
      <div className="space-y-1.5">
        {reviewerTag && (
          <span className="inline-block rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-blue-300">
            {reviewerTag}
          </span>
        )}
        <div className="flex flex-wrap gap-1">
          {parts.map((p, idx) => (
            <code
              key={idx}
              className="rounded bg-black/35 px-1.5 py-0.5 font-mono text-[11px] text-slate-200"
            >
              {p.trim()}
            </code>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {reviewerTag && (
        <span className="inline-block rounded bg-blue-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-blue-300">
          {reviewerTag}
        </span>
      )}
      <div className="leading-relaxed">{renderInline(body)}</div>
    </div>
  );
}

/**
 * Renders structured factory logs, Gate A outputs, and Gate B Markdown tables/verdicts
 * in a clean, readable layout instead of raw pipe-delimited text.
 */
export function ReadableDetails({ text }: { text: string }) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre
          key={`code-${i}`}
          className="factory-scroll max-h-52 overflow-auto rounded-lg border border-white/10 bg-[#070b13] p-2.5 font-mono text-[11px] leading-relaxed text-slate-200"
        >
          {codeLines.join("\n")}
        </pre>
      );
      continue;
    }

    // Markdown table
    if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|\s*[-:]+/.test(lines[i + 1].trim())) {
      const parseRow = (row: string) =>
        row
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
      const headers = parseRow(rawLine);
      i += 2; // skip header + separator
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(parseRow(lines[i]));
        i += 1;
      }
      blocks.push(
        <div
          key={`tbl-${i}`}
          className="factory-scroll overflow-x-auto rounded-lg border border-white/10 bg-[#090e18]/90"
        >
          <table className="w-full border-collapse text-left text-[11px]">
            <thead>
              <tr className="border-b border-white/10 bg-white/[0.04] text-[11px] uppercase tracking-wider text-slate-300">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-2.5 py-2 font-semibold">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {rows.map((row, ri) => (
                <tr key={ri} className="align-top text-slate-200">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-2.5 py-2 break-words">
                      {renderEvidenceOrCell(row[ci] ?? "")}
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

    // Heading
    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      blocks.push(
        <div key={`h-${i}`} className="pt-1 text-xs font-bold text-white">
          {renderInline(headingMatch[1])}
        </div>
      );
      i += 1;
      continue;
    }

    // Bullet list
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="list-disc space-y-1 pl-4 text-xs text-slate-200">
          {items.map((item, idx) => (
            <li key={idx} className="break-words">
              {renderInline(item)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Standard paragraph line
    blocks.push(
      <p key={`p-${i}`} className="break-words text-xs leading-relaxed text-rose-100/95">
        {renderInline(trimmed)}
      </p>
    );
    i += 1;
  }

  return <div className="space-y-2">{blocks}</div>;
}

