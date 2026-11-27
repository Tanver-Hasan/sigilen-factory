import { useCallback, useEffect, useState } from "react";
import { BookCheck, Check, GitPullRequest, Pencil, Sparkles, X } from "lucide-react";

interface Proposal {
  id: string;
  status: "pending" | "approved" | "rejected" | "retired";
  kind?: "new" | "edit" | "merge" | "retire";
  target?: string;
  retiredReason?: string;
  decidedAt?: string | null;
  effect?: { before: number; after: number; since: string } | null;
  title: string;
  rule: string;
  why: string;
  bad: string;
  good: string;
  paths: string[];
  severity: "blocker" | "major" | "minor";
  sources: string[];
  semgrep: { yaml: string; validated: boolean; report?: Record<string, unknown> } | null;
  createdAt: string;
  committedPr: string | null;
}
interface Stat {
  rule: string;
  semgrep: number;
  gate_b: number;
  suppressed: number;
  lastAt: string | null;
}
interface RulesPayload {
  repo: string;
  proposals: Proposal[];
  stats: Stat[];
  learning: { running: boolean; lastRunAt: string | null; lastResult: Record<string, unknown> | null };
  autoRetired?: Array<{ rule: string; reason: string; at: string }>;
}

const SEVERITY_STYLE: Record<string, string> = {
  blocker: "border-rose-500/40 bg-rose-500/10 text-rose-200",
  major: "border-amber-500/40 bg-amber-500/10 text-amber-200",
  minor: "border-white/15 bg-white/[0.04] text-slate-300",
};

const semgrepId = (p: Proposal) => /id:\s*([\w.-]+)/.exec(p.semgrep?.yaml || "")?.[1] || "";
const noisy = (s: Stat) => s.suppressed >= 3 && s.suppressed * 2 >= s.semgrep + s.gate_b;

/** Rules the factory learned from findings: approve, edit or reject them, then commit them to the repo. */
export function RulesView({ repo }: { repo: string }) {
  const [data, setData] = useState<RulesPayload | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [form, setForm] = useState({ title: "", rule: "", paths: "" });

  const load = useCallback(async () => {
    const res = await fetch(`/api/rules?repo=${encodeURIComponent(repo)}`).catch(() => null);
    if (res?.ok) setData((await res.json()) as RulesPayload);
  }, [repo]);
  const running = Boolean(data?.learning?.running);
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), running ? 3000 : 15000);
    return () => window.clearInterval(t);
  }, [load, running]);

  const post = async (url: string, body: unknown, key: string) => {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(json.error || `HTTP ${res.status}`));
      await load();
      return json;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(null);
    }
  };

  const proposals = data?.proposals || [];
  const pending = proposals.filter((p) => p.status === "pending");
  const approved = proposals.filter((p) => p.status === "approved");
  const rejected = proposals.filter((p) => p.status === "rejected" || p.status === "retired");
  const toCommit = approved.filter((p) => !p.committedPr).length;
  const statFor = (p: Proposal) => (data?.stats || []).filter((s) => s.rule === p.title || (semgrepId(p) && s.rule === semgrepId(p)));
  const last = data?.learning?.lastResult;

  const card = (p: Proposal) => {
    const stats = statFor(p);
    const sum = (k: "semgrep" | "gate_b" | "suppressed") => stats.reduce((n, s) => n + (s[k] || 0), 0);
    return (
      <li key={p.id} className="rounded-xl border border-white/[0.08] bg-surface-2 p-3.5">
        {editing === p.id ? (
          <div className="space-y-2">
            <input className="w-full rounded-lg bg-black/30 px-2 py-1.5 text-[13px] text-white" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} aria-label="Rule title" />
            <textarea className="w-full rounded-lg bg-black/30 px-2 py-1.5 text-[12px] text-slate-200" rows={3} value={form.rule} onChange={(e) => setForm({ ...form, rule: e.target.value })} aria-label="Rule text" />
            <input className="w-full rounded-lg bg-black/30 px-2 py-1.5 font-mono text-[12px] text-slate-300" value={form.paths} onChange={(e) => setForm({ ...form, paths: e.target.value })} placeholder="paths, comma-separated (e.g. packages/server/**)" aria-label="Paths" />
            <div className="flex gap-2">
              <button
                type="button"
                className="btn"
                disabled={busy !== null}
                onClick={async () => {
                  const paths = form.paths.split(",").map((s) => s.trim()).filter(Boolean);
                  if (await post(`/api/rules/${p.id}`, { status: "approved", title: form.title, rule: form.rule, paths }, p.id)) setEditing(null);
                }}
              >
                <Check className="h-3.5 w-3.5" aria-hidden="true" /> Save &amp; approve
              </button>
              <button type="button" className="btn" onClick={() => setEditing(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-white">
                  {p.title}
                  {p.kind && p.kind !== "new" && (
                    <span className="ml-2 rounded border border-blue-500/35 bg-blue-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-blue-200">
                      {p.kind === "retire" ? "retires" : p.kind === "merge" ? "merges" : "edits"} an existing rule
                    </span>
                  )}
                </div>
                <div className="mt-0.5 text-[12px] leading-relaxed text-slate-300">{p.rule}</div>
              </div>
              <span className={`rounded-md border px-1.5 py-0.5 text-[11px] font-semibold ${SEVERITY_STYLE[p.severity] || SEVERITY_STYLE.minor}`}>{p.severity}</span>
            </div>
            {p.why && <div className="mt-1.5 text-[12px] text-slate-400">Why: {p.why}</div>}
            {(p.bad || p.good) && (
              <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                {p.bad && <pre className="factory-scroll overflow-x-auto rounded-lg border border-rose-500/20 bg-rose-500/[0.06] p-2 text-[11px] text-rose-100">✗ {p.bad}</pre>}
                {p.good && <pre className="factory-scroll overflow-x-auto rounded-lg border border-emerald-500/20 bg-emerald-500/[0.06] p-2 text-[11px] text-emerald-100">✓ {p.good}</pre>}
              </div>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400">
              {p.paths.map((path) => (
                <span key={path} className="rounded bg-white/[0.05] px-1.5 py-0.5 font-mono">{path}</span>
              ))}
              {p.semgrep && (
                <span
                  className={`rounded border px-1.5 py-0.5 ${p.semgrep.validated ? "border-emerald-500/35 text-emerald-200" : "border-amber-500/35 text-amber-200"}`}
                  title={JSON.stringify(p.semgrep.report || {})}
                >
                  {p.semgrep.validated ? `Semgrep rule ${semgrepId(p)} checked` : "Semgrep draft failed its check (rule kept as text)"}
                </span>
              )}
              {p.sources.length > 0 && <span>From: {p.sources.join(", ")}</span>}
            </div>
            {p.status === "approved" && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                <span className="text-slate-400">
                  Gate B cited {sum("gate_b")} · Semgrep hits {sum("semgrep")} · silenced {sum("suppressed")}
                </span>
                {p.effect && (
                  <span
                    className={`rounded border px-1.5 py-0.5 ${p.effect.after === 0 ? "border-emerald-500/30 text-emerald-200" : "border-amber-500/35 text-amber-200"}`}
                    title="Findings this rule came from, and findings of the same kind since it was approved"
                  >
                    Effect: {p.effect.before} finding{p.effect.before === 1 ? "" : "s"} before · {p.effect.after} since approval
                  </span>
                )}
                {p.decidedAt && Date.now() - Date.parse(p.decidedAt) > 90 * 86_400_000 && stats.every((st) => !st.lastAt || Date.now() - Date.parse(st.lastAt) > 90 * 86_400_000) && (
                  <span className="rounded border border-white/15 px-1.5 py-0.5 text-slate-400">no activity for 90+ days: consider retiring (or it is working)</span>
                )}
                {stats.some(noisy) && <span className="rounded border border-amber-500/35 px-1.5 py-0.5 text-amber-200">noisy: often silenced</span>}
                {p.committedPr ? (
                  <a className="text-emerald-300 hover:underline" href={p.committedPr} target="_blank" rel="noreferrer">
                    In repo PR ↗
                  </a>
                ) : (
                  <span className="text-slate-500">not yet committed to the repo</span>
                )}
              </div>
            )}
            <div className="mt-2.5 flex flex-wrap gap-2">
              {p.status !== "approved" && (
                <button type="button" className="btn" disabled={busy !== null} onClick={() => void post(`/api/rules/${p.id}`, { status: "approved" }, p.id)}>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" /> Approve
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={busy !== null}
                onClick={() => {
                  setForm({ title: p.title, rule: p.rule, paths: p.paths.join(", ") });
                  setEditing(p.id);
                }}
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden="true" /> Edit
              </button>
              {p.status !== "rejected" && (
                <button type="button" className="btn btn-danger" disabled={busy !== null} onClick={() => void post(`/api/rules/${p.id}`, { status: "rejected" }, p.id)}>
                  <X className="h-3.5 w-3.5" aria-hidden="true" /> {p.status === "approved" ? "Retire" : "Reject"}
                </button>
              )}
            </div>
          </>
        )}
      </li>
    );
  };

  return (
    <section className="panel-surface squircle rounded-2xl p-4 sm:p-5" aria-labelledby="rules-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="rules-heading" className="flex items-center gap-2 text-[15px] font-semibold text-white">
            <BookCheck className="h-4 w-4 text-blue-300" aria-hidden="true" /> Learned rules · {data?.repo || repo}
          </h2>
          <p className="mt-1 max-w-2xl text-[12px] text-slate-400">
            The factory turns review findings, CI failures, Gate B defects, reverts, blocked PRs and your instructions into
            general rules. Approved rules go to every implementer, fixer and Gate B straight away; open a PR to commit them
            to the repo&apos;s <code>.factory/</code> files.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn" disabled={running || busy !== null} onClick={() => void post("/api/rules/learn", { repo }, "learn")}>
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" /> {running ? "Learning…" : "Learn now"}
          </button>
          <button
            type="button"
            className="btn"
            disabled={toCommit === 0 || busy !== null}
            onClick={async () => {
              const res = await post("/api/rules/pr", { repo }, "pr");
              if (res?.url) setNotice(`Opened ${String(res.url)}`);
              else if (res?.reason) setNotice(String(res.reason));
            }}
          >
            <GitPullRequest className="h-3.5 w-3.5" aria-hidden="true" /> Open PR with {toCommit} approved rule{toCommit === 1 ? "" : "s"}
          </button>
        </div>
      </div>
      {last && !running && (
        <div className="mt-2 text-[11px] text-slate-500">
          Last run {data?.learning?.lastRunAt ? new Date(data.learning.lastRunAt).toLocaleString() : ""}:{" "}
          {"error" in last ? String(last.error) : "skipped" in last ? String(last.reason) : `${String(last.proposed)} rule(s) proposed from ${String(last.findings)} finding(s)`}
        </div>
      )}
      {error && <div role="alert" className="mt-2 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">{error}</div>}
      {notice && <div role="status" className="mt-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-200">{notice}</div>}

      <h3 className="mt-5 text-[12px] font-semibold uppercase tracking-wider text-slate-300">Waiting for you ({pending.length})</h3>
      {pending.length === 0 ? (
        <p className="mt-2 text-[12px] text-slate-500">No proposed rules. They appear after the nightly run, or when you click Learn now, once there are new findings.</p>
      ) : (
        <ul className="mt-2 space-y-2.5">{pending.map(card)}</ul>
      )}

      <h3 className="mt-5 text-[12px] font-semibold uppercase tracking-wider text-slate-300">Approved, in use ({approved.length})</h3>
      {approved.length === 0 ? <p className="mt-2 text-[12px] text-slate-500">None yet.</p> : <ul className="mt-2 space-y-2.5">{approved.map(card)}</ul>}

      {(data?.stats?.length ?? 0) > 0 && (
        <>
          <h3 className="mt-5 text-[12px] font-semibold uppercase tracking-wider text-slate-300">Rule activity</h3>
          <div className="factory-scroll mt-2 overflow-x-auto">
            <table className="w-full text-left text-[12px] text-slate-300">
              <thead className="text-[11px] text-slate-500">
                <tr>
                  <th className="py-1 pr-3 font-medium">Rule</th>
                  <th className="py-1 pr-3 font-medium">Semgrep hits</th>
                  <th className="py-1 pr-3 font-medium">Gate B cited</th>
                  <th className="py-1 pr-3 font-medium">Silenced</th>
                  <th className="py-1 font-medium">Last</th>
                </tr>
              </thead>
              <tbody>
                {[...(data?.stats || [])]
                  .sort((a, b) => b.semgrep + b.gate_b - (a.semgrep + a.gate_b))
                  .map((s) => (
                    <tr key={s.rule} className="border-t border-white/[0.06]">
                      <td className="py-1 pr-3 font-mono text-[11px]">
                        {s.rule} {noisy(s) && <span className="ml-1 rounded border border-amber-500/35 px-1 text-[10.5px] text-amber-200">noisy</span>}
                      </td>
                      <td className="py-1 pr-3">{s.semgrep}</td>
                      <td className="py-1 pr-3">{s.gate_b}</td>
                      <td className="py-1 pr-3">{s.suppressed}</td>
                      <td className="py-1 text-slate-500">{s.lastAt ? new Date(s.lastAt).toLocaleDateString() : ""}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {(rejected.length > 0 || (data?.autoRetired?.length ?? 0) > 0) && (
        <details className="mt-5">
          <summary className="cursor-pointer text-[12px] text-slate-400">Rejected or retired ({rejected.length})</summary>
          {(data?.autoRetired?.length ?? 0) > 0 && (
            <ul className="mt-2 space-y-1 text-[12px] text-amber-200">
              {data!.autoRetired!.map((r) => (
                <li key={`${r.rule}-${r.at}`}>
                  Auto-retired <code>{r.rule}</code> ({r.reason}, {new Date(r.at).toLocaleDateString()})
                </li>
              ))}
            </ul>
          )}
          <ul className="mt-2 space-y-2.5">{rejected.map(card)}</ul>
        </details>
      )}
    </section>
  );
}
