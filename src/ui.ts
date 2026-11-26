/**
 * Self-contained local Control UI served by the Flue Hono server at GET /.
 * Connects directly to /api/plan, /api/status, and Flue's native /agents/factory/:id endpoints.
 */
export function renderControlUiHtml({
  defaultRepo,
  defaultEpic,
}: {
  defaultRepo: string;
  defaultEpic: string;
}): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VerifyX Software Factory — Flue Control</title>
  <style>
    :root { color-scheme: dark; --bg: #0b0e14; --panel: #131824; --border: #252d3d; --text: #e6edf3; --muted: #8b949e; --accent: #3b82f6; --ok: #22c55e; --warn: #eab308; --err: #ef4444; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.45; }
    header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; padding: 14px 20px; border-bottom: 1px solid var(--border); background: var(--panel); }
    header h1 { font-size: 16px; margin: 0; font-weight: 600; }
    .controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, select, button { background: #0d1117; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 7px 10px; font-size: 13px; }
    button { cursor: pointer; background: var(--accent); border-color: var(--accent); font-weight: 600; }
    button.secondary { background: #1c2436; border-color: var(--border); font-weight: 500; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    main { display: grid; grid-template-columns: 1.15fr 1fr; gap: 16px; padding: 16px 20px; max-width: 1440px; margin: 0 auto; }
    @media (max-width: 960px) { main { grid-template-columns: 1fr; } }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
    .card h2 { font-size: 14px; margin: 0; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; display: flex; justify-content: space-between; align-items: center; }
    .badge { display: inline-block; font-size: 11px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); }
    .badge.high { border-color: var(--err); color: #fca5a5; }
    .badge.standard { border-color: var(--accent); color: #93c5fd; }
    .badge.fast { border-color: var(--ok); color: #86efac; }
    .badge.warn { border-color: var(--warn); color: #fde047; }
    .list { display: flex; flex-direction: column; gap: 8px; max-height: 440px; overflow-y: auto; }
    .item { padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: #0e131d; font-size: 13px; }
    .item-head { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
    .item-meta { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .transcript { display: flex; flex-direction: column; gap: 10px; height: 420px; overflow-y: auto; padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: #0a0d13; font-size: 13px; }
    .msg { padding: 8px 10px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
    .msg.user { background: #172554; align-self: flex-end; max-width: 88%; }
    .msg.assistant { background: #151b28; border: 1px solid var(--border); }
    .msg .role { font-size: 11px; color: var(--muted); margin-bottom: 4px; display: block; text-transform: uppercase; }
    .chat-form { display: flex; gap: 8px; }
    .chat-form input { flex: 1; }
    .meta-bar { font-size: 12px; color: var(--muted); display: flex; gap: 12px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <header>
    <h1>VerifyX Software Factory <span class="badge">Flue 2.3 Local</span></h1>
    <div class="controls">
      <select id="repo">
        <option value="VerifyX" ${defaultRepo === "VerifyX" ? "selected" : ""}>VerifyX</option>
        <option value="verifyx-agentd" ${defaultRepo === "verifyx-agentd" ? "selected" : ""}>verifyx-agentd</option>
        <option value="verifyx-playground" ${defaultRepo === "verifyx-playground" ? "selected" : ""}>verifyx-playground</option>
        <option value="verifyx-www" ${defaultRepo === "verifyx-www" ? "selected" : ""}>verifyx-www</option>
      </select>
      <input id="epic" type="number" placeholder="Epic #" value="${defaultEpic}" style="width: 96px;" />
      <button id="refreshBtn" class="secondary" type="button">Refresh Plan</button>
      <button id="shepherdBtn" class="secondary" type="button">Shepherd PRs</button>
      <button id="runBtn" type="button">Run Next Subtask</button>
    </div>
  </header>

  <main>
    <section class="card">
      <h2><span>Epic Backlog</span><span id="epicProgress" class="badge">Loading...</span></h2>
      <div id="statusBar" class="meta-bar"></div>
      <div id="eligibleList" class="list"></div>
      <h2><span>Skipped / Waiting</span><span id="skippedCount" class="badge">0</span></h2>
      <div id="skippedList" class="list" style="max-height: 220px;"></div>
    </section>

    <section class="card">
      <h2>
        <span>Durable Flue Director Stream</span>
        <span id="convBadge" class="badge">factory-verifyx</span>
      </h2>
      <div id="transcript" class="transcript"></div>
      <form id="chatForm" class="chat-form">
        <input id="chatInput" type="text" placeholder="Ask FactoryDirector (e.g. 'Plan epic 1128' or 'Run next subtask')" />
        <button id="sendBtn" type="submit">Send</button>
      </form>
    </section>
  </main>

  <script>
    const repoEl = document.getElementById('repo');
    const epicEl = document.getElementById('epic');
    const eligibleEl = document.getElementById('eligibleList');
    const skippedEl = document.getElementById('skippedList');
    const progressEl = document.getElementById('epicProgress');
    const skippedCountEl = document.getElementById('skippedCount');
    const statusBarEl = document.getElementById('statusBar');
    const transcriptEl = document.getElementById('transcript');
    const convBadgeEl = document.getElementById('convBadge');

    function convId() {
      return 'factory-' + repoEl.value.toLowerCase();
    }

    function esc(str) {
      return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    async function loadPlan() {
      progressEl.textContent = 'Loading...';
      const qs = new URLSearchParams({ repo: repoEl.value });
      if (epicEl.value) qs.set('epic', epicEl.value);
      const [planRes, statusRes] = await Promise.all([
        fetch('/api/plan?' + qs.toString()),
        fetch('/api/status')
      ]);
      const plan = await planRes.json();
      const status = await statusRes.json();

      statusBarEl.innerHTML =
        '<span>Mode: <strong>' + esc(status.executionMode) + '</strong></span>' +
        '<span>Merge: <strong>' + esc(status.mergePolicy) + '</strong></span>' +
        '<span>Impl: <strong>' + esc(status.drivers?.implementer) + '</strong></span>' +
        '<span>Verify: <strong>' + esc(status.drivers?.verifier) + '</strong></span>';

      if (plan.epic?.progress) {
        const p = plan.epic.progress;
        progressEl.textContent = '#' + plan.epic.number + ' — ' + p.completed + '/' + p.total + ' (' + p.percentCompleted + '%)';
      } else {
        progressEl.textContent = (plan.eligible?.length ?? 0) + ' queued';
      }

      eligibleEl.innerHTML = (plan.eligible || []).map((item) =>
        '<div class="item"><div class="item-head"><strong>#' + item.number + ' ' + esc(item.title) + '</strong>' +
        '<span class="badge ' + esc(item.tier) + '">' + esc(item.tier) + '</span></div>' +
        '<div class="item-meta">' + esc((item.labels || []).join(', ')) + '</div></div>'
      ).join('') || '<div class="item">No eligible subtasks right now.</div>';

      const skipped = plan.skipped || [];
      skippedCountEl.textContent = String(skipped.length);
      skippedEl.innerHTML = skipped.map((s) =>
        '<div class="item"><div class="item-head"><strong>#' + s.number + ' ' + esc(s.title) + '</strong>' +
        '<span class="badge warn">' + esc(s.reason) + '</span></div>' +
        (s.openDeps?.length ? '<div class="item-meta">Waiting on: #' + s.openDeps.join(', #') + '</div>' : '') +
        '</div>'
      ).join('') || '<div class="item">None skipped.</div>';
    }

    async function loadHistory() {
      const id = convId();
      convBadgeEl.textContent = id;
      try {
        const res = await fetch('/agents/factory/' + encodeURIComponent(id) + '?view=history');
        if (!res.ok) return;
        const data = await res.json();
        const messages = data.messages || [];
        transcriptEl.innerHTML = messages.map((m) => {
          const text = (m.parts || []).map((p) => {
            if (p.type === 'text') return p.text;
            if (p.type === 'dynamic-tool') return '[tool:' + p.toolName + '] ' + JSON.stringify(p.output ?? p.input ?? {}, null, 2);
            return '';
          }).filter(Boolean).join('\\n');
          return '<div class="msg ' + esc(m.role) + '"><span class="role">' + esc(m.role) + '</span>' + esc(text) + '</div>';
        }).join('') || '<div class="item-meta">No durable conversation turns yet. Click "Run Next Subtask" or send a message below.</div>';
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
      } catch {}
    }

    async function sendToDirector(body) {
      const id = convId();
      await fetch('/agents/factory/' + encodeURIComponent(id), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'user', body })
      });
      await loadHistory();
    }

    document.getElementById('refreshBtn').onclick = () => { loadPlan(); loadHistory(); };
    document.getElementById('shepherdBtn').onclick = () =>
      sendToDirector('Run shepherd_prs for repository ' + repoEl.value + ' and report every PR outcome.');
    document.getElementById('runBtn').onclick = () =>
      sendToDirector('Run run_factory_pass for repository ' + repoEl.value + (epicEl.value ? ' on epic ' + epicEl.value : '') + ' with maxSubtasks=1.');

    document.getElementById('chatForm').onsubmit = async (e) => {
      e.preventDefault();
      const input = document.getElementById('chatInput');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      await sendToDirector(text);
    };

    repoEl.onchange = () => { loadPlan(); loadHistory(); };
    loadPlan();
    loadHistory();
    setInterval(loadHistory, 4000);
  </script>
</body>
</html>`;
}
