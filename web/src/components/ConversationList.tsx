import { MessageSquare, Pencil, Plus, Trash2 } from "lucide-react";

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
  messages: number;
  hasDraft: boolean;
  published: boolean;
  active: boolean;
}

function ago(iso: string) {
  const ms = Date.now() - Date.parse(iso || "");
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h ago`;
  return `${Math.round(min / 1440)}d ago`;
}

/** Claude Desktop-style list of Research & Plan conversations (shown on wide screens). */
export function ConversationList({
  threads,
  busy,
  onNew,
  onOpen,
  onRename,
  onDelete,
}: {
  threads: ConversationSummary[];
  busy: boolean;
  onNew: () => void;
  onOpen: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onDelete: (id: string, title: string) => void;
}) {
  return (
    <nav aria-label="Conversations" className="panel-surface squircle hidden h-full min-h-0 flex-col rounded-2xl p-2 lg:flex">
      <button type="button" className="btn mb-2 w-full justify-center" disabled={busy} onClick={onNew}>
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        New chat
      </button>
      <ul className="factory-scroll -mr-1 flex-1 space-y-0.5 overflow-y-auto pr-1">
        {threads.length === 0 && <li className="px-2 py-3 text-[12px] text-slate-500">No conversations yet.</li>}
        {threads.map((t) => (
          <li key={t.id} className="group relative">
            <button
              type="button"
              disabled={busy && !t.active}
              aria-current={t.active ? "true" : undefined}
              onClick={() => !t.active && onOpen(t.id)}
              className={`flex w-full items-start gap-2 rounded-lg px-2 py-2 text-left transition-colors ${
                t.active ? "bg-blue-500/15 text-white" : "text-slate-300 hover:bg-white/[0.05] disabled:opacity-50"
              }`}
            >
              <MessageSquare className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${t.active ? "text-blue-300" : "text-slate-500"}`} aria-hidden="true" />
              <span className="min-w-0 flex-1 pr-10">
                <span className="block truncate text-[12.5px] font-medium">{t.title}</span>
                <span className="block text-[11px] text-slate-500">
                  {ago(t.updatedAt)}
                  {t.hasDraft ? " · draft" : ""}
                  {t.published ? " · published" : ""}
                </span>
              </span>
            </button>
            <span className="absolute right-1.5 top-2 hidden items-center gap-0.5 group-hover:flex group-focus-within:flex">
              <button
                type="button"
                aria-label={`Rename ${t.title}`}
                className="rounded p-1 text-slate-400 hover:bg-white/[0.08] hover:text-white"
                onClick={() => {
                  const title = window.prompt("Rename conversation", t.title);
                  if (title?.trim()) onRename(t.id, title.trim());
                }}
              >
                <Pencil className="h-3 w-3" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={`Delete ${t.title}`}
                disabled={busy && t.active}
                className="rounded p-1 text-slate-400 hover:bg-rose-500/15 hover:text-rose-200 disabled:opacity-40"
                onClick={() => onDelete(t.id, t.title)}
              >
                <Trash2 className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          </li>
        ))}
      </ul>
    </nav>
  );
}
