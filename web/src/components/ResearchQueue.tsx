import { useCallback, useEffect, useState } from "react";

interface Entry {
  issue: number;
  title: string;
  stage: string;
  pr: number | null;
  stoppedBecause: string;
  since: string | null;
  holdsUp: number[];
  moves: number;
  maxMoves: number;
  why?: string;
}
interface Decided extends Entry {
  verdict: string;
  verdictText: string;
  researchedAt: string | null;
  by: string | null;
  rootCause: string;
  plan: string;
  question: string;
  recommendation: string;
  outcome: { kind: "done" | "moving" | "you"; text: string };
}
interface Queue {
  at: string;
  counts: { waiting: number; researching: number; forYou: number; handled: number; leftAlone: number };
  budget: { used: number; limit: number | null; byKind: Record<string, number> } | null;
  record: { hours: number; researched: number; verdicts: Record<string, number>; movedOn: number; reachedPullRequest: number };
  researching: Entry[];
  waiting: Entry[];
  forYou: Decided[];
  handled: Decided[];
  leftAlone: Entry[];
}

const ago = (iso: string | null) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 1 ? "just now" : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const OUTCOME_TONE: Record<string, string> = {
  done: "border-emerald-500/35 bg-emerald-500/10 text-emerald-200",
  moving: "border-blue-500/35 bg-blue-500/10 text-blue-200",
  you: "border-amber-500/40 bg-amber-500/10 text-amber-200",
};

function Head({ e, repoFull, right }: { e: Entry; repoFull: string; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
      <a href={`https://github.com/${repoFull}/issues/${e.issue}`} target="_blank" rel="noreferrer" className="min-w-0 flex-1 break-words text-[13px] font-semibold text-white hover:underline">
        <span className="font-mono text-slate-400">#{e.issue}</span> {e.title || "(no title recorded)"}
      </a>
      {right}
    </div>
  );
}

function Meta({ e }: { e: Entry }) {
  return (
    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
      {e.since && <span>stopped {ago(e.since)}</span>}
      {e.holdsUp.length > 0 && <span className="text-amber-300">holds up {e.holdsUp.map((n) => `#${n}`).join(", ")}</span>}
      <span>
        moved on by research {e.moves} of {e.maxMoves} times
      </span>
      {e.pr ? <span className="font-mono">PR #{e.pr}</span> : null}
    </div>
  );
}

function Why({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  const long = text.length > 220;
  return (
    <p className="mt-1.5 break-words text-[12px] text-slate-300">
      <span className="font-semibold text-slate-400">Why it stopped: </span>
      {long && !open ? `${text.slice(0, 220)}… ` : `${text} `}
      {long && (
        <button type="button" className="text-blue-300 hover:underline" onClick={() => setOpen((v) => !v)}>
          {open ? "less" : "more"}
        </button>
      )}
    </p>
  );
}

function DecidedCard({ e, repoFull, onDiscuss }: { e: Decided; repoFull: string; onDiscuss?: (issue: number) => void }) {
  const [open, setOpen] = useState(e.outcome.kind === "you");
  return (
    <li className={`rounded-xl border border-l-2 border-y-white/[0.08] border-r-white/[0.08] ${e.outcome.kind === "you" ? "border-l-amber-400/70" : e.outcome.kind === "done" ? "border-l-emerald-400/70" : "border-l-blue-400/60"} bg-surface-2 p-3 text-[12px]`}>
      <Head e={e} repoFull={repoFull} right={<span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${OUTCOME_TONE[e.outcome.kind]}`}>{e.outcome.text}</span>} />
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500">
        <span className="font-semibold text-violet-300">{e.verdictText}</span>
        {e.researchedAt && <span>researched {ago(e.researchedAt)}</span>}
        {e.by && <span>by {e.by}</span>}
        <span>
          moved on {e.moves} of {e.maxMoves} times
        </span>
      </div>
      {e.question && (
        <p className="mt-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-2.5 py-1.5 text-[12px] text-amber-100">
          <span className="font-semibold">Question for you: </span>
          {e.question}
          {e.recommendation ? (
            <>
              <br />
              <span className="font-semibold">It recommends: </span>
              {e.recommendation}
            </>
          ) : null}
        </p>
      )}
      <button type="button" className="mt-1.5 text-[11px] text-blue-300 hover:underline" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "Hide the diagnosis" : "Show the diagnosis"}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5 rounded-lg border border-white/[0.06] bg-black/20 p-2.5">
          {e.rootCause && (
            <p className="break-words text-slate-200">
              <span className="font-semibold text-slate-400">Diagnosis: </span>
              {e.rootCause}
            </p>
          )}
          {e.plan && (
            <p className="break-words text-slate-300">
              <span className="font-semibold text-slate-400">Plan it gave the next attempt: </span>
              {e.plan}
            </p>
          )}
          {e.stoppedBecause && e.outcome.kind === "you" && (
            <p className="break-words text-slate-400">
              <span className="font-semibold">Current stop: </span>
              {e.stoppedBecause}
            </p>
          )}
        </div>
      )}
      {e.outcome.kind === "you" && onDiscuss && (
        <div className="mt-2">
          <button type="button" className="btn" onClick={() => onDiscuss(e.issue)}>
            Discuss with the research agent
          </button>
        </div>
      )}
    </li>
  );
}

function Section({ title, count, help, children }: { title: string; count: number; help: string; children: React.ReactNode }) {
  return (
    <div className="mt-5">
      <h3 className="text-sm font-semibold text-white">
        {title} <span className="tabular-nums text-slate-400">{count}</span>
      </h3>
      <p className="mt-0.5 text-[12px] text-slate-400">{help}</p>
      {children}
    </div>
  );
}

/** The research agent's queue: what waits for it, what it is researching, what it decided, and what is left for you. */
export function ResearchQueue({ repoFull, onDiscuss, onOpenBlocked }: { repoFull: string; onDiscuss?: (issue: number) => void; onOpenBlocked?: () => void }) {
  const [data, setData] = useState<Queue | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    fetch("/api/research/queue")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => {
        setData(d);
        setError("");
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [load]);

  const c = data?.counts;
  return (
    <section className="rounded-2xl border border-white/[0.07] bg-surface-1 p-4 sm:p-5" aria-labelledby="research-title">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="research-title" className="text-lg font-semibold text-white">
          Research queue
        </h2>
        {data?.budget && (
          <span className="text-[12px] text-slate-400">
            research runs today: {data.budget.used}
            {data.budget.limit ? ` of ${data.budget.limit}` : ""}
          </span>
        )}
      </div>
      <p className="mt-1 text-[12px] text-slate-400">
        When the factory stops on an issue, a research agent looks at it before it reaches you. It reads the evidence and the code, then sends the work back with a plan, re-runs CI, makes it wait for other work, or asks you one
        question. It may move the same issue on at most {data?.waiting[0]?.maxMoves ?? data?.handled[0]?.maxMoves ?? 2} times.
      </p>
      {error && <p className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-200">Could not load the research queue: {error}</p>}
      {!data && !error && <p className="mt-3 text-[12px] text-slate-400">Loading…</p>}
      {data && c && (
        <>
          <dl className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            {[
              ["Being researched", c.researching],
              ["Waiting for research", c.waiting],
              ["Left for you", c.forYou],
              ["Moved on by research", c.handled],
            ].map(([label, n]) => (
              <div key={String(label)} className="rounded-xl border border-white/[0.07] bg-surface-2 px-3 py-2">
                <dt className="text-[11px] text-slate-400">{label}</dt>
                <dd className="text-xl font-semibold tabular-nums text-white">{n}</dd>
              </div>
            ))}
          </dl>
          {data.record.researched > 0 && (
            <p className="mt-2 text-[12px] text-slate-400">
              Last {Math.round(data.record.hours / 24)} days: {data.record.researched} stops researched. {data.record.movedOn} were moved on without you, and {data.record.reachedPullRequest} of those have reached a pull request or
              finished.
            </p>
          )}

          <Section title="Being researched now" count={c.researching} help="The research agent is reading the evidence for these.">
            {c.researching === 0 ? (
              <p className="mt-2 text-[12px] text-slate-500">Nothing is being researched at the moment.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.researching.map((e) => (
                  <li key={e.issue} className="rounded-xl border border-l-2 border-y-white/[0.08] border-l-violet-400/70 border-r-white/[0.08] bg-surface-2 p-3">
                    <Head e={e} repoFull={repoFull} right={<span className="rounded-full border border-violet-500/35 bg-violet-500/10 px-2 py-0.5 text-[11px] font-semibold text-violet-200">researching</span>} />
                    <Meta e={e} />
                    <Why text={e.stoppedBecause} />
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Waiting for research" count={c.waiting} help="Stopped issues the research agent takes on its next pass, the one that holds up the most other issues first. You do not need to act on these yet.">
            {c.waiting === 0 ? (
              <p className="mt-2 text-[12px] text-slate-500">Nothing is waiting.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.waiting.map((e) => (
                  <li key={e.issue} className="rounded-xl border border-l-2 border-y-white/[0.08] border-l-slate-500/70 border-r-white/[0.08] bg-surface-2 p-3">
                    <Head e={e} repoFull={repoFull} />
                    <Meta e={e} />
                    <Why text={e.stoppedBecause} />
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Left for you" count={c.forYou} help="Research asked you a question, found a fault in the factory itself, or the issue stopped again after its plan was tried.">
            {c.forYou === 0 ? (
              <p className="mt-2 text-[12px] text-slate-500">Nothing needs you.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.forYou.map((e) => (
                  <DecidedCard key={e.issue} e={e} repoFull={repoFull} onDiscuss={onDiscuss} />
                ))}
              </ul>
            )}
            {c.forYou > 0 && onOpenBlocked && (
              <button type="button" className="mt-2 text-[12px] text-blue-300 hover:underline" onClick={onOpenBlocked}>
                Retry, defer or close them in Blocked
              </button>
            )}
          </Section>

          <Section title="Moved on by research" count={c.handled} help="What the research agent decided in the last three days, and where each issue is now.">
            {c.handled === 0 ? (
              <p className="mt-2 text-[12px] text-slate-500">Nothing yet.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {data.handled.map((e) => (
                  <DecidedCard key={e.issue} e={e} repoFull={repoFull} />
                ))}
              </ul>
            )}
          </Section>

          {c.leftAlone > 0 && (
            <Section title="Stopped, and not researched again" count={c.leftAlone} help="The research agent will not take these: they wait for you in Blocked.">
              <ul className="mt-2 space-y-2">
                {data.leftAlone.map((e) => (
                  <li key={e.issue} className="rounded-xl border border-white/[0.08] bg-surface-2 p-3">
                    <Head e={e} repoFull={repoFull} />
                    <p className="mt-1 text-[11px] text-slate-500">Not researched because {e.why}.</p>
                    <Why text={e.stoppedBecause} />
                  </li>
                ))}
              </ul>
            </Section>
          )}
        </>
      )}
    </section>
  );
}
