/**
 * Self-contained local Mission Control UI served by the Flue Hono server at GET /.
 * Connects to /api/plan, /api/status, /api/logs, /api/run, /api/shepherd, and /agents/factory/:id.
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
  <meta name="color-scheme" content="dark" />
  <title>Sigilen Factory — Mission Control</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #070a10;
      --surface: #0e131d;
      --surface-2: #141b29;
      --surface-hover: #1a2334;
      --border: #232d42;
      --border-strong: #32405c;
      --text: #eef2f8;
      --muted: #93a1b8;
      --accent: #60a5fa;
      --accent-strong: #3b82f6;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --purple: #c084fc;
      --scrollbar-thumb: #3c4b69;
      --scrollbar-track: #0c111a;
      accent-color: var(--accent-strong);
      scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
    }
    @supports not (scrollbar-color: auto) {
      *::-webkit-scrollbar { width: 10px; height: 10px; }
      *::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 6px; }
      *::-webkit-scrollbar-track { background: var(--scrollbar-track); }
    }
    ::selection { background: rgba(96, 165, 250, 0.32); color: #fff; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background:
        radial-gradient(1000px 420px at 15% -10%, rgba(59, 130, 246, 0.14), transparent 60%),
        radial-gradient(800px 380px at 85% -10%, rgba(192, 132, 252, 0.10), transparent 60%),
        var(--bg);
      color: var(--text);
      line-height: 1.5;
      min-height: 100vh;
    }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    /* Top Header */
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      flex-wrap: wrap;
      gap: 14px;
      align-items: center;
      justify-content: space-between;
      padding: 12px 24px;
      border-bottom: 1px solid var(--border);
      background: rgba(11, 15, 24, 0.88);
      backdrop-filter: blur(12px);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-mark {
      width: 32px; height: 32px; border-radius: 8px;
      background: linear-gradient(135deg, #3b82f6, #8b5cf6);
      display: grid; place-items: center; font-weight: 800; font-size: 14px; color: #fff;
      box-shadow: 0 0 20px rgba(59, 130, 246, 0.35);
    }
    .brand h1 { font-size: 15px; margin: 0; font-weight: 700; letter-spacing: -0.01em; }
    .brand-sub { font-size: 12px; color: var(--muted); display: flex; align-items: center; gap: 8px; }
    .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; background: var(--ok); }
    .dot.running { background: var(--warn); box-shadow: 0 0 0 4px rgba(251, 191, 36, 0.22); animation: pulse 1.6s infinite; }
    .dot.off { background: var(--muted); }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }

    .controls { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    input, select, button {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 11px;
      font-size: 13px;
      font-family: inherit;
    }
    input::placeholder { color: var(--muted); }
    input:focus-visible, select:focus-visible, button:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 1px;
    }
    button {
      cursor: pointer;
      font-weight: 600;
      transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
    }
    button.primary {
      background: linear-gradient(180deg, #3b82f6, #2563eb);
      border-color: #3b82f6;
      color: #fff;
    }
    button.primary:hover:not(:disabled) { background: linear-gradient(180deg, #60a5fa, #3b82f6); }
    button.secondary:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--border-strong); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }

    /* Main Container & KPI Strip */
    .shell { max-width: 1500px; margin: 0 auto; padding: 18px 24px 32px; display: flex; flex-direction: column; gap: 16px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
    @media (max-width: 1100px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    @media (max-width: 600px) { .kpi-grid { grid-template-columns: 1fr; } }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 13px 15px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
    .kpi-val { font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .kpi-sub { font-size: 12px; color: var(--muted); }
    .progress-track { width: 100%; height: 6px; background: var(--surface-2); border-radius: 999px; overflow: hidden; margin-top: 2px; }
    .progress-fill { height: 100%; background: linear-gradient(90deg, var(--accent-strong), var(--ok)); border-radius: 999px; transition: width 0.35s ease; }

    /* Two-column Workspace */
    .workspace { display: grid; grid-template-columns: 1.05fr 1.15fr; gap: 16px; align-items: start; }
    @media (max-width: 1040px) { .workspace { grid-template-columns: 1fr; } }
    .col { display: flex; flex-direction: column; gap: 16px; }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .card-head h2 {
      font-size: 13px;
      margin: 0;
      color: var(--muted);
      text-transform: uppercase;
      letter-spacing: 0.06em;
      font-weight: 700;
    }

    /* Pills & Badges */
    .pill {
      display: inline-flex; align-items: center; gap: 5px;
      font-size: 11px; font-weight: 600;
      padding: 2px 8px; border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
      white-space: nowrap;
    }
    .pill.high, .pill.err, .pill.blocked { border-color: rgba(248, 113, 113, 0.45); background: rgba(248, 113, 113, 0.12); color: #fecaca; }
    .pill.standard, .pill.info, .pill.implementing { border-color: rgba(96, 165, 250, 0.45); background: rgba(96, 165, 250, 0.12); color: #bfdbfe; }
    .pill.fast, .pill.ok, .pill.connected, .pill.pr_open, .pill.auto_merged { border-color: rgba(52, 211, 153, 0.45); background: rgba(52, 211, 153, 0.12); color: #a7f3d0; }
    .pill.warn, .pill.needs_owner_approval, .pill.ready_for_review { border-color: rgba(251, 191, 36, 0.45); background: rgba(251, 191, 36, 0.12); color: #fde68a; }
    .pill.purple { border-color: rgba(192, 132, 252, 0.45); background: rgba(192, 132, 252, 0.12); color: #e9d5ff; }

    /* Issue & Item Lists */
    .list { display: flex; flex-direction: column; gap: 8px; max-height: 360px; overflow-y: auto; padding-right: 2px; }
    .item {
      padding: 11px 12px;
      border: 1px solid var(--border);
      border-radius: 10px;
      background: var(--surface-2);
      font-size: 13px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .item:hover { border-color: var(--border-strong); }
    .item-head { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; }
    .item-title { font-weight: 600; color: var(--text); }
    .item-meta { font-size: 12px; color: var(--muted); display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .tag { font-size: 11px; padding: 1px 6px; border-radius: 5px; background: rgba(148, 163, 184, 0.12); color: var(--muted); }
    .empty { font-size: 13px; color: var(--muted); padding: 12px; text-align: center; border: 1px dashed var(--border); border-radius: 8px; }

    /* Tabs */
    .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 10px; flex-wrap: wrap; }
    .tab {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
    }
    .tab:hover { color: var(--text); background: var(--surface-2); }
    .tab[aria-selected="true"] {
      color: var(--text);
      background: var(--surface-2);
      border-color: var(--border-strong);
    }
    .tabpanel { display: none; flex-direction: column; gap: 12px; }
    .tabpanel.active { display: flex; }

    /* Live Logs Terminal */
    .log-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .log-stream {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 12px;
      line-height: 1.55;
      background: #06090f;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      height: 480px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .log-row { display: grid; grid-template-columns: 74px 54px 1fr; gap: 8px; padding: 3px 4px; border-radius: 4px; word-break: break-word; }
    .log-row:hover { background: rgba(255, 255, 255, 0.03); }
    .log-ts { color: #64748b; }
    .log-lvl { font-weight: 700; text-transform: uppercase; font-size: 11px; }
    .log-lvl.info { color: var(--accent); }
    .log-lvl.warn { color: var(--warn); }
    .log-lvl.error { color: var(--err); }
    .log-event { color: #e2e8f0; font-weight: 600; }
    .log-detail { color: #94a3b8; margin-left: 6px; }

    /* Capabilities Grid (Skills, MCP, Drivers) */
    .cap-section h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin: 0 0 8px; }
    .cap-grid { display: grid; grid-template-columns: 1fr; gap: 8px; }
    .cap-card {
      padding: 10px 12px;
      border: 1px solid var(--border);
      border-radius: 9px;
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .cap-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
    .cap-name { font-weight: 600; font-size: 13px; color: var(--text); }
    .cap-desc { font-size: 12px; color: var(--muted); }
    .code-inline { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px; color: var(--accent); }

    /* Director Chat */
    .transcript {
      display: flex; flex-direction: column; gap: 10px;
      height: 410px; overflow-y: auto; padding: 12px;
      border: 1px solid var(--border); border-radius: 10px; background: #06090f; font-size: 13px;
    }
    .msg { padding: 9px 11px; border-radius: 9px; white-space: pre-wrap; word-break: break-word; }
    .msg.user { background: #172554; align-self: flex-end; max-width: 88%; }
    .msg.assistant { background: var(--surface-2); border: 1px solid var(--border); }
    .msg.system { background: rgba(52, 211, 153, 0.10); border: 1px solid rgba(52, 211, 153, 0.35); color: #a7f3d0; font-size: 12px; }
    .msg .role { font-size: 11px; color: var(--muted); margin-bottom: 4px; display: block; text-transform: uppercase; }
    .chat-form { display: flex; gap: 8px; flex-wrap: wrap; }
    .chat-form input { flex: 1; min-width: 180px; }
    .approval-box { margin-top: 6px; padding-top: 8px; border-top: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
    .approval-box textarea {
      width: 100%; min-height: 58px; resize: vertical;
      background: #080c14; color: var(--text); border: 1px solid var(--border);
      border-radius: 7px; padding: 7px 9px; font-size: 12px; font-family: inherit;
    }
    .approval-actions { display: flex; gap: 6px; justify-content: flex-end; flex-wrap: wrap; }
    .toast { font-size: 12px; color: var(--ok); min-height: 18px; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">VX</div>
      <div>
        <h1>Sigilen Software Factory</h1>
        <div class="brand-sub">
          <span id="liveDot" class="dot"></span>
          <span id="liveStatusText">Flue 2.3 · Connecting...</span>
        </div>
      </div>
    </div>

    <div class="controls">
      <select id="repo" aria-label="Target repository">
        <option value="Sigilen" ${defaultRepo === "Sigilen" ? "selected" : ""}>Sigilen</option>
        <option value="sigilen-agentd" ${defaultRepo === "sigilen-agentd" ? "selected" : ""}>sigilen-agentd</option>
        <option value="sigilen-playground" ${defaultRepo === "sigilen-playground" ? "selected" : ""}>sigilen-playground</option>
        <option value="sigilen-www" ${defaultRepo === "sigilen-www" ? "selected" : ""}>sigilen-www</option>
      </select>
      <select id="epicSelect" aria-label="Select Epic" style="max-width: 280px;">
        <option value="${defaultEpic}">Loading epics (#${defaultEpic})...</option>
      </select>
      <button id="focusBtn" class="secondary" type="button" title="Persist this Repo & Epic as the active factory focus">Set Focus</button>
      <button id="refreshBtn" class="secondary" type="button">Refresh</button>
      <button id="shepherdBtn" class="secondary" type="button">Shepherd PRs</button>
      <button id="runBtn" class="primary" type="button">Run Next Subtask</button>
    </div>
  </header>

  <div class="shell">
    <section class="kpi-grid" aria-label="Factory summary">
      <div class="kpi">
        <div class="kpi-label">Epic Progress</div>
        <div id="kpiEpic" class="kpi-val">Loading...</div>
        <div class="progress-track"><div id="kpiProgressBar" class="progress-fill" style="width: 0%"></div></div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Runtime &amp; Policy</div>
        <div id="kpiRuntime" class="kpi-val">—</div>
        <div id="kpiCron" class="kpi-sub">—</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Subscription Failover</div>
        <div id="kpiImpl" class="kpi-val">—</div>
        <div id="kpiVerify" class="kpi-sub">—</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Loaded Capabilities</div>
        <div id="kpiCaps" class="kpi-val">—</div>
        <div id="kpiCooldowns" class="kpi-sub">No active cooldowns</div>
      </div>
    </section>

    <div class="workspace">
      <div class="col">
        <section class="card">
          <div class="card-head">
            <h2>Eligible Backlog</h2>
            <span id="eligibleCount" class="pill standard">0 ready</span>
          </div>
          <div id="eligibleList" class="list"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>Tracked Factory Runs</h2>
            <span id="trackedCount" class="pill">0 tracked</span>
          </div>
          <div id="trackedList" class="list"></div>
        </section>

        <section class="card">
          <div class="card-head">
            <h2>Skipped / Waiting</h2>
            <span id="skippedCount" class="pill warn">0</span>
          </div>
          <div id="skippedList" class="list" style="max-height: 220px;"></div>
        </section>
      </div>

      <div class="col">
        <section class="card">
          <div class="tabs" role="tablist" aria-label="Control panels">
            <button class="tab" role="tab" id="tab-logs" aria-selected="true" aria-controls="panel-logs" type="button">Live Logs</button>
            <button class="tab" role="tab" id="tab-chat" aria-selected="false" aria-controls="panel-chat" type="button">Agent Shell &amp; Approvals</button>
            <button class="tab" role="tab" id="tab-caps" aria-selected="false" aria-controls="panel-caps" type="button">Skills, MCP &amp; Drivers</button>
          </div>

          <div id="panel-logs" class="tabpanel active" role="tabpanel" aria-labelledby="tab-logs">
            <div class="log-toolbar">
              <span id="logSummary">Polling live logs every 2.5s...</span>
              <div style="display:flex; gap:8px; align-items:center;">
                <label style="display:inline-flex; gap:5px; align-items:center; cursor:pointer;">
                  <input id="autoScroll" type="checkbox" checked /> Auto-scroll
                </label>
                <button id="clearLogsBtn" class="secondary" type="button" style="padding:4px 9px; font-size:12px;">Clear</button>
              </div>
            </div>
            <div id="logStream" class="log-stream"></div>
            <div id="actionToast" class="toast" aria-live="polite"></div>
          </div>

          <div id="panel-caps" class="tabpanel" role="tabpanel" aria-labelledby="tab-caps">
            <div class="cap-section">
              <h3>Loaded Agent Skills</h3>
              <div id="skillsGrid" class="cap-grid"></div>
            </div>
            <div class="cap-section">
              <h3>MCP Servers</h3>
              <div id="mcpGrid" class="cap-grid"></div>
            </div>
            <div class="cap-section">
              <h3>Worker Subscriptions &amp; Model Tiers</h3>
              <div id="driversGrid" class="cap-grid"></div>
            </div>
          </div>

          <div id="panel-chat" class="tabpanel" role="tabpanel" aria-labelledby="tab-chat">
            <div class="card-head">
              <span class="kpi-sub">Talk to your subscription agent (read-only) or type <span class="code-inline">/approve 538 your decision</span></span>
              <select id="shellDriver" aria-label="Agent driver" style="padding:4px 8px; font-size:12px;">
                <option value="auto">Auto (exact coding LLM → failover)</option>
                <option value="claude">Claude Code</option>
                <option value="antigravity">Antigravity Pro</option>
                <option value="cursor">Cursor CLI</option>
              </select>
            </div>
            <div id="transcript" class="transcript"></div>
            <form id="chatForm" class="chat-form">
              <input id="chatInput" type="text" placeholder="Ask agent, or type: /focus epic 913 · /focus issue 538 · /approve 538 <decision>" />
              <button id="sendBtn" class="primary" type="submit">Send</button>
            </form>
          </div>
        </section>
      </div>
    </div>
  </div>

  <script>
    const repoEl = document.getElementById('repo');
    const epicEl = document.getElementById('epicSelect');
    const focusBtn = document.getElementById('focusBtn');
    const eligibleEl = document.getElementById('eligibleList');
    const trackedEl = document.getElementById('trackedList');
    const skippedEl = document.getElementById('skippedList');
    const eligibleCountEl = document.getElementById('eligibleCount');
    const trackedCountEl = document.getElementById('trackedCount');
    const skippedCountEl = document.getElementById('skippedCount');
    const logStreamEl = document.getElementById('logStream');
    const logSummaryEl = document.getElementById('logSummary');
    const autoScrollEl = document.getElementById('autoScroll');
    const toastEl = document.getElementById('actionToast');
    const liveDotEl = document.getElementById('liveDot');
    const liveStatusTextEl = document.getElementById('liveStatusText');
    const runBtn = document.getElementById('runBtn');
    const shepherdBtn = document.getElementById('shepherdBtn');

    function convId() { return 'factory-' + repoEl.value.toLowerCase(); }
    function esc(str) {
      return String(str ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function ghIssueUrl(repoFull, num) {
      return 'https://github.com/' + repoFull + '/issues/' + num;
    }

    // Accessible tab switching
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', 'false'));
        document.querySelectorAll('.tabpanel').forEach((p) => p.classList.remove('active'));
        btn.setAttribute('aria-selected', 'true');
        document.getElementById(btn.getAttribute('aria-controls')).classList.add('active');
      });
    });

    function setActiveRunUi(activeRun) {
      if (activeRun) {
        liveDotEl.className = 'dot running';
        liveStatusTextEl.textContent = 'Running ' + activeRun.kind + ' on ' + activeRun.repo + (activeRun.epic ? ' #' + activeRun.epic : '');
        runBtn.disabled = true;
        shepherdBtn.disabled = true;
      } else {
        liveDotEl.className = 'dot';
        liveStatusTextEl.textContent = 'Flue 2.3 · Subscription Mode Ready';
        runBtn.disabled = false;
        shepherdBtn.disabled = false;
      }
    }

    async function loadPlanAndStatus() {
      const qs = new URLSearchParams({ repo: repoEl.value });
      if (epicEl.value) qs.set('epic', epicEl.value);

      const [planRes, statusRes] = await Promise.all([
        fetch('/api/plan?' + qs.toString()),
        fetch('/api/status')
      ]);
      const plan = await planRes.json();
      const status = await statusRes.json();

      setActiveRunUi(status.activeRun);

      // KPIs
      if (plan.epic?.progress) {
        const p = plan.epic.progress;
        document.getElementById('kpiEpic').innerHTML =
          '<span>#' + plan.epic.number + '</span>' +
          '<span class="pill ok">' + p.completed + '/' + p.total + ' (' + p.percentCompleted + '%)</span>';
        document.getElementById('kpiProgressBar').style.width = p.percentCompleted + '%';
      } else {
        document.getElementById('kpiEpic').textContent = (plan.eligible?.length ?? 0) + ' queued';
        document.getElementById('kpiProgressBar').style.width = '0%';
      }

      document.getElementById('kpiRuntime').innerHTML =
        '<span class="pill standard">' + esc(status.executionMode) + '</span>' +
        '<span class="pill purple">' + esc(status.mergePolicy) + '</span>';
      document.getElementById('kpiCron').textContent =
        status.cron?.enabled
          ? 'Cron ' + status.cron.schedule + (status.cron.direct ? ' (direct · $0 API)' : ' (director)')
          : 'Cron disabled';

      document.getElementById('kpiImpl').textContent = 'Impl: ' + (status.drivers?.implementer || '—');
      document.getElementById('kpiVerify').textContent = 'Verify: ' + (status.drivers?.verifier || '—');

      const skills = status.skills || [];
      const mcps = status.mcp || [];
      const connectedMcps = mcps.filter((m) => m.status === 'connected').length;
      document.getElementById('kpiCaps').innerHTML =
        '<span class="pill ok">' + skills.length + ' Skills</span>' +
        '<span class="pill standard">' + connectedMcps + '/' + mcps.length + ' MCP</span>';

      const cooldownEntries = Object.entries(status.cooldowns || {});
      document.getElementById('kpiCooldowns').textContent = cooldownEntries.length
        ? 'Cooldown: ' + cooldownEntries.map(([k, v]) => k + ' (' + (v.reason || 'limit') + ')').join(', ')
        : 'All 3 subscriptions healthy';

      // Eligible list
      const repoFull = plan.repo || ('Tanver-Hasan/' + repoEl.value);
      const eligible = plan.eligible || [];
      eligibleCountEl.textContent = eligible.length + ' ready';
      eligibleEl.innerHTML = eligible.map((item) =>
        '<div class="item">' +
          '<div class="item-head">' +
            '<a class="item-title" href="' + esc(ghIssueUrl(repoFull, item.number)) + '" target="_blank" rel="noopener">#' + item.number + ' ' + esc(item.title) + '</a>' +
            '<span class="pill ' + esc(item.tier) + '">' + esc(item.tier) + '</span>' +
          '</div>' +
          '<div class="item-meta">' + (item.labels || []).map((l) => '<span class="tag">' + esc(l) + '</span>').join('') + '</div>' +
        '</div>'
      ).join('') || '<div class="empty">No eligible subtasks right now.</div>';

      // Tracked Runs (state.json)
      const items = (status.items || []).slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
      trackedCountEl.textContent = items.length + ' tracked';
      trackedEl.innerHTML = items.map((it) => {
        const needsAction = it.stage === 'needs_owner_approval' || it.stage === 'blocked';
        return '<div class="item">' +
          '<div class="item-head">' +
            '<a class="item-title" href="' + esc(ghIssueUrl(it.repo, it.issueNumber)) + '" target="_blank" rel="noopener">#' + it.issueNumber + ' ' + esc(it.title || 'Issue') + '</a>' +
            '<span class="pill ' + esc(it.stage) + '">' + esc(it.stage) + '</span>' +
          '</div>' +
          '<div class="item-meta">' +
            (it.lastDriver ? '<span class="pill purple">' + esc(it.lastDriver + (it.lastModel ? '/' + it.lastModel : '')) + '</span>' : '') +
            (it.branch ? '<span class="code-inline">' + esc(it.branch) + '</span>' : '') +
            (it.prUrl ? '<a href="' + esc(it.prUrl) + '" target="_blank" rel="noopener">PR #' + esc(it.prNumber) + '</a>' : '') +
            '<span>updated ' + esc((it.updatedAt || '').replace('T', ' ').slice(0, 19)) + '</span>' +
          '</div>' +
          (it.reason ? '<div class="item-meta" style="color:#fecaca; white-space:pre-wrap; margin-top:4px; padding:7px 9px; border-radius:7px; background:rgba(248,113,113,0.08); border:1px solid rgba(248,113,113,0.28);">' + esc(it.reason) + '</div>' : '') +
          (needsAction ? renderApprovalBox(it.issueNumber) : '') +
        '</div>';
      }).join('') || '<div class="empty">No runs tracked yet.</div>';

      // Skipped list
      const skipped = plan.skipped || [];
      skippedCountEl.textContent = String(skipped.length);
      skippedEl.innerHTML = skipped.map((s) => {
        const needsAction = s.reason === 'needs_owner_approval' || s.reason === 'factory_blocked';
        return '<div class="item">' +
          '<div class="item-head">' +
            '<a class="item-title" href="' + esc(ghIssueUrl(repoFull, s.number)) + '" target="_blank" rel="noopener">#' + s.number + ' ' + esc(s.title) + '</a>' +
            '<span class="pill warn">' + esc(s.reason) + '</span>' +
          '</div>' +
          (s.openDeps?.length ? '<div class="item-meta">Waiting on: #' + s.openDeps.join(', #') + '</div>' : '') +
          (needsAction ? renderApprovalBox(s.number) : '') +
        '</div>';
      }).join('') || '<div class="empty">None skipped.</div>';

      // Capabilities tab: Skills, MCP, Drivers
      document.getElementById('skillsGrid').innerHTML = skills.map((s) =>
        '<div class="cap-card">' +
          '<div class="cap-top"><span class="cap-name">' + esc(s.name) + '</span><span class="pill ok">' + esc(s.source) + '</span></div>' +
          '<div class="cap-desc">' + esc(s.description) + '</div>' +
        '</div>'
      ).join('');

      document.getElementById('mcpGrid').innerHTML = mcps.map((m) =>
        '<div class="cap-card">' +
          '<div class="cap-top"><span class="cap-name">' + esc(m.name) + '</span><span class="pill ' + (m.status === 'connected' ? 'connected' : 'warn') + '">' + esc(m.status) + '</span></div>' +
          '<div class="cap-desc"><span class="code-inline">' + esc(m.url) + '</span> · ' + esc(m.auth) + '</div>' +
        '</div>'
      ).join('');

      const models = status.models || {};
      document.getElementById('driversGrid').innerHTML = Object.entries(models).map(([name, tiers]) => {
        const cd = status.cooldowns?.[name];
        return '<div class="cap-card">' +
          '<div class="cap-top">' +
            '<span class="cap-name">' + esc(name) + '</span>' +
            '<span class="pill ' + (cd ? 'warn' : 'ok') + '">' + (cd ? 'cooldown' : 'ready') + '</span>' +
          '</div>' +
          '<div class="cap-desc">high: <span class="code-inline">' + esc(tiers.high) + '</span> · std: <span class="code-inline">' + esc(tiers.standard) + '</span> · fast: <span class="code-inline">' + esc(tiers.fast) + '</span></div>' +
        '</div>';
      }).join('');
    }

    async function loadLogs() {
      try {
        const res = await fetch('/api/logs?limit=150');
        if (!res.ok) return;
        const data = await res.json();
        setActiveRunUi(data.activeRun);
        const logs = data.logs || [];
        logSummaryEl.textContent = logs.length + ' log events captured (live · 2.5s poll)';
        if (logs.length === 0) {
          logStreamEl.innerHTML = '<div class="empty">No log events yet. Click "Run Next Subtask" or wait for the next cron tick.</div>';
          return;
        }
        logStreamEl.innerHTML = logs.map((entry) => {
          const time = String(entry.ts || '').slice(11, 19);
          const lvl = entry.level || 'info';
          const rest = Object.fromEntries(Object.entries(entry).filter(([k]) => !['ts', 'level', 'event', 'service'].includes(k)));
          const detail = Object.keys(rest).length ? JSON.stringify(rest) : '';
          return '<div class="log-row">' +
            '<span class="log-ts">' + esc(time) + '</span>' +
            '<span class="log-lvl ' + esc(lvl) + '">' + esc(lvl) + '</span>' +
            '<span><span class="log-event">' + esc(entry.event) + '</span><span class="log-detail">' + esc(detail) + '</span></span>' +
          '</div>';
        }).join('');
        if (autoScrollEl.checked) {
          logStreamEl.scrollTop = logStreamEl.scrollHeight;
        }
      } catch {}
    }

    function renderApprovalBox(issueNum) {
      return '<div class="approval-box" data-issue="' + issueNum + '">' +
        '<textarea placeholder="Enter approval decisions / instructions for #' + issueNum + ' (posted to GitHub and passed to the agent)..."></textarea>' +
        '<div class="approval-actions">' +
          '<button type="button" class="secondary" onclick="approveIssue(' + issueNum + ', false, this)">Approve &amp; Queue</button>' +
          '<button type="button" class="primary" onclick="approveIssue(' + issueNum + ', true, this)">Approve &amp; Run Now</button>' +
        '</div>' +
      '</div>';
    }

    window.approveIssue = async function(issueNum, triggerRun, btn) {
      const box = btn.closest('.approval-box');
      const comment = box ? box.querySelector('textarea').value.trim() : '';
      btn.disabled = true;
      try {
        const res = await fetch('/api/issues/' + issueNum + '/approve', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ repo: repoEl.value, comment, triggerRun })
        });
        const data = await res.json();
        flash(res.ok ? 'Approved #' + issueNum + (data.runStarted ? ' and started pass' : ' and queued') : (data.error || 'Approval failed'));
        await Promise.all([loadPlanAndStatus(), loadLogs(), loadHistory()]);
      } finally {
        btn.disabled = false;
      }
    };

    async function loadHistory() {
      try {
        const res = await fetch('/api/agent/chat');
        if (!res.ok) return;
        const data = await res.json();
        const messages = data.messages || [];
        const transcriptEl = document.getElementById('transcript');
        transcriptEl.innerHTML = messages.map((m) =>
          '<div class="msg ' + esc(m.role) + '">' +
            '<span class="role">' + esc(m.role) + (m.driver ? ' · ' + esc(m.driver) : '') + '</span>' +
            esc(m.text) +
          '</div>'
        ).join('') || '<div class="empty">Ask your subscription agent anything about the repo, or type /approve 538 &lt;decision&gt; to approve an issue right here.</div>';
        transcriptEl.scrollTop = transcriptEl.scrollHeight;
      } catch {}
    }

    function flash(msg) {
      toastEl.textContent = msg;
      setTimeout(() => { if (toastEl.textContent === msg) toastEl.textContent = ''; }, 5000);
    }

    document.getElementById('refreshBtn').onclick = () => { loadPlanAndStatus(); loadLogs(); loadHistory(); };
    document.getElementById('clearLogsBtn').onclick = async () => {
      await fetch('/api/logs/clear', { method: 'POST' });
      await loadLogs();
    };

    runBtn.onclick = async () => {
      const res = await fetch('/api/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: repoEl.value, epic: epicEl.value || null, maxSubtasks: 1 })
      });
      const data = await res.json();
      flash(res.ok ? 'Started direct factory pass on ' + repoEl.value + (epicEl.value ? ' #' + epicEl.value : '') : (data.error || 'Could not start run'));
      loadLogs();
      loadPlanAndStatus();
    };

    shepherdBtn.onclick = async () => {
      const res = await fetch('/api/shepherd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: repoEl.value })
      });
      const data = await res.json();
      flash(res.ok ? 'Started PR shepherd on ' + repoEl.value : (data.error || 'Could not start shepherd'));
      loadLogs();
    };

    document.getElementById('chatForm').onsubmit = async (e) => {
      e.preventDefault();
      const input = document.getElementById('chatInput');
      const sendBtn = document.getElementById('sendBtn');
      const driver = document.getElementById('shellDriver').value;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      sendBtn.disabled = true;
      sendBtn.textContent = 'Thinking...';
      try {
        await fetch('/api/agent/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: text, repo: repoEl.value, driver })
        });
        await Promise.all([loadHistory(), loadPlanAndStatus(), loadLogs()]);
      } finally {
        sendBtn.disabled = false;
        sendBtn.textContent = 'Send';
      }
    };

    async function loadEpics(preferredEpic) {
      try {
        const res = await fetch('/api/epics?repo=' + encodeURIComponent(repoEl.value));
        if (!res.ok) return;
        const data = await res.json();
        const epics = data.epics || [];
        const activeEpic = preferredEpic ?? (data.focus?.repo === repoEl.value && data.focus?.epic ? String(data.focus.epic) : epicEl.value);
        const opts = ['<option value="">All queued issues (no epic)</option>'];
        for (const ep of epics) {
          const pct = ep.progress?.total ? ' (' + ep.progress.completed + '/' + ep.progress.total + ' · ' + ep.progress.percentCompleted + '%)' : '';
          const label = '#' + ep.number + ' ' + ep.title.slice(0, 48) + pct;
          opts.push('<option value="' + ep.number + '"' + (String(ep.number) === String(activeEpic) ? ' selected' : '') + '>' + esc(label) + '</option>');
        }
        epicEl.innerHTML = opts.join('');
      } catch {}
    }

    focusBtn.onclick = async () => {
      const res = await fetch('/api/focus', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: repoEl.value, epic: epicEl.value || null })
      });
      if (res.ok) {
        flash('Active focus saved: ' + repoEl.value + (epicEl.value ? ' Epic #' + epicEl.value : ' (all queued)'));
        await Promise.all([loadPlanAndStatus(), loadHistory()]);
      }
    };

    epicEl.onchange = () => { loadPlanAndStatus(); };
    repoEl.onchange = async () => { await loadEpics(''); await loadPlanAndStatus(); loadHistory(); };
    loadEpics().then(() => loadPlanAndStatus());
    loadLogs();
    loadHistory();
    setInterval(loadLogs, 2500);
    setInterval(loadPlanAndStatus, 10000);
  </script>
</body>
</html>`;
}
