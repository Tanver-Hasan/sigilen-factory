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
    this.data = { proposals: [], cursors: {}, stats: {}, overrides: [], autoRetired: [] };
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
        kind: ["edit", "merge", "retire"].includes(d.kind) ? d.kind : "new",
        target: String(d.target || "").slice(0, 200),
        mergeWith: String(d.mergeWith || "").slice(0, 200),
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
    if (status === "approved" && p.kind && p.kind !== "new") this._applyUpdate(p);
    this._save();
    return p;
  }

  /** An approved edit / merge / retire of an existing rule: learned rules change in place; starting rules get an override. */
  _applyUpdate(p) {
    const learned = (title) => this.approved(p.repo).find((r) => r.kind === "new" && r.title.toLowerCase() === String(title).toLowerCase());
    const override = (match, action, text = "") => this.data.overrides.push({ repo: p.repo, match: String(match), action, text, at: new Date().toISOString(), from: p.id });
    const target = learned(p.target);
    if (p.kind === "retire") {
      if (target) Object.assign(target, { status: "retired", retiredReason: p.why || "retired by an approved proposal" });
      else override(p.target, "retire");
      return;
    }
    if (target) target.rule = p.rule;
    else override(p.target, "replace", p.rule);
    if (p.kind === "merge" && p.mergeWith) {
      const other = learned(p.mergeWith);
      if (other) Object.assign(other, { status: "retired", retiredReason: `merged into "${p.target}"` });
      else override(p.mergeWith, "retire");
    }
  }

  /** A new finding an existing rule should have prevented. */
  recordRecurrence(repo, ruleTitle, at = new Date().toISOString()) {
    const key = `${repo}::${ruleTitle}`;
    const s = (this.data.stats[key] ||= { repo, rule: ruleTitle, semgrep: 0, gate_b: 0, suppressed: 0, lastAt: null });
    s.recurrences = [...(s.recurrences || []), at].slice(-50);
    this._save();
  }

  /** Did this kind of mistake become rarer once the rule existed? */
  effect(p) {
    const s = this.data.stats[`${p.repo}::${p.title}`];
    const since = p.decidedAt || p.createdAt;
    return { before: p.sources.length, after: (s?.recurrences || []).filter((t) => t > since).length, since };
  }

  /**
   * Retire rules that mostly raise false alarms: silenced (nosemgrep) at least 5 times and in at least 60% of
   * their hits. Learned rules are retired in place; starting rules get a retire override. Returns what changed.
   */
  autoRetire(repo, { minSuppressed = 5, ratio = 0.6 } = {}) {
    const done = new Set(this.data.autoRetired.filter((r) => r.repo === repo).map((r) => r.rule));
    const retired = [];
    for (const s of this.stats(repo)) {
      if (done.has(s.rule) || s.suppressed < minSuppressed || s.suppressed < ratio * (s.semgrep + s.gate_b + s.suppressed) * 0.999) continue;
      const reason = `silenced ${s.suppressed}× vs ${s.semgrep + s.gate_b} hits`;
      const learned = this.approved(repo).find((r) => r.title === s.rule || /id:\s*([\w.-]+)/.exec(r.semgrep?.yaml || "")?.[1] === s.rule);
      if (learned) Object.assign(learned, { status: "retired", retiredReason: `auto: ${reason}` });
      else this.data.overrides.push({ repo, match: s.rule, action: "retire", text: "", at: new Date().toISOString(), from: "auto" });
      const entry = { repo, rule: s.rule, reason, at: new Date().toISOString() };
      this.data.autoRetired.push(entry);
      retired.push(entry);
    }
    if (retired.length) this._save();
    return retired;
  }

  overridesFor(repo) {
    return (this.data.overrides || []).filter((o) => o.repo === repo);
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

/** Apply approved overrides to a rules document: retired bullets are dropped, edited ones replaced. */
export function applyRuleOverrides(text, overrides = []) {
  if (!overrides.length) return text;
  return String(text)
    .split("\n")
    .flatMap((line) => {
      if (!/^\s*- /.test(line)) return [line];
      const o = overrides.find((ov) => ov.match && line.toLowerCase().includes(String(ov.match).toLowerCase()));
      if (!o) return [line];
      return o.action === "retire" ? [] : [`- ${o.text}`];
    })
    .join("\n");
}

/** Semgrep rule ids retired by override (passed to Semgrep as --exclude-rule). */
export function retiredSemgrepIds(stateFile, repo) {
  try {
    return ruleStoreFor(stateFile).overridesFor(repo).filter((o) => o.action === "retire" && /^[\w.-]+$/.test(o.match)).map((o) => o.match);
  } catch {
    return [];
  }
}
