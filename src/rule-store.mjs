import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Rules the factory learned: proposals (pending / approved / rejected), the learning cursor per repo,
 * and how often each rule fired. Lives next to state.db so it survives rebuilds.
 */
export class RuleStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { proposals: [], cursors: {}, stats: {} };
    try {
      this.data = { ...this.data, ...JSON.parse(fs.readFileSync(filePath, "utf8")) };
    } catch {
      // first use
    }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  /** @param {string} repo @returns {any[]} */
  list(repo) {
    return this.data.proposals.filter((p) => p.repo === repo).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  get(id) {
    return this.data.proposals.find((p) => p.id === id) || null;
  }

  /** New proposals; titles already proposed (any status) are skipped so rejected rules don't come back. */
  addProposals(repo, drafts) {
    const known = new Set(this.list(repo).map((p) => normTitle(p.title)));
    const added = [];
    for (const d of drafts) {
      if (!d?.title || !d?.rule || known.has(normTitle(d.title))) continue;
      known.add(normTitle(d.title));
      const proposal = {
        id: `rule-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
        repo,
        status: "pending",
        title: String(d.title).slice(0, 140),
        rule: String(d.rule).slice(0, 1200),
        why: String(d.why || "").slice(0, 800),
        bad: String(d.bad || "").slice(0, 1200),
        good: String(d.good || "").slice(0, 1200),
        paths: Array.isArray(d.paths) ? d.paths.map(String).slice(0, 8) : [],
        severity: ["blocker", "major", "minor"].includes(d.severity) ? d.severity : "major",
        sources: Array.isArray(d.sources) ? d.sources.map(String).slice(0, 10) : [],
        semgrep: d.semgrep ? { yaml: String(d.semgrep).slice(0, 6000), ...(d.semgrepCheck || { validated: false }) } : null,
        createdAt: new Date().toISOString(),
        decidedAt: null,
        committedPr: null,
      };
      this.data.proposals.push(proposal);
      added.push(proposal);
    }
    if (added.length) this._save();
    return added;
  }

  /** Approve (optionally with edits) or reject a proposal. */
  decide(id, { status, title, rule, paths, severity } = {}) {
    const p = this.get(id);
    if (!p || !["approved", "rejected", "pending"].includes(status)) return null;
    Object.assign(p, {
      status,
      ...(title ? { title: String(title).slice(0, 140) } : {}),
      ...(rule ? { rule: String(rule).slice(0, 1200) } : {}),
      ...(Array.isArray(paths) ? { paths: paths.map(String).slice(0, 8) } : {}),
      ...(["blocker", "major", "minor"].includes(severity) ? { severity } : {}),
      decidedAt: new Date().toISOString(),
    });
    this._save();
    return p;
  }

  approved(repo) {
    return this.list(repo).filter((p) => p.status === "approved");
  }

  markCommitted(ids, prUrl) {
    for (const p of this.data.proposals) if (ids.includes(p.id)) p.committedPr = prUrl;
    this._save();
  }

  cursor(repo) {
    return this.data.cursors[repo] || "";
  }

  setCursor(repo, iso) {
    this.data.cursors[repo] = iso;
    this._save();
  }

  /** kind: "semgrep" (Gate A finding), "gate_b" (Gate B cited it) or "suppressed" (nosemgrep). */
  recordHit(repo, ruleKey, kind) {
    if (!ruleKey) return;
    const key = `${repo}::${ruleKey}`;
    const s = (this.data.stats[key] ||= { repo, rule: ruleKey, semgrep: 0, gate_b: 0, suppressed: 0, lastAt: null });
    s[kind] = (s[kind] || 0) + 1;
    s.lastAt = new Date().toISOString();
    this._save();
  }

  stats(repo) {
    return Object.values(this.data.stats).filter((s) => s.repo === repo);
  }
}

const normTitle = (t) => String(t || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function ruleStoreFor(stateFile) {
  return new RuleStore(path.join(path.dirname(stateFile), "rule-proposals.json"));
}

/** Approved learned rules as a prompt section. */
export function approvedRulesMarkdown(store, repo) {
  const rules = store.approved(repo);
  if (rules.length === 0) return "";
  return [
    "## Learned and approved",
    ...rules.map((r) => `- **${r.title}** (${r.severity}${r.paths.length ? `; ${r.paths.join(", ")}` : ""}): ${r.rule}${r.why ? ` Why: ${r.why}` : ""}`),
  ].join("\n");
}

const seenSuppressions = new Set();

/** Record rule activity for the Rules view; never throws (telemetry must not break a gate). */
export function recordRuleActivity(stateFile, repo, kind, keys, { dedupeKey = null } = {}) {
  if (!stateFile || !repo || !keys?.length) return;
  try {
    const store = ruleStoreFor(stateFile);
    for (const key of new Set(keys)) {
      if (dedupeKey) {
        const k = `${dedupeKey}#${key}`;
        if (seenSuppressions.has(k)) continue;
        seenSuppressions.add(k);
      }
      store.recordHit(repo, key, kind);
    }
  } catch {
    // ignore
  }
}

/** Rule ids in the Gate A Semgrep report ("path:line rule [SEVERITY] message"). */
export function semgrepRuleIdsFromOutput(text) {
  return [...String(text || "").matchAll(/^\S+:\d+ ([\w.-]+) \[(?:ERROR|WARNING)\]/gm)].map((m) => m[1]);
}

/** Rule ids silenced with nosemgrep on lines a diff adds. */
export function suppressedRuleIds(diffText) {
  return [...String(diffText || "").matchAll(/^\+.*nosemgrep:\s*([\w.-]+(?:\s*,\s*[\w.-]+)*)/gm)].flatMap((m) => m[1].split(/\s*,\s*/));
}
