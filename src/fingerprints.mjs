import crypto from "node:crypto";

// Failure fingerprints: the same failure (same stage + check + normalised error) seen twice for an issue, by any
// path (fixer, retry, rebuild), stops the loop and asks the owner once; an overall attempt budget caps the rest.

const normalise = (text) =>
  String(text || "")
    .toLowerCase()
    .replace(/[0-9a-f]{7,40}/g, "#")
    .replace(/\d+/g, "N")
    .replace(/(:N)+/g, ":N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);

export function fingerprint({ stage = "", check = "", text = "" }) {
  return crypto.createHash("sha1").update(`${stage}|${check}|${normalise(text)}`).digest("hex").slice(0, 12);
}

/** Record one failure for an issue; returns how often this exact failure and how many failures in total happened. */
export function recordFailure(state, repoFull, issueNumber, { stage, check = "", text = "" }) {
  const fp = fingerprint({ stage, check, text });
  const item = state.getItem(repoFull, issueNumber) || {};
  const failures = [...(item.failures || []), { fp, stage, check, text: String(text || "").replace(/\s+/g, " ").slice(0, 300), at: new Date().toISOString() }].slice(-30);
  state.upsertItem(repoFull, issueNumber, { failures });
  return { fp, repeats: failures.filter((f) => f.fp === fp).length, total: failures.length };
}

/** Stop when the same failure repeats (FACTORY_SAME_FAILURE_LIMIT, 2) or the attempt budget is used (FACTORY_ISSUE_ATTEMPT_BUDGET, 8). */
export function shouldStop({ repeats, total }) {
  const sameLimit = Number(process.env.FACTORY_SAME_FAILURE_LIMIT) || 2;
  const budget = Number(process.env.FACTORY_ISSUE_ATTEMPT_BUDGET) || 8;
  return repeats >= sameLimit || total >= budget;
}

/** One summary for the owner: what kept failing and what was tried. */
export function failureSummary(item) {
  const failures = item?.failures || [];
  const byFp = new Map();
  for (const f of failures) byFp.set(f.fp, { ...f, count: (byFp.get(f.fp)?.count || 0) + 1 });
  const top = [...byFp.values()].sort((a, b) => b.count - a.count).slice(0, 4);
  return top.map((f) => `- ${f.count}× ${f.stage}${f.check ? ` (${f.check})` : ""}: ${f.text}`).join("\n");
}
