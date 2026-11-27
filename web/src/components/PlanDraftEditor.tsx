import { useAutoAnimate } from "@formkit/auto-animate/react";
import { useState } from "react";

type Subtask = { id?: string; title: string; labels?: string[]; depends_on?: string[]; body?: string };
type Issue = { subtask: string | null; message: string };
type Draft = {
  epic: { title: string; body?: string; labels?: string[] };
  subtasks: Subtask[];
  lint?: { errors?: Issue[]; warnings?: Issue[]; waves?: string[][] } | null;
  review?: { driver?: string; verdict?: string; issues?: Array<{ subtask?: string; problem?: string; fix?: string }>; revised?: boolean } | null;
  [key: string]: unknown;
};

/** Edit, reorder, delete or regenerate subtasks before approval; shows checks, review and waves. */
export function PlanDraftEditor({
  draft,
  disabled,
  onSaved,
  onRegenerate,
}: {
  draft: Draft;
  disabled: boolean;
  onSaved: (draft: Draft) => void;
  onRegenerate: (instruction: string) => void;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  const [form, setForm] = useState<Subtask | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listRef] = useAutoAnimate<HTMLOListElement>();

  const save = async (subtasks: Subtask[]) => {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/planner/draft", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ draftPlan: { ...draft, subtasks } }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      onSaved(data.draftPlan);
      setEditing(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  const move = (idx: number, delta: number) => {
    const next = [...draft.subtasks];
    const [item] = next.splice(idx, 1);
    next.splice(Math.max(0, Math.min(next.length, idx + delta)), 0, item);
    void save(next);
  };
  const issuesFor = (id: string | undefined, list: Issue[] | undefined) => (list || []).filter((i) => i.subtask === id);
  const lint = draft.lint || {};
  const review = draft.review;

  return (
    <div className="w-full basis-full space-y-2 rounded-xl border border-white/[0.07] bg-surface-1 p-2.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className={`rounded px-1.5 py-0.5 font-semibold ${(lint.errors?.length ?? 0) > 0 ? "bg-rose-500/15 text-rose-200" : "bg-emerald-500/15 text-emerald-200"}`}>
          Checks: {(lint.errors?.length ?? 0) > 0 ? `${lint.errors!.length} problem(s)` : "passed"}
          {(lint.warnings?.length ?? 0) > 0 ? ` · ${lint.warnings!.length} warning(s)` : ""}
        </span>
        {review && (
          <span className={`rounded px-1.5 py-0.5 font-semibold ${review.verdict === "PASS" ? "bg-emerald-500/15 text-emerald-200" : "bg-amber-500/15 text-amber-200"}`}>
            Independent review ({review.driver}): {review.verdict}
            {review.revised ? " · revised" : ""}
          </span>
        )}
        {(lint.waves?.length ?? 0) > 0 && (
          <span className="text-slate-400">Runs in {lint.waves!.length} wave(s): {lint.waves!.map((w) => w.join(" + ")).join(" → ")}</span>
        )}
      </div>
      {issuesFor(null as unknown as string, lint.errors).map((i, k) => (
        <div key={`plan-${k}`} className="text-rose-200">• {i.message}</div>
      ))}
      {error && <div className="text-rose-300">{error}</div>}
      <ol ref={listRef} className="space-y-1.5">
        {draft.subtasks.map((st, idx) => (
          <li key={`${st.id}-${idx}`} className="rounded-lg bg-white/[0.03] p-2">
            {editing === idx && form ? (
              <div className="space-y-1.5">
                <input className="w-full rounded bg-black/30 px-2 py-1 text-white" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
                <input
                  className="w-full rounded bg-black/30 px-2 py-1 text-slate-200"
                  placeholder="labels, comma separated"
                  value={(form.labels || []).join(", ")}
                  onChange={(e) => setForm({ ...form, labels: e.target.value.split(",").map((l) => l.trim()).filter(Boolean) })}
                />
                <input
                  className="w-full rounded bg-black/30 px-2 py-1 text-slate-200"
                  placeholder="depends on (e.g. S1, S2)"
                  value={(form.depends_on || []).join(", ")}
                  onChange={(e) => setForm({ ...form, depends_on: e.target.value.split(",").map((d) => d.trim()).filter(Boolean) })}
                />
                <textarea className="h-40 w-full rounded bg-black/30 px-2 py-1 font-mono text-[11px] text-slate-200" value={form.body || ""} onChange={(e) => setForm({ ...form, body: e.target.value })} />
                <div className="flex gap-2">
                  <button type="button" disabled={saving} className="rounded bg-blue-600 px-2 py-1 font-semibold text-white" onClick={() => void save(draft.subtasks.map((s, i) => (i === idx ? form : s)))}>
                    {saving ? "Saving…" : "Save"}
                  </button>
                  <button type="button" className="rounded bg-white/10 px-2 py-1 text-slate-200" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-2">
                  <div className="font-semibold text-white">
                    {st.id} · {st.title}
                    {(st.depends_on?.length ?? 0) > 0 && <span className="ml-1 font-normal text-slate-400">(after {st.depends_on!.join(", ")})</span>}
                  </div>
                  <div className="flex shrink-0 gap-1 text-slate-300">
                    <button type="button" disabled={disabled || saving} title="Move up" onClick={() => move(idx, -1)}>↑</button>
                    <button type="button" disabled={disabled || saving} title="Move down" onClick={() => move(idx, 1)}>↓</button>
                    <button type="button" disabled={disabled} className="text-blue-300" onClick={() => { setEditing(idx); setForm({ ...st }); }}>Edit</button>
                    <button type="button" disabled={disabled} className="text-violet-300" onClick={() => onRegenerate(`Regenerate subtask ${st.id} ("${st.title}") with more precise files and acceptance criteria; keep the rest of the plan unchanged.`)}>
                      Regenerate
                    </button>
                    <button type="button" disabled={disabled || saving || draft.subtasks.length <= 1} className="text-rose-300" onClick={() => void save(draft.subtasks.filter((_, i) => i !== idx))}>
                      Delete
                    </button>
                  </div>
                </div>
                {issuesFor(st.id, lint.errors).map((i, k) => <div key={`e${k}`} className="text-rose-200">• {i.message}</div>)}
                {issuesFor(st.id, lint.warnings).map((i, k) => <div key={`w${k}`} className="text-amber-200">• {i.message}</div>)}
                {(review?.issues || []).filter((i) => i.subtask === st.id).map((i, k) => (
                  <div key={`r${k}`} className="text-amber-100">• Reviewer: {i.problem}{i.fix ? ` (fix: ${i.fix})` : ""}</div>
                ))}
              </>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
