import { createCollabController } from './collab.js';
import { createBrainGraph } from './brain_graph.js';

const state = {
  view: 'dashboard',
  brainMode: 'graph',
  agents: [],
  skills: [],
  clones: [],
  tasks: [],
  messages: [],
  memories: [],
  audits: [],
  logs: [],
  logFilter: 'debug',
  settings: {},
  stats: {},
  latestTaskId: null,
  wsConnected: false,
  sseConnected: false,
};

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function parseIsoDate(iso) {
  if (!iso) return null;
  const s = String(iso).trim();
  // SQLite CURRENT_TIMESTAMP lacks a trailing Z; treat bare ISO strings as UTC so local conversion is always exact
  const normalized = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
    ? s.replace(' ', 'T') + 'Z'
    : s;
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

function getTimeZoneOpt() {
  const tz = localStorage.getItem('t3_timezone') || 'auto';
  return tz && tz !== 'auto' ? tz : undefined;
}

const fmtTime = (iso) => {
  const d = parseIsoDate(iso);
  if (!d) return '-';
  const tz = getTimeZoneOpt();
  try {
    return d.toLocaleString(undefined, {
      ...(tz ? { timeZone: tz } : {}),
      year: 'numeric', month: 'short', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
  } catch {
    return d.toLocaleString();
  }
};

function fmtLocalDateStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const short = (s, n=160) => { const t = String(s||''); return t.length > n ? t.slice(0,n)+'...' : t; };

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { 'Content-Type': 'application/json', ...(opts.headers||{}) }, ...opts });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.body = data; // e.g. a failed slash command's own explanation
    throw err;
  }
  return data;
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.nav-item').forEach(btn => btn.classList.toggle('active', btn.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === `view-${view}`));
  const titles = {
    dashboard: ['OVERVIEW', 'Dashboard'],
    collab: ['LIVE TEAM', 'Live Workspace'],
    agents: ['FLEET', 'Agent Fleet'],
    clones: ['PARALLELISM', 'Shadow Clones'],
    ceo: ['COMPOSER', 'Mission Composer'],
    brain: ['KNOWLEDGE', 'Shared Brain'],
    comms: ['BUS', 'Message Bus'],
    tasks: ['EXECUTION', 'Tasks'],
    settings: ['SYSTEM', 'Settings'],
  };
  const [kicker, title] = titles[view] || ['', 'T3'];
  $('pageKicker').textContent = kicker;
  $('pageTitle').textContent = title;
  const fab = $('chatFab');
  if (fab) fab.hidden = (view === 'collab');
  collabCtrl.setOpen(view === 'collab');
  brainGraph?.setActive(view === 'brain' && state.brainMode === 'graph');
  if (view === 'ceo') renderLatestTask();
  if (view === 'agents') loadSkills();
  if (view === 'brain') loadMemories();
  if (view === 'comms') loadMessages();
  if (view === 'tasks') loadTasks();
  if (view === 'settings') { loadSettingsAndAudit(); loadMcpServers(); }
}

function badgeForStatus(status) {
  const s = String(status||'').toLowerCase();
  if (s === 'skipped') return `<span class="badge badge-muted">${esc(s)}</span>`;
  if (['idle','completed','online','delivered','ok'].includes(s)) return `<span class="badge badge-ok">${esc(s)}</span>`;
  if (['busy','running','planning','pending','queued','awaiting_approval'].includes(s)) return `<span class="badge badge-warn">${esc(s)}</span>`;
  if (['error','failed','missing','offline','cancelled','stopped'].includes(s)) return `<span class="badge badge-bad">${esc(s)}</span>`;
  return `<span class="badge badge-muted">${esc(s || 'unknown')}</span>`;
}

function agentColor(agentOrId) {
  const base = typeof agentOrId === 'string'
    ? agentOrId.split('-')[0]
    : (agentOrId?.parent_id || agentOrId?.id || '').split('-')[0];
  return { claude: '#d97757', agy: '#4285f4', gemini: '#4285f4', opencode: '#16a34a' }[base] || '#71717a';
}

function agentIcon(agent) {
  const map = { claude: ['Cl', '#d97757'], agy: ['Ag', '#4285f4'], gemini: ['Ag', '#4285f4'], opencode: ['Oc', '#16a34a'] };
  const base = agent.parent_id || agent.id;
  const [label, color] = map[base] || [agent.name.slice(0,2), '#71717a'];
  return `<div class="agent-icon" style="background:${color};color:#fff">${esc(label)}</div>`;
}

function applyTheme({ ui, diff } = {}) {
  const root = document.documentElement;
  if (ui) {
    if (ui === 'obsidian') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', ui);
    localStorage.setItem('t3_theme_ui', ui);
  }
  if (diff) {
    if (diff === 'github') root.removeAttribute('data-diff-theme');
    else root.setAttribute('data-diff-theme', diff);
    localStorage.setItem('t3_theme_diff', diff);
  }
  setTimeout(() => brainGraph?.redraw?.(), 0);
}

// Restore saved UI & diff themes immediately on load
applyTheme({
  ui: localStorage.getItem('t3_theme_ui') || 'obsidian',
  diff: localStorage.getItem('t3_theme_diff') || 'github',
});

function toast(message, kind = 'info', ttlMs = 4200) {
  const stack = $('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.innerHTML = `<span class="toast-dot"></span><div class="toast-body">${esc(message)}</div><button type="button" class="toast-close" aria-label="Dismiss">&#x2715;</button>`;
  const close = () => { if (el.parentNode) el.remove(); };
  el.querySelector('.toast-close').addEventListener('click', close);
  stack.appendChild(el);
  if (ttlMs > 0) setTimeout(close, ttlMs);
}

/** Clean, accessible confirmation / approval pop-up (replaces native browser confirm()). */
function confirmDialog({
  title = 'Confirm Action',
  message = 'Are you sure you want to continue?',
  detail = '',
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'approve', // 'approve' | 'danger' | 'warn'
} = {}) {
  const overlay = $('confirmDialog');
  const card = $('confirmCard');
  const iconEl = $('confirmIcon');
  const titleEl = $('confirmTitle');
  const msgEl = $('confirmMsg');
  const detailEl = $('confirmDetail');
  const okBtn = $('confirmOkBtn');
  const cancelBtn = $('confirmCancelBtn');
  if (!overlay || !card || !okBtn || !cancelBtn) return Promise.resolve(true);

  card.className = `confirm-card tone-${tone}`;
  iconEl.innerHTML = tone === 'danger' ? '&#x2715;' : (tone === 'approve' ? '&#x2713;' : '!');
  titleEl.textContent = title;
  msgEl.textContent = message;
  if (detail) {
    detailEl.textContent = detail;
    detailEl.hidden = false;
  } else {
    detailEl.textContent = '';
    detailEl.hidden = true;
  }
  okBtn.textContent = confirmLabel;
  cancelBtn.textContent = cancelLabel;
  okBtn.className = `btn btn-sm ${tone === 'danger' ? 'btn-danger-solid' : (tone === 'approve' ? 'btn-ok-solid' : 'btn-primary')}`;

  overlay.hidden = false;
  setTimeout(() => (tone === 'danger' ? cancelBtn : okBtn).focus(), 0);

  return new Promise((resolve) => {
    const finish = (val) => {
      overlay.hidden = true;
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('click', onBackdrop);
      document.removeEventListener('keydown', onKey);
      resolve(val);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => { if (e.target === overlay) finish(false); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('click', onBackdrop);
    document.addEventListener('keydown', onKey);
  });
}

function setBtnLoading(btn, loading, label) {
  if (!btn) return;
  if (loading) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.classList.add('btn-loading');
    btn.innerHTML = `<span class="spin"></span>${esc(label || 'Working...')}`;
  } else {
    btn.disabled = false;
    btn.classList.remove('btn-loading');
    if (btn.dataset.origHtml) btn.innerHTML = btn.dataset.origHtml;
  }
}

function authBadge(authStatus) {
  const s = String(authStatus || 'unauthorized').toLowerCase();
  if (s === 'authenticated') return `<span class="auth-pill ok">&#9679; authenticated</span>`;
  if (['unauthorized', 'unauthenticated', 'missing', 'error'].includes(s)) return `<span class="auth-pill bad">&#9679; ${esc(s)}</span>`;
  return `<span class="auth-pill muted">&#9675; ${esc(s)}</span>`;
}

function agentCard(agent, { showControls = false } = {}) {
  const isClone = agent.type === 'clone';
  const version = agent.config?.version || '-';
  const detectedPath = agent.config?.detectedPath || 'not found';
  const lastTest = agent.config?.lastTest || null;
  const pingRow = lastTest
    ? `<div class="agent-ping-row ${lastTest.ok ? 'agent-ping-ok' : 'agent-ping-err'}">
         <span>${lastTest.ok ? '&#10003; Live ping OK' : '&#10007; Ping failed'}</span>
         <span>${(lastTest.latencyMs / 1000).toFixed(1)}s</span>
       </div>`
    : '';
  const actions = `
    <div class="agent-actions">
      <button class="btn btn-ghost btn-sm" data-action="test-agent" data-id="${esc(agent.id)}" ${agent.status === 'offline' ? 'disabled' : ''}>Test CLI</button>
      ${!isClone && agent.status !== 'offline' ? `<button class="btn btn-ghost btn-sm" data-action="oauth-login" data-id="${esc(agent.id)}" data-reauth="${agent.auth_status === 'authenticated' ? '1' : '0'}" title="Sign in or re-authenticate via official OAuth">${agent.auth_status === 'authenticated' ? 'Re-OAuth' : 'Connect OAuth'}</button>` : ''}
      ${showControls ? (!isClone
        ? `<button class="btn btn-ghost btn-sm" data-action="clone" data-id="${esc(agent.id)}">Spawn Clone</button>`
        : `<button class="btn btn-ghost btn-sm btn-danger" data-action="remove-clone" data-id="${esc(agent.id)}">Remove Clone</button>`) : ''}
      <button class="btn btn-ghost btn-sm" data-action="details" data-id="${esc(agent.id)}">Configure</button>
    </div>`;
  const stateCls = agent.status === 'busy' ? ' is-busy' : (agent.status === 'offline' ? ' is-offline' : '');
  return `
  <div class="agent-card${stateCls}" style="border-top:2px solid ${agentColor(agent)}">
    <div class="agent-card-head">
      <div class="agent-id">
        ${agentIcon(agent)}
        <div style="min-width:0">
          <div class="agent-name">${esc(agent.name)}</div>
          <div class="agent-provider">${esc(agent.provider)}</div>
        </div>
      </div>
      ${badgeForStatus(agent.status)}
    </div>
    <div class="agent-meta">
      <div class="meta-item"><div class="meta-k">CLI / Model</div><div class="meta-v">${esc(agent.cli_command)}${agent.model ? ` · ${esc(agent.model)}` : ''}</div></div>
      <div class="meta-item"><div class="meta-k">Auth</div><div class="meta-v">${authBadge(agent.auth_status)}</div></div>
      <div class="meta-item"><div class="meta-k">Version</div><div class="meta-v">${esc(version)}</div></div>
      <div class="meta-item"><div class="meta-k">Type</div><div class="meta-v">${esc(agent.type)}${isClone ? ` (${esc(agent.parent_id)})` : ''}</div></div>
    </div>
    <div class="agent-caps">${(agent.capabilities||[]).map(c => `<span class="cap">${esc(c)}</span>`).join('')}</div>
    ${(agent.skills||[]).length ? `<div class="agent-skills" title="${esc(agent.skills.map(s => s.name).join(', '))}">${agent.skills.slice(0, 4).map(s => `<span class="skill-pill">&#9889; ${esc(s.name)}</span>`).join('')}${agent.skills.length > 4 ? `<span class="cap">+${agent.skills.length - 4} skills</span>` : ''}</div>` : ''}
    ${pingRow}
    <div class="agent-path" title="${esc(detectedPath)}">${esc(detectedPath)}</div>
    ${actions}
  </div>`;
}

async function loadStats() {
  const stats = await api('/api/stats');
  state.stats = stats;
  $('statAgents').textContent = String(stats.agents - (stats.clones || 0));
  $('statClones').textContent = String(stats.clones || 0);
  $('statTasks').textContent = String(stats.tasks || 0);
  $('statTasksSub').textContent = `Running: ${stats.runningTasks || 0}`;
  $('statMemories').textContent = String(stats.memories || 0);
  $('ceoMeta').innerHTML = `
    <span class="meta-chip">workspace: ${esc(short(stats.settings?.workspaceRoot || '-', 42))}</span>
    <span class="meta-chip">max clones/agent: ${esc(stats.settings?.maxClonesPerAgent)}</span>
    <span class="meta-chip">parallel tasks: ${esc(stats.settings?.maxParallelTasks)}</span>
    <span class="meta-chip">approval: ${stats.settings?.requireCommandApproval ? 'on' : 'off'}</span>
  `;
}

function renderWorkspaceAgents() {
  const originals = state.agents.filter(a => a.type === 'original');
  const available = originals.filter(a => ['idle','busy'].includes(a.status));
  const summary = $('workspaceAgentSummary');
  if (summary) {
    summary.innerHTML = originals.map(a => {
      const dot = a.status === 'offline' ? 'dot-bad' : (a.status === 'busy' ? 'dot-muted' : 'dot-ok');
      return `<span class="agent-pill"><span class="dot ${dot}"></span>${esc(a.name)}</span>`;
    }).join('') || '<span class="form-note">No agents detected.</span>';
  }
  const mini = $('workspaceAgentList');
  if (mini) {
    mini.innerHTML = originals.map(a => `
      <div class="agent-mini">
        <div class="agent-mini-left">${agentIcon(a)}<div><div class="agent-mini-name">${esc(a.name)}</div><div class="agent-mini-sub">${esc(a.status)}${a.config?.version ? ` · ${esc(short(a.config.version, 28))}` : ''}</div></div></div>
        ${badgeForStatus(a.status)}
      </div>`).join('') || '<div class="empty">No agents.</div>';
  }
  // target agent selector cards (preserve user's checked selections across refreshes!)
  const grid = $('objectiveAgents');
  if (grid) {
    const prevChecked = new Set([...grid.querySelectorAll('input[name="objectiveAgent"]:checked')].map(i => i.value));
    grid.innerHTML = originals.map(a => `
      <label class="agent-select ${a.status === 'offline' ? 'is-offline' : ''}">
        <input type="checkbox" name="objectiveAgent" value="${esc(a.id)}" ${prevChecked.has(a.id) ? 'checked' : ''}>
        <span class="agent-select-body">
          <span class="agent-select-top">${agentIcon(a)}<span class="agent-select-name">${esc(a.name)}</span></span>
          <span class="agent-select-meta">${esc(a.status)} · ${esc((a.capabilities||[]).slice(0,3).join(', ') || 'agent')}</span>
        </span>
      </label>`).join('');
  }
  const status = $('objectiveStatus');
  if (status && !status.textContent) status.textContent = available.length ? `${available.length} agent(s) available. Leave selection empty for auto-pick.` : 'No agents detected as available. Install/login a CLI and re-detect.';
}

async function loadAgents() {
  const agents = await api('/api/agents');
  state.agents = agents;
  collabCtrl.emitIndicators();
  state.clones = agents.filter(a => a.type === 'clone');
  const originals = agents.filter(a => a.type === 'original');
  $('dashboardAgents').innerHTML = originals.map(a => agentCard(a)).join('') || '<div class="empty">No agents.</div>';
  $('agentFleet').innerHTML = agents.map(a => agentCard(a, { showControls: true })).join('') || '<div class="empty">No agents.</div>';
  // clone form parent select
  $('cloneParent').innerHTML = originals.map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.status)})</option>`).join('');
  renderWorkspaceAgents();
  renderClones();
  collabCtrl.renderComposerAgentChips();
  collabCtrl.renderAll();
}

function renderClones() {
  $('clonePolicy').innerHTML = `
    <div class="kv"><div class="k">Max clones per agent</div><div class="v">${esc(state.settings.maxClonesPerAgent ?? state.stats.settings?.maxClonesPerAgent ?? '-')}</div></div>
    <div class="kv"><div class="k">Max parallel tasks</div><div class="v">${esc(state.settings.maxParallelTasks ?? state.stats.settings?.maxParallelTasks ?? '-')}</div></div>
    <div class="kv"><div class="k">Task timeout</div><div class="v">${esc(state.settings.taskTimeoutMs ?? state.stats.settings?.taskTimeoutMs ?? '-')} ms</div></div>
    <div class="kv"><div class="k">Isolation</div><div class="v">separate session/state per clone</div></div>
  `;
  const tbody = $('cloneTableBody');
  if (!state.clones.length) { tbody.innerHTML = `<tr><td colspan="6" class="empty-row">No shadow clones yet.</td></tr>`; return; }
  tbody.innerHTML = state.clones.map(c => `
    <tr>
      <td><strong>${esc(c.name)}</strong><div style="color:var(--muted);font-size:11px;font-family:var(--mono)">${esc(c.id)}</div></td>
      <td>${esc(c.parent_id)}</td>
      <td>${badgeForStatus(c.status)}</td>
      <td>${esc((c.capabilities||[]).join(', '))}</td>
      <td>${esc(fmtTime(c.created_at))}</td>
      <td><button class="btn btn-ghost btn-sm btn-danger" data-action="remove-clone" data-id="${esc(c.id)}">Remove</button></td>
    </tr>`).join('');
}
async function loadTasks() {
  const tasks = await api('/api/tasks');
  state.tasks = tasks;
  renderTasks();
  if (tasks.length && !state.latestTaskId) state.latestTaskId = tasks[0].id;
  if (state.view === 'ceo') renderLatestTask();
  const sel = $('commsTaskFilter');
  const current = sel.value;
  sel.innerHTML = `<option value="">All tasks</option>` + tasks.map(t => `<option value="${esc(t.id)}">${esc(short(t.objective, 60))} (${esc(t.status)})</option>`).join('');
  sel.value = current;
}

// Tasks in these states may still be executing: they must be cancelled before they can be deleted.
const ACTIVE_TASK_STATUSES = ['pending', 'planning', 'running'];

function renderTasks() {
  const el = $('tasksList');
  const finished = state.tasks.filter(t => !ACTIVE_TASK_STATUSES.includes(t.status)).length;
  const bulk = $('deleteFinishedTasksBtn');
  if (bulk) {
    bulk.disabled = finished === 0;
    bulk.textContent = finished ? `Delete finished (${finished})` : 'Delete finished';
  }
  if (!state.tasks.length) { el.innerHTML = '<div class="empty">No tasks yet.</div>'; return; }
  el.innerHTML = state.tasks.map(t => taskCard(t)).join('');
}

function taskCard(t) {
  const plan = t.plan || {};
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  const stepLine = steps.map(s => `${s.kind}:${s.agentId}:${s.status||'pending'}`).join(' · ');
  const out = t.result_text || t.error_text || '';
  const canApprove = t.status === 'awaiting_approval';
  const canCancel = ['pending','planning','running','awaiting_approval'].includes(t.status);
  const canRetry = ['completed','failed','cancelled'].includes(t.status);
  const canDelete = !ACTIVE_TASK_STATUSES.includes(t.status);
  return `
    <div class="task-card">
      <div class="task-top">
        <div style="min-width:0">
          <div class="task-title">${esc(t.objective)}</div>
          <div class="task-meta">
            <span>ID: ${esc(t.id)}</span>
            <span>mode: ${esc(plan.mode || '-')}</span>
            <span>workspace: ${esc(short(t.workspace || '-', 36))}</span>
            <span>created: ${esc(fmtTime(t.created_at))}</span>
            <span>by: ${esc(t.created_by || '-')}</span>
          </div>
        </div>
        ${badgeForStatus(t.status)}
      </div>
      <div class="task-meta" style="margin-bottom:8px"><span>steps: ${steps.length}</span>${stepLine ? `<span>${esc(short(stepLine, 140))}</span>` : ''}</div>
      ${out ? `<div class="task-out">${esc(short(out, 3000))}</div>` : `<div class="form-note">No output yet.</div>`}
      <div class="task-actions">
        <button class="btn btn-ghost btn-sm" data-action="task-details" data-id="${esc(t.id)}">Details</button>
        ${canApprove ? `<button class="btn btn-primary btn-sm" data-action="task-approve" data-id="${esc(t.id)}">Approve & Run</button>` : ''}
        ${canCancel ? `<button class="btn btn-ghost btn-sm btn-danger" data-action="task-cancel" data-id="${esc(t.id)}">Cancel</button>` : ''}
        ${canRetry ? `<button class="btn btn-ghost btn-sm" data-action="task-retry" data-id="${esc(t.id)}">Retry</button>` : ''}
        ${canDelete ? `<button class="btn btn-ghost btn-sm btn-danger task-delete" data-action="task-delete" data-id="${esc(t.id)}" title="Delete this task and its run history">Delete</button>` : ''}
      </div>
    </div>`;
}

async function renderLatestTask() {
  const el = $('latestTask');
  const id = state.latestTaskId || state.tasks[0]?.id;
  if (!id) { el.innerHTML = '<div class="empty">No tasks yet. Submit an objective above.</div>'; return; }
  try {
    const t = await api(`/api/tasks/${encodeURIComponent(id)}`);
    const plan = t.plan || {};
    const steps = Array.isArray(plan.steps) ? plan.steps : [];
    el.innerHTML = `
      <div class="task-top">
        <div>
          <div class="task-title">${esc(t.objective)}</div>
          <div class="task-meta"><span>${esc(t.id)}</span><span>mode: ${esc(plan.mode || '-')}</span><span>${esc(fmtTime(t.created_at))}</span></div>
        </div>
        ${badgeForStatus(t.status)}
      </div>
      <div style="margin:10px 0; display:flex; gap:8px; flex-wrap:wrap;">
        ${steps.map(s => `<span class="meta-chip">${esc(s.kind)} → ${esc(s.agentId)} [${esc(s.status||'pending')}]</span>`).join('') || '<span class="form-note">No plan steps.</span>'}
      </div>
      ${t.error_text ? `<div class="task-out" style="border-color:rgba(224,122,106,.35)">ERROR: ${esc(t.error_text)}</div>` : ''}
      <div class="task-out">${esc(t.result_text || 'No consolidated output yet.')}</div>
      <div class="task-actions">
        <button class="btn btn-ghost btn-sm" data-action="task-details" data-id="${esc(t.id)}">Open full details</button>
        ${t.status === 'awaiting_approval' ? `<button class="btn btn-primary btn-sm" data-action="task-approve" data-id="${esc(t.id)}">Approve & Run</button>` : ''}
      </div>`;
  } catch (e) {
    el.innerHTML = `<div class="empty">Failed to load task: ${esc(e.message)}</div>`;
  }
}

async function loadMessages() {
  const taskId = $('commsTaskFilter').value || '';
  const q = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
  const msgs = await api('/api/messages' + q);
  state.messages = msgs;
  renderMessages();
  renderRecentActivity();
}

function renderMessages() {
  const el = $('commsList');
  if (!state.messages.length) { el.innerHTML = '<div class="empty">No messages yet.</div>'; return; }
  const agentName = (id) => {
    if (!id) return 'all';
    if (id === 't3') return 'T3 (CEO)';
    if (id === 'user') return 'User';
    const a = state.agents.find(x => x.id === id);
    return a ? a.name : id;
  };
  el.innerHTML = [...state.messages].reverse().map(m => `
    <div class="msg">
      <div class="msg-route">
        <div><span class="from">${esc(agentName(m.from_agent_id))}</span> -> <span class="to">${esc(agentName(m.to_agent_id))}</span></div>
        <div class="msg-kind">${esc(m.kind)} ${m.task_id ? `· task ${esc(m.task_id.slice(0,12))}` : ''}</div>
      </div>
      <div class="msg-content">${esc(m.content)}</div>
      <div class="msg-time-col">
        <div class="msg-time">${esc(fmtTime(m.created_at))}</div>
        <button type="button" class="msg-copy-btn" data-action="copy-msg" data-id="${esc(m.id)}" title="Copy message">Copy</button>
      </div>
    </div>`).join('');
}

function renderRecentActivity() {
  const items = [...state.messages].slice(-8).reverse();
  const agentName = (id) => { if (!id) return 'all'; if (id === 't3') return 'T3'; if (id === 'user') return 'User'; return state.agents.find(a=>a.id===id)?.name || id; };
  const html = !items.length ? '<div class="empty">No activity yet.</div>' : items.map(m => {
    const dot = m.kind === 'report' && /fail/i.test(m.content) ? 'err' : (m.kind === 'handoff' ? 'msg' : '');
    return `<div class="activity-item">
      <div class="activity-dot ${dot}"></div>
      <div class="activity-content">
        <div class="activity-title">${esc(short(m.content, 140))}</div>
        <div class="activity-meta">${esc(agentName(m.from_agent_id))} -> ${esc(agentName(m.to_agent_id))} · ${esc(fmtTime(m.created_at))}</div>
      </div>
    </div>`;
  }).join('');
  const recent = $('recentActivity'); if (recent) recent.innerHTML = html;
  const feed = $('workspaceFeed'); if (feed) feed.innerHTML = html;
}
async function loadMemories() {
  const q = $('memorySearch').value.trim();
  const category = $('memoryCategoryFilter').value;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (category) params.set('category', category);
  const list = await api('/api/memories' + (params.toString() ? `?${params}` : ''));
  state.memories = list;
  renderMemories();
}

function renderMemories() {
  brainGraph?.setData(state.memories);
  const el = $('memoryList');
  if (!state.memories.length) { el.innerHTML = '<div class="empty">No memories found.</div>'; return; }
  el.innerHTML = state.memories.map(m => `
    <div class="memory-item">
      <div class="memory-top">
        <div class="memory-title">${esc(m.title)}</div>
        <span class="memory-cat">${esc(m.category)}</span>
      </div>
      <div class="memory-content">${esc(short(m.content, 500))}</div>
      <div class="memory-meta">
        <span class="memory-tag">source: ${esc(m.source_type)}${m.source_id ? ':'+esc(short(m.source_id,18)) : ''}</span>
        <span class="memory-tag">v${esc(m.version || 1)}</span>
        <span class="memory-tag">conf: ${esc(m.confidence)}</span>
        ${m.project ? `<span class="memory-tag">project: ${esc(m.project)}</span>` : ''}
        ${(m.tags||[]).slice(0,6).map(t => `<span class="memory-tag">#${esc(t)}</span>`).join('')}
      </div>
      <div class="memory-actions">
        <button class="btn btn-ghost btn-sm" data-action="mem-edit" data-id="${esc(m.id)}">Edit</button>
        <button class="btn btn-ghost btn-sm btn-danger" data-action="mem-delete" data-id="${esc(m.id)}">Delete</button>
      </div>
    </div>`).join('');
}

function fillMemoryForm(mem) {
  $('memoryId').value = mem?.id || '';
  $('memoryTitle').value = mem?.title || '';
  $('memoryCategory').value = mem?.category || 'global';
  $('memoryContent').value = mem?.content || '';
  $('memoryTags').value = (mem?.tags || []).join(', ');
  $('memoryProject').value = mem?.project || '';
}

function getWorkspacePath() {
  const v = $('objectiveWorkspace')?.value?.trim();
  return v || state.settings.workspaceRoot || '';
}

function renderWorkspaceContext() {
  const path = getWorkspacePath() || '(not set)';
  const banner = $('activeWorkspaceBanner'); if (banner) banner.textContent = path;
  const top = $('topbarWorkspacePath'); if (top) top.textContent = short(path, 70);
  renderRecentWorkspacePaths();
}

function getRecentWorkspaces() {
  try { return JSON.parse(localStorage.getItem('t3_recent_workspaces') || '[]').filter(Boolean); } catch { return []; }
}
function saveRecentWorkspace(p) {
  const v = String(p || '').trim();
  if (!v) return;
  const list = [v, ...getRecentWorkspaces().filter(x => x !== v)].slice(0, 5);
  localStorage.setItem('t3_recent_workspaces', JSON.stringify(list));
  renderRecentWorkspacePaths();
}
function renderRecentWorkspacePaths() {
  const el = $('recentWorkspacePaths'); if (!el) return;
  const items = getRecentWorkspaces();
  if (!items.length) { el.innerHTML = ''; return; }
  el.innerHTML = `<span class="recent-label">Recent:</span>` + items.map(p => `<button type="button" class="recent-path" data-path="${esc(p)}">${esc(short(p, 56))}</button>`).join('');
}

async function loadSettingsAndAudit() {
  const [settings, audits] = await Promise.all([api('/api/settings'), api('/api/audits')]);
  state.settings = { ...state.settings, ...settings };
  state.audits = audits;
  $('settingWorkspaceRoot').value = settings.workspaceRoot || '';
  // Pre-fill the CEO objective workspace field with the default (user can override per task)
  const wsInput = $('objectiveWorkspace');
  if (wsInput && !wsInput.value) wsInput.value = settings.workspaceRoot || '';
  $('settingMaxClones').value = settings.maxClonesPerAgent ?? 5;
  $('settingMaxParallel').value = settings.maxParallelTasks ?? 3;
  $('settingTimeout').value = settings.taskTimeoutMs ?? 300000;
  if ($('settingContextLimit')) $('settingContextLimit').value = settings.contextTokenLimit ?? 400000;
  if ($('settingLogLevel')) $('settingLogLevel').value = settings.logLevel || 'info';
  if ($('debugLogLevel')) $('debugLogLevel').value = state.logFilter || settings.logLevel || 'debug';
  $('settingApproval').checked = !!settings.requireCommandApproval;
  if ($('settingWriteAccess')) $('settingWriteAccess').checked = settings.agentWriteAccess !== false;
  if ($('settingFullAccess')) $('settingFullAccess').checked = settings.agentFullAccess === true;
  collabCtrl.syncWorkspaceDefault(settings.workspaceRoot || '');
  renderWorkspaceContext();
  const tzSel = $('settingTimezone');
  if (tzSel) tzSel.value = localStorage.getItem('t3_timezone') || 'auto';
  renderEnvInfo();
  renderAudits();
  await loadDebugLogs();
}

async function loadDebugLogs() {
  const el = $('debugLogList'); if (!el) return;
  try {
    const level = $('debugLogLevel')?.value || state.logFilter || 'debug';
    state.logFilter = level;
    const data = await api(`/api/logs?level=${encodeURIComponent(level)}&limit=200`);
    state.logs = Array.isArray(data.entries) ? data.entries : [];
    if (data.level && state.settings) state.settings.logLevel = data.level;
    renderDebugLogs();
  } catch (err) {
    el.innerHTML = `<div class="empty">Could not load logs: ${esc(err.message)}</div>`;
  }
}

function renderDebugLogs() {
  const el = $('debugLogList'); if (!el) return;
  const items = state.logs.slice(-200);
  if (!items.length) { el.innerHTML = '<div class="empty">No log entries at this level.</div>'; return; }
  el.innerHTML = items.map(e => {
    const meta = e.meta === null || e.meta === undefined ? '' :
      (typeof e.meta === 'object' ? Object.entries(e.meta).map(([k, v]) => `${esc(k)}=${esc(v)}`).join(' · ') : esc(e.meta));
    return `<div class="debug-log-entry debug-log-${esc(e.level)}">
      <div class="debug-log-head"><span class="debug-log-level">${esc(String(e.level).toUpperCase())}</span><span class="debug-log-time">${esc(fmtTime(e.ts))}</span><span class="debug-log-msg">${esc(e.message)}</span></div>
      ${meta ? `<div class="debug-log-meta">${meta}</div>` : ''}
    </div>`;
  }).join('');
  el.scrollTop = el.scrollHeight;
}

function renderEnvInfo() {
  const s = state.settings || {};
  const originals = state.agents.filter(a => a.type === 'original');
  $('envInfo').innerHTML = `
    <div class="kv"><div class="k">Server</div><div class="v">http://${esc(s.host || '127.0.0.1')}:${esc(s.port || 7433)}</div></div>
    <div class="kv"><div class="k">Context Archive Port</div><div class="v">http://${esc(s.host || '127.0.0.1')}:${esc(s.archivePort || 7434)} (auto at ${esc(Number(s.contextTokenLimit || 400000).toLocaleString())} tok)</div></div>
    <div class="kv"><div class="k">Workspace root</div><div class="v">${esc(short(s.workspaceRoot || '-', 50))}</div></div>
    <div class="kv"><div class="k">DB path</div><div class="v">${esc(s.dbPath || './data/t3.db')}</div></div>
    <div class="kv"><div class="k">Debug log level</div><div class="v">${esc(s.logLevel || 'info')}</div></div>
    <div class="kv"><div class="k">Command approval</div><div class="v">${s.requireCommandApproval ? 'required for dangerous ops' : 'off'}</div></div>
    <div class="kv"><div class="k">Agent file edits</div><div class="v">${s.agentFullAccess === true ? 'full access: no prompts, no sandbox' : (s.agentWriteAccess !== false ? 'allowed for implementation steps' : 'read-only')}</div></div>
    <div class="kv"><div class="k">Access</div><div class="v">${s.authRequired ? 'token required' : 'loopback only (no token)'}</div></div>
    ${originals.map(a => `<div class="kv"><div class="k">${esc(a.name)} CLI</div><div class="v">${esc(a.config?.detectedPath || 'not found')} (${esc(a.status)})</div></div>`).join('')}
  `;
}

function renderAudits() {
  const el = $('auditList');
  const items = (state.audits || []).slice(0, 40);
  if (!items.length) { el.innerHTML = '<div class="empty">No audit entries.</div>'; return; }
  el.innerHTML = items.map(a => `<div class="audit-item">[${esc(fmtTime(a.created_at))}] ${esc(a.actor)} · ${esc(a.action)}${a.target_type ? ` · ${esc(a.target_type)}:${esc(short(a.target_id||'',20))}` : ''}</div>`).join('');
}

function showModal(title, content) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = content;
  $('modal').classList.add('show');
  $('modal').setAttribute('aria-hidden', 'false');
}
function hideModal() { $('modal').classList.remove('show'); $('modal').setAttribute('aria-hidden', 'true'); }

async function loadSkills() {
  const list = await api('/api/skills');
  state.skills = Array.isArray(list) ? list : [];
  renderSkills();
}

function renderSkills() {
  const el = $('skillsList');
  if (!el) return;
  if (!state.skills.length) { el.innerHTML = '<div class="empty">No skills found.</div>'; return; }
  el.innerHTML = state.skills.map(s => `
    <div class="memory-item">
      <div class="memory-top">
        <div class="memory-title">&#9889; ${esc(s.name)}</div>
        <span class="memory-cat">${esc((s.agents || []).join(' · '))}</span>
      </div>
      ${s.description ? `<div class="form-note" style="margin-bottom:6px">${esc(s.description)}</div>` : ''}
      <div class="memory-content">${esc(short(s.content, 360))}</div>
      <div class="memory-actions">
        <button type="button" class="btn btn-ghost btn-sm" data-action="skill-edit" data-id="${esc(s.id)}">Edit</button>
        <button type="button" class="btn btn-ghost btn-sm btn-danger" data-action="skill-delete" data-id="${esc(s.id)}">Delete</button>
      </div>
    </div>`).join('');
}

function fillSkillForm(skill) {
  if ($('skillId')) $('skillId').value = skill?.id || '';
  if ($('skillName')) $('skillName').value = skill?.name || '';
  if ($('skillDesc')) $('skillDesc').value = skill?.description || '';
  if ($('skillContent')) $('skillContent').value = skill?.content || '';
  const selected = new Set(skill?.agents || ['claude', 'agy', 'opencode']);
  document.querySelectorAll('input[name="skillAgent"]').forEach(cb => {
    cb.checked = selected.has(cb.value);
  });
}

async function loadMcpServers() {
  const list = await api('/api/mcp');
  state.mcpServers = Array.isArray(list) ? list : [];
  renderMcpServers();
}

function renderMcpServers() {
  const el = $('mcpList');
  if (!el) return;
  const list = state.mcpServers || [];
  if (!list.length) {
    el.innerHTML = '<div class="empty">No MCP servers configured yet. Add one on the right.</div>';
    return;
  }
  el.innerHTML = list.map(s => `
    <div class="memory-item">
      <div class="memory-top">
        <div class="memory-title">${esc(s.name)} <span class="memory-tag">${esc(s.transport)}</span></div>
        ${badgeForStatus(s.status === 'connected' ? 'online' : (s.status === 'error' ? 'error' : 'idle'))}
      </div>
      <div class="form-note" style="font-family:var(--mono);font-size:11px;margin-bottom:6px">${esc(s.transport === 'http' ? s.url : `${s.command} ${(s.args || []).join(' ')}`)}</div>
      ${s.lastError ? `<div class="form-note" style="color:#fda4af;margin-bottom:6px">${esc(short(s.lastError, 180))}</div>` : ''}
      ${(s.tools || []).length ? `<div class="agent-caps">${s.tools.slice(0, 8).map(t => `<span class="cap" title="${esc(t.description || '')}">${esc(t.name)}</span>`).join('')}${s.tools.length > 8 ? `<span class="cap">+${s.tools.length - 8} tools</span>` : ''}</div>` : ''}
      <div class="memory-actions">
        <button type="button" class="btn btn-primary btn-sm" data-action="mcp-connect" data-id="${esc(s.id)}">Connect &amp; List Tools</button>
        <button type="button" class="btn btn-ghost btn-sm btn-danger" data-action="mcp-delete" data-id="${esc(s.id)}">Delete</button>
      </div>
    </div>`).join('');
}

async function refreshAll() {
  await Promise.all([loadStats(), loadAgents(), loadSkills(), loadTasks(), loadMessages(), loadMemories()]);
  await collabCtrl.loadSessions(true);
  if (state.view === 'settings') await loadSettingsAndAudit();
}

function updateConnectionPill() {
  const el = $('serverStatus');
  if (!el) return;
  if (state.wsConnected) {
    el.innerHTML = '<span class="dot dot-ok"></span><span>Live (WebSocket)</span>';
  } else if (state.sseConnected) {
    el.innerHTML = '<span class="dot dot-ok"></span><span>Connected (SSE)</span>';
  } else {
    el.innerHTML = '<span class="dot dot-bad"></span><span>Reconnecting...</span>';
  }
}

function scheduleBackgroundRefresh() {
  clearTimeout(scheduleBackgroundRefresh._t);
  scheduleBackgroundRefresh._t = setTimeout(() => {
    Promise.all([loadStats(), loadTasks(), loadMessages()]).catch(console.error);
  }, 350);
}

function renderChatIndicators({ unread = 0, busy = false } = {}) {
  const label = unread > 99 ? '99+' : String(unread);
  const badge = $('chatFabBadge');
  if (badge) { badge.hidden = !unread; badge.textContent = label; }
  const navBadge = $('navCollabBadge');
  if (navBadge) { navBadge.hidden = !unread; navBadge.textContent = label; }
  const live = $('chatFabLive'); if (live) live.hidden = !busy;
  const fab = $('chatFab');
  if (fab) fab.setAttribute('aria-label', `Open Live Workspace${unread ? ` (${unread} unread)` : ''}${busy ? ', agents working' : ''}`);
}

const brainGraph = $('brainGraphCanvas') ? createBrainGraph({
  canvas: $('brainGraphCanvas'),
  onSelectMemory: (mem) => {
    fillMemoryForm(mem);
    toast(`Loaded "${short(mem.title, 48)}" into editor.`, 'info', 2500);
  },
  onStats: ({ nodes, groups, edges = 0 }) => {
    const el = $('brainGraphStats');
    if (el) el.textContent = `${nodes} neurons · ${groups} cluster(s) · ${edges} synapses`;
  },
}) : null;

function setBrainMode(mode) {
  state.brainMode = mode === 'list' ? 'list' : 'graph';
  const isGraph = state.brainMode === 'graph';
  const wrap = $('brainGraphWrap');
  const list = $('memoryList');
  if (wrap) wrap.hidden = !isGraph;
  if (list) list.hidden = isGraph;
  document.querySelectorAll('[data-brain-mode]').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.brainMode === state.brainMode);
  });
  brainGraph?.setActive(state.view === 'brain' && isGraph);
}

const collabCtrl = createCollabController({
  api,
  getState: () => state,
  onGlobalRefresh: () => scheduleBackgroundRefresh(),
  onIndicators: renderChatIndicators,
  onError: showErr,
  onToast: toast,
  onConfirm: confirmDialog,
  onTheme: applyTheme,
});

function openChat({ newMission = false } = {}) {
  if (newMission) {
    collabCtrl.state.composerNewMode = true;
    collabCtrl.state.channel = 'team';
  }
  setView('collab');
  setTimeout(() => $('collabComposerInput')?.focus(), 0);
}

function bindChatDock() {
  $('chatFab')?.addEventListener('click', () => openChat());
  $('openLiveFromDashBtn')?.addEventListener('click', () => openChat());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('modal')?.classList.contains('show')) hideModal();
  });
}

// SSE is only a fallback: with both streams open every event would be delivered twice.
let eventSource = null;
function openSse() {
  if (eventSource) return;
  const es = new EventSource('/api/events');
  eventSource = es;
  es.onopen = () => { state.sseConnected = true; updateConnectionPill(); };
  es.onerror = () => { state.sseConnected = false; updateConnectionPill(); };
  es.onmessage = async (e) => {
    try {
      const evt = JSON.parse(e.data);
      if (evt.event === 'hello') return;
      // Only forward SSE to collabCtrl if WebSocket isn't active (prevents duplicate processing)
      if (!state.wsConnected) {
        collabCtrl.handleLiveEvent(evt);
      }
      if (['task:update', 'task:deleted', 'message', 'agent:update', 'audit', 'session:update', 'session:deleted'].includes(evt.event)) {
        scheduleBackgroundRefresh();
      }
    } catch {}
  };
}
function closeSse() {
  if (!eventSource) return;
  eventSource.close();
  eventSource = null;
  state.sseConnected = false;
}

function connectEvents() {
  let fallbackTimer = setTimeout(openSse, 3000); // WebSocket did not come up quickly
  collabCtrl.connectWebSocket((kind, ok) => {
    state.wsConnected = ok;
    if (ok) { clearTimeout(fallbackTimer); closeSse(); }
    else openSse();
    updateConnectionPill();
  });
}

function bindUI() {
  document.querySelectorAll('.nav-item').forEach(btn => btn.addEventListener('click', () => setView(btn.dataset.view)));
  document.querySelectorAll('[data-jump]').forEach(el => el.addEventListener('click', () => setView(el.dataset.jump)));
  $('refreshBtn').addEventListener('click', () => refreshAll().catch(showErr));
  $('newObjectiveBtn').addEventListener('click', () => openChat({ newMission: true }));
  bindChatDock();
  $('refreshAgentsBtn')?.addEventListener('click', (e) => refreshAgentsWithSpinner(e.currentTarget));
  $('refreshAgentsBtn2')?.addEventListener('click', (e) => refreshAgentsWithSpinner(e.currentTarget));
  $('refreshAgentsDashBtn')?.addEventListener('click', (e) => refreshAgentsWithSpinner(e.currentTarget));
  $('testAllAgentsBtn')?.addEventListener('click', (e) => testAllAgents(e.currentTarget));
  $('testAllAgentsDashBtn')?.addEventListener('click', (e) => testAllAgents(e.currentTarget));
  $('topbarWorkspaceBtn')?.addEventListener('click', () => setView('ceo'));
  $('objectiveText')?.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      $('objectiveForm')?.requestSubmit();
    }
  });
  $('modalClose').addEventListener('click', hideModal);
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) hideModal(); });

  // Workspace composer helpers
  $('useDefaultWorkspaceBtn')?.addEventListener('click', () => {
    const ws = $('objectiveWorkspace'); if (ws) ws.value = state.settings.workspaceRoot || '';
    renderWorkspaceContext();
  });
  $('objectiveWorkspace')?.addEventListener('input', renderWorkspaceContext);
  document.body.addEventListener('click', (e) => {
    const tpl = e.target.closest('[data-template]');
    if (tpl) {
      const t = $('objectiveText'); if (t) { t.value = tpl.dataset.template; t.focus(); }
    }
    const rp = e.target.closest('[data-path]');
    if (rp && rp.classList.contains('recent-path')) {
      const ws = $('objectiveWorkspace'); if (ws) { ws.value = rp.dataset.path; renderWorkspaceContext(); }
    }
  });
  $('selectAllAgentsBtn')?.addEventListener('click', () => {
    document.querySelectorAll('input[name="objectiveAgent"]').forEach(i => i.checked = true);
  });
  $('selectAvailableAgentsBtn')?.addEventListener('click', () => {
    document.querySelectorAll('input[name="objectiveAgent"]').forEach(i => {
      const a = state.agents.find(x => x.id === i.value); i.checked = !!a && a.status !== 'offline';
    });
  });
  $('clearAgentsBtn')?.addEventListener('click', () => {
    document.querySelectorAll('input[name="objectiveAgent"]').forEach(i => i.checked = false);
  });

  // Clone form
  $('cloneForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const parentId = $('cloneParent').value;
    const count = Math.max(1, Math.min(10, Number($('cloneCount').value || 1)));
    try {
      for (let i = 0; i < count; i++) await api('/api/clones', { method:'POST', body: JSON.stringify({ parentId }) });
      await loadAgents(); await loadStats(); await loadMessages();
    } catch (err) { showErr(err); }
  });

  // Objective form
  $('objectiveForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const objective = $('objectiveText').value.trim();
    if (!objective) return;
    const mode = $('objectiveMode').value;
    const cloneCount = Number($('objectiveClones').value || 0);
    const requireApproval = $('objectiveApproval').checked;
    const agentIds = [...document.querySelectorAll('input[name="objectiveAgent"]:checked')].map(i => i.value);
    const workspace = $('objectiveWorkspace').value.trim();
    $('objectiveStatus').textContent = 'Submitting to T3...';
    try {
      const task = await api('/api/tasks', { method:'POST', body: JSON.stringify({ objective, mode, agentIds, cloneCount, requireApproval, autoRun: true, workspace: workspace || undefined }) });
      state.latestTaskId = task.id;
      if (workspace) saveRecentWorkspace(workspace);
      $('objectiveStatus').textContent = `Mission created: ${task.id} (${task.status}) · workspace: ${short(task.workspace || workspace || state.settings.workspaceRoot || '-', 60)}`;
      $('objectiveText').value = '';
      await refreshAll();
      setView('ceo');
      renderLatestTask();
    } catch (err) {
      $('objectiveStatus').textContent = `Error: ${err.message}`;
    }
  });

  // MCP Server form
  $('mcpTransport')?.addEventListener('change', (e) => {
    const isHttp = e.target.value === 'http';
    if ($('mcpStdioFields')) $('mcpStdioFields').hidden = isHttp;
    if ($('mcpHttpFields')) $('mcpHttpFields').hidden = !isHttp;
  });
  $('mcpForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const transport = $('mcpTransport').value;
    const payload = {
      name: $('mcpName').value.trim(),
      transport,
      command: transport === 'stdio' ? $('mcpCommand').value.trim() : undefined,
      args: transport === 'stdio' ? $('mcpArgs').value.trim() : undefined,
      url: transport === 'http' ? $('mcpUrl').value.trim() : undefined,
    };
    try {
      const saved = await api('/api/mcp', { method: 'POST', body: JSON.stringify(payload) });
      $('mcpName').value = '';
      $('mcpCommand').value = '';
      $('mcpArgs').value = '';
      $('mcpUrl').value = '';
      toast(`Saved MCP server "${saved.name}". Click Connect to test.`, 'ok');
      await loadMcpServers();
    } catch (err) { showErr(err); }
  });
  $('refreshMcpBtn')?.addEventListener('click', () => loadMcpServers().catch(showErr));

  // Skill form
  $('skillForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('skillId').value.trim();
    const agents = [...document.querySelectorAll('input[name="skillAgent"]:checked')].map(i => i.value);
    const payload = {
      name: $('skillName').value.trim(),
      description: $('skillDesc').value.trim(),
      agents: agents.length ? agents : ['claude', 'agy', 'opencode'],
      content: $('skillContent').value.trim(),
      enabled: true,
    };
    try {
      if (id) await api(`/api/skills/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      else await api('/api/skills', { method: 'POST', body: JSON.stringify(payload) });
      fillSkillForm(null);
      toast(`Saved skill "${payload.name}" for ${payload.agents.join(', ')}.`, 'ok');
      await Promise.all([loadSkills(), loadAgents()]);
    } catch (err) { showErr(err); }
  });
  $('skillResetBtn')?.addEventListener('click', () => fillSkillForm(null));
  $('refreshSkillsBtn')?.addEventListener('click', () => loadSkills().catch(showErr));

  // Memory form
  $('memoryForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('memoryId').value.trim();
    const payload = {
      title: $('memoryTitle').value.trim(),
      category: $('memoryCategory').value,
      content: $('memoryContent').value.trim(),
      tags: $('memoryTags').value.split(',').map(s => s.trim()).filter(Boolean),
      project: $('memoryProject').value.trim() || null,
    };
    try {
      if (id) await api(`/api/memories/${encodeURIComponent(id)}`, { method:'PUT', body: JSON.stringify(payload) });
      else await api('/api/memories', { method:'POST', body: JSON.stringify(payload) });
      fillMemoryForm(null);
      await loadMemories(); await loadStats();
    } catch (err) { showErr(err); }
  });
  $('memoryResetBtn').addEventListener('click', () => fillMemoryForm(null));
  $('memorySearch').addEventListener('input', debounce(() => loadMemories().catch(showErr), 250));
  $('memoryCategoryFilter').addEventListener('change', () => loadMemories().catch(showErr));
  document.querySelectorAll('[data-brain-mode]').forEach(btn => {
    btn.addEventListener('click', () => setBrainMode(btn.dataset.brainMode));
  });
  document.querySelectorAll('[data-brain-group]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-brain-group]').forEach(b => b.classList.toggle('active', b === btn));
      brainGraph?.setGroupBy(btn.dataset.brainGroup);
    });
  });
  $('pruneMemoryBtn')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Clean Shared Brain Noise',
      message: 'Remove casual greeting entries ("hi", "Hello"), per-message step dumps, and duplicate continuity rollovers? Session/project summaries and manual memories are kept.',
      confirmLabel: 'Clean Noise',
      tone: 'warn',
    });
    if (!ok) return;
    try {
      const r = await api('/api/memories/prune', { method: 'POST', body: '{}' });
      toast(r.removed ? `Cleaned ${r.removed} noisy memory item(s). ${r.remaining} remaining.` : 'Shared Brain is already clean.', 'ok');
      await loadMemories();
    } catch (err) { showErr(err); }
  });
  $('exportMemoryBtn').addEventListener('click', async () => {
    const data = await api('/api/memories/export/all');
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `t3-memories-${fmtLocalDateStamp()}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('importMemoryFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0]; if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const result = await api('/api/memories/import', { method:'POST', body: JSON.stringify(data) });
      toast(`Import complete: ${result.imported} imported, ${result.deduped} deduped, ${(result.errors||[]).length} errors.`, 'ok');
      await loadMemories(); await loadStats();
    } catch (err) { showErr(err); }
    e.target.value = '';
  });

  // Comms
  $('refreshCommsBtn').addEventListener('click', () => loadMessages().catch(showErr));
  $('deleteFinishedTasksBtn')?.addEventListener('click', async () => {
    const finished = state.tasks.filter(t => !ACTIVE_TASK_STATUSES.includes(t.status));
    if (!finished.length) return;
    const ok = await confirmDialog({
      title: 'Delete Finished Tasks',
      message: `Delete ${finished.length} finished task(s) with their runs, logs and bus messages? Running tasks are kept.`,
      detail: finished.slice(0, 3).map(t => short(t.objective, 70)).join(' · ') + (finished.length > 3 ? ` · +${finished.length - 3} more` : ''),
      confirmLabel: `Delete ${finished.length}`,
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api('/api/tasks?scope=finished', { method: 'DELETE' });
      if (res.ids?.includes(state.latestTaskId)) state.latestTaskId = null;
      toast(`Deleted ${res.deleted} task(s)${res.kept ? `, kept ${res.kept} active` : ''}.`, 'info');
      await refreshAll();
    } catch (err) { showErr(err); }
  });
  $('commsTaskFilter').addEventListener('change', () => loadMessages().catch(showErr));

  // Settings
  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings', { method:'PUT', body: JSON.stringify({
        workspaceRoot: $('settingWorkspaceRoot').value.trim(),
        maxClonesPerAgent: Number($('settingMaxClones').value),
        maxParallelTasks: Number($('settingMaxParallel').value),
        taskTimeoutMs: Number($('settingTimeout').value),
        contextTokenLimit: $('settingContextLimit') ? Number($('settingContextLimit').value) : undefined,
        logLevel: $('settingLogLevel') ? $('settingLogLevel').value : undefined,
        requireCommandApproval: $('settingApproval').checked,
        agentWriteAccess: $('settingWriteAccess') ? $('settingWriteAccess').checked : undefined,
        agentFullAccess: $('settingFullAccess') ? $('settingFullAccess').checked : undefined,
      })});
      if ($('settingTimezone')) {
        localStorage.setItem('t3_timezone', $('settingTimezone').value || 'auto');
        collabCtrl.renderAll();
        renderTasks();
        renderMessages();
      }
      $('settingsStatus').textContent = 'Saved.';
      toast('Runtime settings saved.', 'ok');
      await loadSettingsAndAudit(); await loadStats();
    } catch (err) { $('settingsStatus').textContent = `Error: ${err.message}`; }
  });

  $('refreshLogsBtn')?.addEventListener('click', () => loadDebugLogs().catch(showErr));
  $('clearLogsBtn')?.addEventListener('click', async () => {
    try { await api('/api/logs', { method: 'DELETE' }); await loadDebugLogs(); toast('Debug log cleared.', 'ok'); }
    catch (err) { showErr(err); }
  });
  $('debugLogLevel')?.addEventListener('change', () => loadDebugLogs().catch(showErr));

  // Delegated actions
  document.body.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    try {
      if (action === 'test-agent') {
        await testSingleAgent(id, btn);
      } else if (action === 'oauth-login') {
        const isReauth = btn.dataset.reauth === '1';
        if (isReauth) {
          const ok = await confirmDialog({
            title: `Re-OAuth ${id}`,
            message: 'Sign out of the current OAuth session and start a fresh browser login?',
            detail: id,
            confirmLabel: 'Logout & Re-OAuth',
            tone: 'warn',
          });
          if (!ok) return;
        }
        setBtnLoading(btn, true, isReauth ? 'Re-authenticating...' : 'Opening OAuth...');
        try {
          const { agent, login } = await api(`/api/agents/${encodeURIComponent(id)}/login`, {
            method: 'POST',
            body: JSON.stringify({ reauth: isReauth }),
          });
          if (login.ok) {
            const detail = login.output ? ` — ${short(login.output, 140)}` : ' Complete in browser.';
            toast(`${agent.name} (${login.command})${detail}`, 'ok', 7000);
            if (login.interactiveTerminal) {
              showModal(`Interactive Login — ${agent.name}`, `
                <p class="form-note" style="margin-bottom:12px">1. A terminal window was opened running <code class="inline-code">${esc(login.command)}</code>. Complete sign-in inside that window.</p>
                <div class="confirm-detail" style="margin-bottom:12px">${esc(login.command)}</div>
                <div class="inline-actions">
                  <button type="button" class="btn btn-ghost btn-sm" id="copyCliCmdBtn">Copy Command</button>
                  <button type="button" class="btn btn-primary btn-sm" id="refreshOauthStatusBtn">Refresh Status</button>
                </div>
              `);
              $('copyCliCmdBtn')?.addEventListener('click', async (ev) => {
                try { await navigator.clipboard.writeText(login.command); ev.currentTarget.textContent = 'Copied ✓'; } catch {}
              });
              $('refreshOauthStatusBtn')?.addEventListener('click', async (ev) => {
                const b = ev.currentTarget;
                setBtnLoading(b, true, 'Checking...');
                try {
                  await api('/api/agents/refresh', { method: 'POST', body: '{}' });
                  await loadAgents();
                  const updated = state.agents.find(a => a.id === id);
                  if (updated?.auth_status === 'authenticated') {
                    toast(`${agent.name} connected!`, 'ok');
                    hideModal();
                  } else {
                    toast(`${agent.name} is still ${updated?.auth_status || 'unauthorized'}. Finish login in the terminal first.`, 'warn');
                  }
                } catch (err) { showErr(err); }
                finally { setBtnLoading(b, false); }
              });
            } else if (login.authUrl || login.needsCode || login.deviceCode) {
              showModal(`OAuth Login — ${agent.name}`, `
                <p class="form-note" style="margin-bottom:12px">1. Open the official OAuth link below and sign in.</p>
                ${login.authUrl ? `
                  <div class="confirm-detail" style="margin-bottom:12px"><a href="${esc(login.authUrl)}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-hover)">${esc(login.authUrl)}</a></div>
                  <div class="inline-actions" style="margin-bottom:14px">
                    <a class="btn btn-primary btn-sm" href="${esc(login.authUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none">Open OAuth Page</a>
                    <button type="button" class="btn btn-ghost btn-sm" id="copyOauthUrlBtn">Copy Link</button>
                  </div>` : ''}
                ${login.deviceCode ? `
                  <p class="form-note" style="margin-bottom:8px">2. Enter this one-time device code in your browser:</p>
                  <div class="inline-actions" style="margin-bottom:12px">
                    <code class="confirm-detail" style="margin:0;font-size:16px;font-weight:700;letter-spacing:2px">${esc(login.deviceCode)}</code>
                    <button type="button" class="btn btn-primary btn-sm" id="copyDeviceCodeBtn">Copy Code</button>
                  </div>` : `
                  <p class="form-note" style="margin-bottom:8px">2. Paste the authorization code from your browser below and click <strong>Submit Code</strong>:</p>
                  <form id="oauthCodeForm" class="model-edit-form">
                    <input id="oauthCodeInput" class="input" placeholder="Paste OAuth authorization code here..." required />
                    <button type="submit" class="btn btn-primary btn-sm">Submit Code</button>
                  </form>`}
              `);
              $('copyOauthUrlBtn')?.addEventListener('click', async (ev) => {
                try { await navigator.clipboard.writeText(login.authUrl); ev.currentTarget.textContent = 'Copied ✓'; } catch {}
              });
              $('copyDeviceCodeBtn')?.addEventListener('click', async (ev) => {
                try { await navigator.clipboard.writeText(login.deviceCode); ev.currentTarget.textContent = 'Copied ✓'; } catch {}
              });
              $('oauthCodeForm')?.addEventListener('submit', async (ev) => {
                ev.preventDefault();
                const code = $('oauthCodeInput').value.trim();
                if (!code) return;
                try {
                  const r = await api(`/api/agents/${encodeURIComponent(id)}/login/code`, { method: 'POST', body: JSON.stringify({ code }) });
                  if (r.result?.ok) {
                    toast(`${agent.name} OAuth authenticated!`, 'ok');
                    hideModal();
                  } else {
                    toast(`${agent.name} auth status: ${r.agent?.auth_status || 'unauthorized'}`, 'warn');
                  }
                  await loadAgents();
                } catch (err) { showErr(err); }
              });
            }
          } else {
            toast(`OAuth failed for ${id}: ${login.error || 'unknown error'}`, 'err', 7000);
          }
          await loadAgents();
        } finally { setBtnLoading(btn, false); }
      } else if (action === 'clone') {
        const c = await api('/api/clones', { method:'POST', body: JSON.stringify({ parentId: id }) });
        toast(`Spawned shadow clone ${c.name}.`, 'ok');
        await loadAgents(); await loadStats();
      } else if (action === 'remove-clone') {
        const ok = await confirmDialog({
          title: 'Delete Shadow Clone',
          message: 'This will permanently remove this shadow clone worker from your fleet.',
          detail: id,
          confirmLabel: 'Delete Clone',
          tone: 'danger',
        });
        if (!ok) return;
        await api(`/api/clones/${encodeURIComponent(id)}`, { method:'DELETE' });
        toast(`Deleted shadow clone ${id}.`, 'info');
        await loadAgents(); await loadStats();
      } else if (action === 'details') {
        const agent = state.agents.find(a => a.id === id) || await api(`/api/agents/${encodeURIComponent(id)}`);
        showModal(`Configure Agent: ${agent.name}`, `
          <form id="agentModelForm" class="model-edit-form" data-agent-id="${esc(agent.id)}">
            <input id="agentModelInput" class="input" value="${esc(agent.model || '')}" placeholder="Optional CLI model override (leave blank for CLI default)" />
            <button type="submit" class="btn btn-primary btn-sm">Save Model</button>
          </form>
          <pre class="pre">${esc(JSON.stringify(agent, null, 2))}</pre>
        `);
        $('agentModelForm')?.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const model = $('agentModelInput').value.trim();
          try {
            await api(`/api/agents/${encodeURIComponent(agent.id)}`, { method: 'PATCH', body: JSON.stringify({ model }) });
            toast(`${agent.name} model ${model ? `set to ${model}` : 'reset to CLI default'}.`, 'ok');
            hideModal();
            await loadAgents();
          } catch (err) { showErr(err); }
        });
      } else if (action === 'task-details') {
        const task = await api(`/api/tasks/${encodeURIComponent(id)}`);
        state.latestTaskId = id;
        showModal(`Task ${task.id}`, `<div style="margin-bottom:12px">${badgeForStatus(task.status)}</div><pre class="pre">${esc(JSON.stringify(task, null, 2))}</pre>`);
        renderLatestTask();
      } else if (action === 'task-approve') {
        const taskObj = state.tasks.find(t => t.id === id);
        const ok = await confirmDialog({
          title: 'Approve & Execute Mission',
          message: 'Allow T3 and the assigned agents to run this mission in the active workspace?',
          detail: taskObj ? short(taskObj.objective, 240) : id,
          confirmLabel: 'Approve & Run',
          tone: 'approve',
        });
        if (!ok) return;
        await api(`/api/tasks/${encodeURIComponent(id)}/approve`, { method:'POST' });
        toast('Mission approved and running.', 'ok');
        await refreshAll();
      } else if (action === 'task-retry') {
        const t = await api(`/api/tasks/${encodeURIComponent(id)}/retry`, { method:'POST', body: '{}' });
        state.latestTaskId = t.id;
        await refreshAll();
      } else if (action === 'task-delete') {
        const t = state.tasks.find(x => x.id === id);
        const ok = await confirmDialog({
          title: 'Delete Task',
          message: 'Delete this task with its runs, logs and bus messages? Any linked chat session is kept.',
          detail: t ? `${short(t.objective, 120)} (${t.status})` : id,
          confirmLabel: 'Delete Task',
          tone: 'danger',
        });
        if (!ok) return;
        await api(`/api/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (state.latestTaskId === id) state.latestTaskId = null;
        toast('Task deleted.', 'info');
        await refreshAll();
      } else if (action === 'task-cancel') {
        const ok = await confirmDialog({
          title: 'Cancel Running Task',
          message: 'Stop any active agent processes for this task immediately?',
          detail: id,
          confirmLabel: 'Stop & Cancel',
          tone: 'warn',
        });
        if (!ok) return;
        await api(`/api/tasks/${encodeURIComponent(id)}/cancel`, { method:'POST' });
        toast('Task cancelled.', 'warn');
        await refreshAll();
      } else if (action === 'mcp-connect') {
        setBtnLoading(btn, true, 'Connecting...');
        try {
          const res = await api(`/api/mcp/${encodeURIComponent(id)}/connect`, { method: 'POST', body: '{}' });
          if (res.ok) {
            toast(`MCP "${res.server.name}" connected (${res.tools.length} tool(s), ${res.latencyMs}ms).`, 'ok');
          } else {
            toast(`MCP "${id}" failed: ${short(res.error || 'connection error', 140)}`, 'err', 7000);
          }
          await loadMcpServers();
        } finally { setBtnLoading(btn, false); }
      } else if (action === 'mcp-delete') {
        const ok = await confirmDialog({
          title: 'Delete MCP Server',
          message: 'Remove this MCP server configuration from T3?',
          detail: id,
          confirmLabel: 'Delete MCP',
          tone: 'danger',
        });
        if (!ok) return;
        await api(`/api/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Deleted MCP server "${id}".`, 'info');
        await loadMcpServers();
      } else if (action === 'skill-edit') {
        const sk = state.skills.find(s => s.id === id);
        if (sk) { fillSkillForm(sk); $('skillName')?.focus(); }
      } else if (action === 'skill-delete') {
        const sk = state.skills.find(s => s.id === id);
        const ok = await confirmDialog({
          title: 'Delete Agent Skill',
          message: 'This removes the SKILL.md file from all assigned agents.',
          detail: sk ? `${sk.name} (${(sk.agents || []).join(', ')})` : id,
          confirmLabel: 'Delete Skill',
          tone: 'danger',
        });
        if (!ok) return;
        await api(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Deleted skill "${id}".`, 'info');
        await Promise.all([loadSkills(), loadAgents()]);
      } else if (action === 'copy-msg') {
        const msg = state.messages.find(m => m.id === id);
        if (msg) {
          const text = String(msg.content ?? '');
          let copied = false;
          if (navigator.clipboard?.writeText) {
            try { await navigator.clipboard.writeText(text); copied = true; } catch {}
          }
          if (!copied) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { copied = document.execCommand('copy'); } catch {}
            ta.remove();
          }
          if (copied) {
            btn.textContent = 'Copied ✓';
            btn.classList.add('copied');
            setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 1500);
          } else {
            toast('Could not copy to clipboard.', 'warn');
          }
        }
      } else if (action === 'mem-edit') {
        const mem = state.memories.find(m => m.id === id) || await api(`/api/memories/${encodeURIComponent(id)}`);
        fillMemoryForm(mem);
        setView('brain');
        $('memoryTitle').focus();
      } else if (action === 'mem-delete') {
        const mem = state.memories.find(m => m.id === id);
        const ok = await confirmDialog({
          title: 'Delete Shared Memory',
          message: 'Permanently remove this entry from the Shared Second Brain?',
          detail: mem ? `${mem.title} [${mem.category}]` : id,
          confirmLabel: 'Delete Memory',
          tone: 'danger',
        });
        if (!ok) return;
        await api(`/api/memories/${encodeURIComponent(id)}`, { method:'DELETE' });
        toast('Memory deleted from Shared Brain.', 'info');
        await loadMemories(); await loadStats();
      }
    } catch (err) { showErr(err); }
  });
}

async function refreshAgentsWithSpinner(btn) {
  setBtnLoading(btn, true, 'Detecting...');
  try {
    const list = await api('/api/agents/refresh', { method: 'POST' });
    const online = list.filter(a => a.type === 'original' && a.status !== 'offline').length;
    toast(`Detected ${online} installed agent CLI(s).`, 'ok');
    await loadAgents();
    await loadStats();
  } catch (e) { showErr(e); }
  finally { setBtnLoading(btn, false); }
}

async function testSingleAgent(id, btn) {
  setBtnLoading(btn, true, 'Testing...');
  try {
    const { agent, test } = await api(`/api/agents/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' });
    if (test.ok) {
      toast(`${agent.name} responded OK in ${(test.latencyMs / 1000).toFixed(1)}s (${test.authStatus}).`, 'ok');
    } else {
      toast(`${agent.name} test failed (${test.authStatus}): ${short(test.error || test.status, 140)}`, 'err', 7000);
    }
    await loadAgents();
  } catch (e) { showErr(e); }
  finally { setBtnLoading(btn, false); }
}

async function testAllAgents(btn) {
  const targets = state.agents.filter(a => a.type === 'original' && a.status !== 'offline');
  if (!targets.length) { toast('No installed agents to test.', 'warn'); return; }
  setBtnLoading(btn, true, `Testing ${targets.length}...`);
  try {
    const results = await Promise.allSettled(
      targets.map(a => api(`/api/agents/${encodeURIComponent(a.id)}/test`, { method: 'POST', body: '{}' }))
    );
    const okCount = results.filter(r => r.status === 'fulfilled' && r.value?.test?.ok).length;
    toast(`Live CLI check complete: ${okCount}/${targets.length} agents responded OK.`, okCount === targets.length ? 'ok' : 'warn', 6000);
    await loadAgents();
  } catch (e) { showErr(e); }
  finally { setBtnLoading(btn, false); }
}

function showErr(err) { console.error(err); toast(err?.message || String(err), 'err', 6500); }
function debounce(fn, ms) { let t; return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); }; }

async function init() {
  bindUI();
  setInterval(() => { if (state.view === 'settings') loadDebugLogs().catch(() => {}); }, 5000);
  collabCtrl.init();
  connectEvents();
  try {
    await loadSettingsAndAudit();
    await refreshAll();
  } catch (e) {
    console.error(e);
    $('serverStatus').innerHTML = '<span class="dot dot-bad"></span><span>API error</span>';
  }
}

init();
