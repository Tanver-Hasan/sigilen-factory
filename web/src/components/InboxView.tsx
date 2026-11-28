import { useEffect, useState } from "react";

interface InboxEntry {
  kind: "decision" | "blocked" | "rules" | "coordinator" | "credentials" | "watchdog" | "self_test";
  issue?: number;
  pr?: number | null;
  title?: string;
  detail: string;
  at?: string;
}

const KIND_LABEL: Record<InboxEntry["kind"], string> = {
  decision: "Decision needed",
  blocked: "Blocked",
  rules: "Rules to approve",
  coordinator: "Questions before building",
  credentials: "Login or token",
  watchdog: "Factory health",
  self_test: "Self-test failed",
};

/** Everything that needs the owner, in one place (the factory mostly waits on these). */
export function InboxView({
  repoFull,
  onOpen,
  onDiscuss,
}: {
  repoFull: string;
  onOpen: (view: "backlog" | "rules") => void;
  onDiscuss: (issue: number) => void;
}) {
  const [data, setData] = useState<{ total: number; entries: InboxEntry[] } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetch("/api/inbox")
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d) => alive && (setData(d), setError("")))
        .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    void load();
    const t = window.setInterval(load, 15_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);

  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-5" aria-labelledby="inbox-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="inbox-title" className="text-base font-semibold text-white">
          Needs you{data ? ` (${data.total})` : ""}
        </h2>
        <button type="button" className="btn" onClick={() => void fetch("/api/self-test", { method: "POST" })}>
          Run self-test
        </button>
      </div>
      <p className="mt-1 text-[12px] text-slate-400">Decisions, blocked work, approvals and factory health in one list. A daily digest of this list goes to your alert channel.</p>
      {error && <p className="mt-3 text-[12px] text-rose-300">Could not load the inbox: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && data.total === 0 && <p className="mt-3 text-[12px] text-emerald-300">Nothing needs you right now.</p>}
      <ul className="mt-3 space-y-2">
        {data?.entries.map((e, i) => (
          <li key={`${e.kind}-${e.issue ?? i}`} className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200">{KIND_LABEL[e.kind] || e.kind}</span>
              {e.issue ? (
                <a href={`https://github.com/${repoFull}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="font-semibold text-white hover:underline">
                  #{e.issue} {e.title}
                </a>
              ) : null}
              {e.pr ? (
                <a href={`https://github.com/${repoFull}/pull/${e.pr}`} target="_blank" rel="noreferrer" className="font-mono text-[11px] text-emerald-200 hover:underline">
                  PR #{e.pr} ↗
                </a>
              ) : null}
              {(e.kind === "decision" || e.kind === "blocked") && e.issue ? (
                <span className="ml-auto flex gap-2">
                  <button type="button" className="btn btn-primary" onClick={() => onDiscuss(e.issue as number)} title="Discuss with the research agent, then retry, return to the queue, close or redesign">
                    Discuss
                  </button>
                  <button type="button" className="btn" onClick={() => onOpen("backlog")}>
                    Open in Build
                  </button>
                </span>
              ) : null}
              {e.kind === "rules" && (
                <button type="button" className="btn ml-auto" onClick={() => onOpen("rules")}>
                  Open Rules
                </button>
              )}
            </div>
            <p className="mt-1 whitespace-pre-line text-slate-300">{e.detail}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
