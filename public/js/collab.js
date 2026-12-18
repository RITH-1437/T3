// Live Multi-Agent Collaboration Workspace controller (ES Module)

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n = 160) => { const t = String(s || ''); return t.length > n ? t.slice(0, n) + '...' : t; };

/** Safe, CSP-compliant rich text formatter (escapes all HTML first). */
function formatRichText(raw) {
  const text = String(raw ?? '');
  if (!text) return '';
  const parts = text.split(/```(?:[a-zA-Z0-9_-]+)?\n?([\s\S]*?)```/g);
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      out.push(`<pre class="code-block"><code>${esc(parts[i].replace(/\n$/, ''))}</code></pre>`);
    } else if (parts[i]) {
      const formatted = esc(parts[i])
        .replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      out.push(`<p>${formatted}</p>`);
    }
  }
  return out.join('');
}
const fmtClock = (iso) => {
  if (!iso) return '';
  try {
    const s = String(iso).trim();
    const norm = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
      ? s.replace(' ', 'T') + 'Z'
      : s;
    const d = new Date(norm);
    if (Number.isNaN(d.getTime())) return '';
    const tz = localStorage.getItem('t3_timezone') || 'auto';
    return d.toLocaleTimeString(undefined, {
      ...(tz && tz !== 'auto' ? { timeZone: tz } : {}),
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch { return ''; }
};

/** 850 -> "0.9s", 12400 -> "12s", 95000 -> "1m 35s". */
function fmtDuration(ms) {
  const sec = Math.max(0, Number(ms) || 0) / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  if (sec < 60) return `${Math.round(sec)}s`;
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

async function copyText(text) {
  const s = String(text ?? '');
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(s); return true; } catch {}
  }
  const ta = document.createElement('textarea');
  ta.value = s;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}

const KIND_LABELS = {
  user: 'You',
  plan: 'CEO Plan',
  assignment: 'Assignment',
  output: 'Agent Output',
  finding: 'Finding',
  question: 'Question',
  answer: 'Answer',
  delegation: 'Delegation',
  review: 'Review / Test',
  conflict: 'Conflict',
  decision: 'Decision',
  control: 'Human Control',
  system: 'System',
  summary: 'Final Outcome',
};

// Messages that should light up the chat button's unread badge while the chat is closed.
const NOTIFY_KINDS = new Set(['output', 'answer', 'question', 'finding', 'review', 'conflict', 'decision', 'summary', 'delegation']);

export function createCollabController({ api, getState, onGlobalRefresh, onIndicators, onError, onToast, onConfirm, onTheme }) {
  const reportErr = (err) => {
    console.error('[collab]', err);
    if (onError) onError(err);
  };
  const notify = (msg, kind = 'info') => {
    if (onToast) onToast(msg, kind);
  };
  const askConfirm = (opts) => (onConfirm ? onConfirm(opts) : Promise.resolve(true));
  const collab = {
    open: false, // is the floating chat panel visible
    unreadWhileClosed: 0,
    sessions: [],
    activeSessionId: null,
    activeSession: null,
    channel: 'team', // 'team' | 'agent:<id>'
    filterKind: 'all',
    rightTab: 'graph', // 'graph' | 'terminal' | 'preview' | 'brain'
    terminalAgentFilter: 'all',
    terminalAutoScroll: true,
    terminalHiddenLogIds: new Set(), // lines cleared from the view on the last ask
    terminalHiddenRunIds: new Set(), // runs that belonged to the previous ask
    selectedChangeId: null,
    previewMode: 'diff', // 'diff' | 'code' | 'render'
    composerNewMode: false,
    sessionQuery: '',
    renamingSessionId: null,
    unreadByChannel: new Map(),
    liveStreamSnippets: new Map(), // agentId -> { text, updatedAt }
    liveTails: new Map(), // agentId -> { text, sessionId, updatedAt }: rolling tail of streamed output
    busySince: new Map(), // agentId -> ms timestamp the agent started its current turn
    thinkingTimer: null,
    commands: [],
    cmdActiveIndex: 0,
    ws: null,
    wsConnected: false,
  };

  const $ = (id) => document.getElementById(id);

  const pendingRenders = new Set();
  function scheduleRender(fn) {
    if (pendingRenders.has(fn)) return;
    pendingRenders.add(fn);
    requestAnimationFrame(() => { pendingRenders.delete(fn); fn(); });
  }

  function emitIndicators() {
    const busy = (getState().agents || []).some(a => a.status === 'busy');
    onIndicators?.({ unread: collab.open ? 0 : collab.unreadWhileClosed, busy, open: collab.open });
  }

  function setOpen(open) {
    collab.open = !!open;
    if (collab.open) {
      collab.unreadWhileClosed = 0;
      renderAll();
    }
    emitIndicators();
  }

  function agentLabel(id) {
    if (!id) return 'Team';
    if (id === 't3') return 'CEO T3';
    if (id === 'user') return 'You';
    const found = (getState().agents || []).find(a => a.id === id);
    return found ? found.name : id;
  }

  function agentColor(id) {
    if (id === 't3') return '#84cc16';
    if (id === 'user') return '#0ea5e9';
    const base = String(id || '').split('-')[0];
    const map = { codex: '#10a37f', claude: '#d97757', agy: '#4285f4', gemini: '#1a73e8', opencode: '#16a34a', clixad: '#a855f7' };
    return map[base] || '#71717a';
  }

  function statusBadge(status) {
    const s = String(status || '').toLowerCase();
    if (['idle', 'completed', 'online', 'pass'].includes(s)) return `<span class="badge badge-ok">${esc(s)}</span>`;
    if (['busy', 'running', 'planning', 'pending', 'queued', 'paused', 'awaiting_approval'].includes(s)) return `<span class="badge badge-warn">${esc(s)}</span>`;
    if (['error', 'failed', 'missing', 'offline', 'cancelled', 'stopped', 'fail'].includes(s)) return `<span class="badge badge-bad">${esc(s)}</span>`;
    return `<span class="badge badge-muted">${esc(s || 'idle')}</span>`; // includes 'skipped'
  }

  async function loadSessions(autoSelect = true) {
    const list = await api('/api/sessions');
    collab.sessions = Array.isArray(list) ? list : [];
    if (autoSelect && !collab.activeSessionId && collab.sessions.length > 0) {
      collab.activeSessionId = collab.sessions[0].id;
    }
    renderSessionSelector();
    renderSessionHistory();
    if (collab.activeSessionId) {
      await loadActiveSession(collab.activeSessionId);
    } else {
      renderAll();
    }
  }

  async function loadActiveSession(sessionId) {
    if (!sessionId) {
      collab.activeSession = null;
      collab.activeSessionId = null;
      renderAll();
      return;
    }
    try {
      const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}`);
      collab.activeSessionId = data.id;
      collab.activeSession = data;
      collab.composerNewMode = false;
      renderAll();
    } catch (e) {
      console.error('[collab] loadActiveSession error', e);
    }
  }

  const ACTIVE_SESSION_STATUSES = new Set(['planning', 'running', 'paused']);
  const isSessionLive = (s) => ACTIVE_SESSION_STATUSES.has(s?.status);

  function sessionDate(iso) {
    if (!iso) return null;
    const str = String(iso).trim();
    const norm = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(str) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(str) ? str.replace(' ', 'T') + 'Z' : str;
    const d = new Date(norm);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  /** "just now", "5m ago", "3h ago", "Mon", "Dec 4". */
  function relativeTime(iso) {
    const d = sessionDate(iso);
    if (!d) return '';
    const diff = Math.max(0, Date.now() - d.getTime());
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    if (diff < 7 * 86_400_000) return d.toLocaleDateString(undefined, { weekday: 'short' });
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function sessionGroup(s) {
    if (isSessionLive(s)) return 'Active';
    const d = sessionDate(s.updated_at || s.created_at);
    if (!d) return 'Older';
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const t = d.getTime();
    if (t >= startOfToday.getTime()) return 'Today';
    if (t >= startOfToday.getTime() - 86_400_000) return 'Yesterday';
    if (t >= startOfToday.getTime() - 6 * 86_400_000) return 'This week';
    return 'Older';
  }

  function filteredSessions() {
    const q = collab.sessionQuery.trim().toLowerCase();
    if (!q) return collab.sessions;
    return collab.sessions.filter(s =>
      [s.title, s.objective, s.status, s.mode, s.workspace].some(v => String(v || '').toLowerCase().includes(q)));
  }

  function renderSessionSelector() {
    const sel = $('collabSessionSelect');
    if (!sel) return;
    const opts = ['<option value="">+ New session</option>'];
    for (const s of collab.sessions) {
      opts.push(`<option value="${esc(s.id)}">${isSessionLive(s) ? '\u25CF ' : ''}${esc(short(s.title || s.objective, 56))} \u00B7 ${esc(s.status)}</option>`);
    }
    sel.innerHTML = opts.join('');
    sel.value = collab.composerNewMode ? '' : (collab.activeSessionId || '');
  }

  function renderSessionHistory() {
    const el = $('collabHistoryList');
    if (!el) return;
    const countEl = $('collabSessionCount');
    if (countEl) countEl.textContent = collab.sessions.length ? String(collab.sessions.length) : '';
    const clearBtn = $('collabClearSessionsBtn');
    if (clearBtn) clearBtn.disabled = !collab.sessions.some(s => !isSessionLive(s));

    if (!collab.sessions.length) {
      el.innerHTML = '<div class="empty-mini">No sessions yet. Describe a task below to start one.</div>';
      return;
    }
    const list = filteredSessions();
    if (!list.length) {
      el.innerHTML = `<div class="empty-mini">No sessions match "${esc(collab.sessionQuery)}".</div>`;
      return;
    }
    const order = ['Active', 'Today', 'Yesterday', 'This week', 'Older'];
    const groups = new Map(order.map(k => [k, []]));
    for (const s of list) groups.get(sessionGroup(s)).push(s);

    const item = (s) => {
      const active = s.id === collab.activeSessionId && !collab.composerNewMode;
      const live = isSessionLive(s);
      const title = s.title || s.objective || 'Untitled session';
      const agents = (s.participants || []).length;
      const titleHtml = collab.renamingSessionId === s.id
        ? `<input class="history-rename" data-collab-rename-input="${esc(s.id)}" value="${esc(title)}" maxlength="90" aria-label="Session title" />`
        : `<span class="history-title" title="${esc(title)}">${esc(short(title, 44))}</span>`;
      return `
      <div class="history-item ${active ? 'active' : ''}" data-collab-session="${esc(s.id)}" role="button" tabindex="0" aria-current="${active ? 'true' : 'false'}">
        <span class="history-dot st-${esc(s.status)}" title="${esc(s.status)}"></span>
        <div class="history-body">
          ${titleHtml}
          <div class="history-meta">
            <span class="history-status st-${esc(s.status)}">${esc(String(s.status || '').replace('_', ' '))}</span>
            <span>\u00B7 ${esc(relativeTime(s.updated_at || s.created_at))}</span>
            ${agents ? `<span>\u00B7 ${agents} agent${agents === 1 ? '' : 's'}</span>` : ''}
          </div>
        </div>
        <div class="history-actions">
          <button type="button" class="history-act" data-collab-rename-session="${esc(s.id)}" title="Rename" aria-label="Rename session">&#9998;</button>
          <button type="button" class="history-act danger" data-collab-delete-session="${esc(s.id)}" ${live ? 'disabled title="Stop the session before deleting"' : 'title="Delete"'} aria-label="Delete session">&#10005;</button>
        </div>
      </div>`;
    };

    el.innerHTML = order
      .filter(k => groups.get(k).length)
      .map(k => `<div class="history-group"><div class="history-group-head">${k}<span>${groups.get(k).length}</span></div>${groups.get(k).map(item).join('')}</div>`)
      .join('');

    const input = el.querySelector('[data-collab-rename-input]');
    if (input && document.activeElement !== input) { input.focus(); input.select(); }
  }

  function removeSessionsLocally(ids) {
    const gone = new Set(ids);
    collab.sessions = collab.sessions.filter(s => !gone.has(s.id));
    if (gone.has(collab.activeSessionId)) {
      collab.activeSessionId = null;
      collab.activeSession = null;
      collab.composerNewMode = true;
      collab.channel = 'team';
      renderAll();
    } else {
      renderSessionSelector();
      renderSessionHistory();
    }
  }

  async function deleteSession(id) {
    const s = collab.sessions.find(x => x.id === id);
    if (!s) return;
    const ok = await askConfirm({
      title: 'Delete session?',
      message: `"${short(s.title || s.objective, 80)}" will be removed with its chat, agent logs, file-change records and archives.`,
      detail: 'Files the agents changed in your workspace are not touched. This cannot be undone.',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      removeSessionsLocally([id]);
      notify('Session deleted.', 'ok');
    } catch (err) { reportErr(err); }
  }

  async function clearFinishedSessions() {
    const finished = collab.sessions.filter(s => !isSessionLive(s)).length;
    if (!finished) return;
    const ok = await askConfirm({
      title: 'Clear finished sessions?',
      message: `${finished} finished session${finished === 1 ? '' : 's'} will be deleted with their chat, logs and archives. Running sessions are kept.`,
      detail: 'Shared Brain memories and workspace files are not touched.',
      confirmLabel: 'Clear',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      const res = await api('/api/sessions?scope=finished', { method: 'DELETE' });
      removeSessionsLocally(res.ids || []);
      notify(`Cleared ${res.deleted} session${res.deleted === 1 ? '' : 's'}${res.kept ? `, kept ${res.kept} running` : ''}.`, 'ok');
    } catch (err) { reportErr(err); }
  }

  async function commitRename(id, value) {
    collab.renamingSessionId = null;
    const s = collab.sessions.find(x => x.id === id);
    const title = String(value || '').trim();
    if (!s || !title || title === (s.title || '')) { renderSessionHistory(); return; }
    try {
      const updated = await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ title }) });
      Object.assign(s, updated);
      if (collab.activeSession?.id === id) collab.activeSession.title = updated.title;
      renderSessionSelector();
    } catch (err) { reportErr(err); }
    renderSessionHistory();
  }

  function renderHeaderControls() {
    const s = collab.activeSession;
    const statusEl = $('collabSessionStatus');
    const progText = $('collabProgressText');
    const progFill = $('collabProgressFill');
    const wsBadge = $('collabWorkspaceDisplay');

    const steps = Array.isArray(s?.plan?.steps) ? s.plan.steps : [];
    const doneCount = steps.filter(st => ['completed', 'failed', 'cancelled', 'skipped'].includes(st.status)).length;
    const pct = steps.length ? Math.round((doneCount / steps.length) * 100) : 0;

    if (statusEl) statusEl.innerHTML = s ? statusBadge(s.status) : '<span class="badge badge-live">READY</span>';
    if (progText) progText.textContent = s ? `${doneCount}/${steps.length} steps (${pct}%)` : 'Submit a task to start';
    if (progFill) progFill.style.width = `${s ? pct : 0}%`;
    if (wsBadge) wsBadge.textContent = short(s?.workspace || getState().settings?.workspaceRoot || '-', 54);

    const isRunning = s && ['running', 'planning'].includes(s.status);
    const isPaused = s && (s.paused || s.status === 'paused');
    const isAwaiting = s && s.status === 'awaiting_approval';

    const pauseBtn = $('collabPauseBtn');
    const resumeBtn = $('collabResumeBtn');
    const stopBtn = $('collabStopBtn');
    const approveBtn = $('collabApproveBtn');
    const redirectBtn = $('collabRedirectToggleBtn');
    const compactBtn = $('collabCompactBtn');

    if (pauseBtn) pauseBtn.hidden = !(isRunning && !isPaused);
    if (resumeBtn) resumeBtn.hidden = !isPaused;
    if (approveBtn) approveBtn.hidden = !isAwaiting;
    // Follow-up and direct chat turns can run on a finished session too; let Stop reach them.
    const participantIds = new Set([...(s?.participants || []), ...((s?.runs || []).map(r => r.agent_id))]);
    const hasLiveRun = !!s && (
      (s.runs || []).some(r => r.status === 'running' || r.status === 'queued') ||
      (getState().agents || []).some(a => a.status === 'busy' && participantIds.has(a.id))
    );
    if (stopBtn) {
      stopBtn.disabled = !(isRunning || isPaused || isAwaiting || hasLiveRun);
      stopBtn.title = (isRunning || isPaused || isAwaiting) ? 'Stop this session' : (hasLiveRun ? 'Stop the agent turn running in this session' : 'Nothing running');
    }
    if (redirectBtn) redirectBtn.disabled = !s;
    if (compactBtn) compactBtn.disabled = !s || !(s.messages?.length);

    // Live Context Token Meter (auto-rollover at 400k tokens)
    const meter = $('collabTokenMeter');
    const tokText = $('collabTokenText');
    const tokFill = $('collabTokenFill');
    const limit = Number(s?.contextUsage?.limit || getState().settings?.contextTokenLimit || 400000);
    const msgs = s?.messages || [];
    const tokens = s?.contextUsage?.tokens ?? msgs.reduce((acc, m) => acc + Math.ceil(String(m.content || '').length / 4) + 12, 0);
    const tokPct = Math.min(100, Math.round((tokens / Math.max(1, limit)) * 100));
    const fmtK = (n) => n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
    if (tokText) tokText.textContent = `${fmtK(tokens)} / ${fmtK(limit)} tok`;
    if (tokFill) tokFill.style.width = `${s ? tokPct : 0}%`;
    if (meter) {
      meter.classList.toggle('is-warn', tokPct >= 80 && tokPct < 95);
      meter.classList.toggle('is-crit', tokPct >= 95);
    }

    // Update redirect target selector
    const redirTarget = $('collabRedirectTarget');
    if (redirTarget) {
      const cur = redirTarget.value;
      const agents = getState().agents || [];
      redirTarget.innerHTML = `<option value="">Entire Team (via CEO T3)</option>` +
        agents.map(a => `<option value="${esc(a.id)}">@${esc(a.id)} (${esc(a.name)})</option>`).join('');
      redirTarget.value = cur;
    }
  }

  function renderTeamRail() {
    const el = $('collabTeamRoster');
    if (!el) return;
    const agents = getState().agents || [];
    const teamUnread = collab.unreadByChannel.get('team') || 0;

    const items = [];
    items.push(`
      <button type="button" class="channel-item ${collab.channel === 'team' ? 'active' : ''}" data-collab-channel="team">
        <div class="channel-avatar" style="background:var(--accent);color:var(--accent-ink)">#</div>
        <div class="channel-body">
          <div class="channel-row">
            <span class="channel-name">Team Chat</span>
            ${teamUnread ? `<span class="unread-pill">${teamUnread}</span>` : '<span class="channel-tag">GLOBAL</span>'}
          </div>
          <div class="channel-sub">CEO T3 + all agents & clones</div>
        </div>
      </button>
    `);

    for (const a of agents) {
      const ch = `agent:${a.id}`;
      const unread = collab.unreadByChannel.get(ch) || 0;
      const isBusy = a.status === 'busy';
      const dotCls = a.status === 'offline' ? 'dot-bad' : (isBusy ? 'dot-busy' : 'dot-ok');
      const liveSnippet = collab.liveStreamSnippets.get(a.id)?.text;
      const subText = isBusy
        ? (a.current_task || short(liveSnippet || 'Working...', 38))
        : (a.status === 'offline' ? 'CLI not detected' : `${a.type === 'clone' ? 'shadow clone' : 'ready'} · ${a.status}`);

      items.push(`
        <div class="channel-wrap ${collab.channel === ch ? 'active' : ''}">
          <button type="button" class="channel-item ${collab.channel === ch ? 'active' : ''}" data-collab-channel="${esc(ch)}">
            <div class="channel-avatar" style="background:${agentColor(a.id)};color:#fff">${esc(a.name.slice(0, 2).toUpperCase())}</div>
            <div class="channel-body">
              <div class="channel-row">
                <span class="channel-name"><span class="dot ${dotCls}"></span> ${esc(a.name)}</span>
                ${unread ? `<span class="unread-pill">${unread}</span>` : (a.type === 'clone' ? '<span class="channel-tag clone">CLONE</span>' : '')}
              </div>
              <div class="channel-sub">${esc(short(subText, 44))}</div>
              ${isBusy ? `<div class="mini-progress"><div class="mini-progress-fill" style="width:${Math.max(8, a.progress || 15)}%"></div></div>` : ''}
            </div>
          </button>
          ${isBusy ? `<button type="button" class="channel-stop-btn" title="Stop ${esc(a.name)}" data-collab-stop-agent="${esc(a.id)}">■</button>` : ''}
        </div>
      `);
    }

    el.innerHTML = items.join('');

    // Populate composer agent chips
    const chips = $('collabAgentChips');
    if (chips && !chips.dataset.bound) {
      renderComposerAgentChips();
    }
  }

  function renderComposerAgentChips() {
    const chips = $('collabAgentChips');
    if (!chips) return;
    chips.dataset.bound = '1';
    const prevChecked = new Set([...chips.querySelectorAll('input:checked')].map(i => i.value));
    const originals = (getState().agents || []).filter(a => a.type === 'original');
    chips.innerHTML = originals.map(a => `
      <label class="agent-chip ${a.status === 'offline' ? 'offline' : ''}">
        <input type="checkbox" name="collabAgent" value="${esc(a.id)}" ${prevChecked.has(a.id) ? 'checked' : ''} />
        <span class="dot ${a.status === 'offline' ? 'dot-bad' : 'dot-ok'}"></span>
        <span>${esc(a.name)}</span>
      </label>
    `).join('');
  }

  function renderChatStream() {
    const header = $('collabChannelTitle');
    const sub = $('collabChannelSub');
    const backBtn = $('collabBackTeamBtn');
    const stream = $('collabMessages');
    const composerInput = $('collabComposerInput');
    const submitBtn = $('collabComposerSubmit');

    if (collab.channel === 'team') {
      if (header) header.textContent = '# Team Chat';
      if (sub) sub.textContent = collab.activeSession && !collab.composerNewMode
        ? `Mission: ${short(collab.activeSession.objective, 90)}`
        : 'Submit a task to CEO T3 to launch real-time multi-agent collaboration.';
      if (backBtn) backBtn.hidden = true;
      if (composerInput) {
        composerInput.placeholder = collab.activeSession && !collab.composerNewMode
          ? 'Message team, redirect CEO T3, or @codex / @claude / @agy directly...'
          : 'Describe your task for CEO T3... (Enter to launch, Shift+Enter for newline)';
      }
      if (submitBtn) submitBtn.textContent = (collab.activeSession && !collab.composerNewMode) ? 'Send' : 'Launch Team';
    } else {
      const aid = collab.channel.slice('agent:'.length);
      if (header) header.textContent = `@${aid} — ${agentLabel(aid)}`;
      if (sub) sub.textContent = `Direct individual conversation with ${agentLabel(aid)} (shared second brain active)`;
      if (backBtn) backBtn.hidden = false;
      if (composerInput) composerInput.placeholder = `Send a direct instruction or question to ${agentLabel(aid)}...`;
      if (submitBtn) submitBtn.textContent = `Send to ${agentLabel(aid)}`;
    }

    if (!stream) return;

    if (!collab.activeSession || collab.composerNewMode) {
      stream.innerHTML = `
        <div class="collab-welcome">
          <div class="welcome-badge">CEO T3 LIVE COLLABORATION WORKSPACE</div>
          <h3>One task. An entire live AI engineering team.</h3>
          <p>Submit a task below and CEO T3 will analyze it, recall Shared Second Brain knowledge, assign Codex, Claude Code, Antigravity, and shadow clones to audit, implement, cross-review, and test collaboratively in real time.</p>
          <div class="welcome-prompts">
            <button type="button" class="template-chip" data-collab-tpl="Audit this repository, identify concrete bugs or architecture gaps, implement safe fixes, run tests, and summarize the verified outcome.">Full Audit + Fix + Test</button>
            <button type="button" class="template-chip" data-collab-tpl="Analyze the codebase architecture in parallel across agents, document key modules and risks, and save reusable findings to Shared Brain.">Parallel Architecture Audit</button>
            <button type="button" class="template-chip" data-collab-tpl="Review recent changes, write unit tests for edge cases, verify test passes, and consolidate a release readiness report.">Cross-Review & QA Suite</button>
          </div>
        </div>`;
      renderLiveBanner();
      return;
    }

    const allMsgs = collab.activeSession.messages || [];
    // Older sessions stored each agent reply twice (#team plus an agent-channel copy): show it once.
    const seenRuns = new Set();
    let filtered = allMsgs.filter(m => {
      if (collab.channel === 'team') return (m.channel || 'team') === 'team';
      const aid = collab.channel.slice('agent:'.length);
      if (!(m.channel === collab.channel || m.from_agent_id === aid || m.to_agent_id === aid)) return false;
      const runKey = m.metadata?.runId ? `${m.metadata.runId}|${m.kind}|${m.content}` : null;
      if (runKey) { if (seenRuns.has(runKey)) return false; seenRuns.add(runKey); }
      return true;
    });

    if (collab.filterKind === 'plans') {
      filtered = filtered.filter(m => ['plan', 'decision', 'summary', 'assignment', 'control'].includes(m.kind));
    } else if (collab.filterKind === 'qa') {
      filtered = filtered.filter(m => ['question', 'answer', 'review', 'delegation'].includes(m.kind));
    } else if (collab.filterKind === 'findings') {
      filtered = filtered.filter(m => ['finding', 'conflict'].includes(m.kind));
    }

    const thinking = renderThinkingBubbles();
    if (!filtered.length && !thinking) {
      stream.innerHTML = '<div class="empty">No messages in this channel yet.</div>';
      renderLiveBanner();
      syncThinkingTicker();
      return;
    }

    const wasNearBottom = (stream.scrollHeight - stream.scrollTop - stream.clientHeight) < 120;
    stream.innerHTML = filtered.map(m => renderMessageBubble(m)).join('') + thinking;
    if (wasNearBottom) stream.scrollTop = stream.scrollHeight;
    renderLiveBanner();
    syncThinkingTicker();
  }

  function renderMessageBubble(m) {
    const from = m.from_agent_id || 'system';
    const to = m.to_agent_id;
    const isUser = from === 'user';
    const kind = m.kind || 'message';
    const kindLabel = KIND_LABELS[kind] || kind;
    const color = agentColor(from);
    const meta = m.metadata || {};

    const chips = [];
    if (meta.phase) chips.push(`<span class="msg-chip">${esc(meta.phase)}</span>`);
    if (meta.isolated) chips.push(`<span class="msg-chip chip-ok">isolated worktree</span>`);
    if (meta.changesCount > 0) chips.push(`<span class="msg-chip chip-accent" data-collab-open-tab="preview">${meta.changesCount} file change(s)</span>`);
    if (meta.runId) chips.push(`<button type="button" class="msg-chip-btn" data-collab-inspect-run="${esc(meta.runId)}" data-collab-inspect-agent="${esc(from)}">Terminal</button>`);
    if (Array.isArray(meta.testResults) && meta.testResults.length) {
      for (const tr of meta.testResults) {
        chips.push(`<span class="msg-chip ${tr.status === 'PASS' ? 'chip-ok' : 'chip-bad'}">TEST ${esc(tr.status)}</span>`);
      }
    }

    return `
      <div class="chat-msg kind-${esc(kind)} ${isUser ? 'from-user' : ''}">
        <div class="chat-msg-avatar" style="background:${color};color:#fff">${esc(agentLabel(from).slice(0, 2).toUpperCase())}</div>
        <div class="chat-msg-body">
          <div class="chat-msg-head">
            <span class="chat-msg-from">${esc(agentLabel(from))}</span>
            ${to ? `<span class="chat-msg-arrow">→</span><span class="chat-msg-to">${esc(agentLabel(to))}</span>` : ''}
            <span class="chat-kind-tag kind-tag-${esc(kind)}">${esc(kindLabel)}</span>
            <span class="chat-msg-time">${esc(fmtClock(m.created_at))}</span>
            ${Number.isFinite(meta.durationMs) ? `<span class="chat-msg-dur ${meta.durationMs >= 30000 ? 'slow' : ''}" title="Time the agent took to reply">${esc(fmtDuration(meta.durationMs))}</span>` : ''}
            <button type="button" class="msg-copy-btn" data-collab-copy-msg="${esc(m.id)}" title="Copy message">Copy</button>
          </div>
          <div class="chat-msg-content">${formatRichText(m.content)}</div>
          ${chips.length ? `<div class="chat-msg-foot">${chips.join('')}</div>` : ''}
        </div>
      </div>
    `;
  }

  // ---- "Thinking" bubbles: shown in the chat while an agent is working on a reply ----
  const THINKING_PHRASES = ['Thinking', 'Considering', 'Working on it', 'Composing a reply'];
  const THINKING_TAIL_CHARS = 600;

  function noteBusy(agent) {
    if (!agent?.id) return;
    if (agent.status === 'busy') {
      if (!collab.busySince.has(agent.id)) {
        const started = Date.parse(agent.updated_at || '') || Date.now();
        collab.busySince.set(agent.id, Math.min(started, Date.now()));
        collab.liveTails.delete(agent.id); // a new turn starts with an empty preview
      }
    } else {
      collab.busySince.delete(agent.id);
      collab.liveTails.delete(agent.id);
    }
  }

  // Agents working for what the user is looking at: this session's team, or the open direct channel.
  function thinkingAgents() {
    const s = collab.activeSession;
    if (!s || collab.composerNewMode) return [];
    const busy = (getState().agents || []).filter(a => a.status === 'busy');
    if (!busy.length) return [];
    if (collab.channel.startsWith('agent:')) {
      const aid = collab.channel.slice('agent:'.length);
      return busy.filter(a => a.id === aid);
    }
    const ids = new Set([
      ...(s.participants || []),
      ...((s.runs || []).filter(r => r.status === 'running' || r.status === 'queued').map(r => r.agent_id)),
      ...((s.plan?.steps || []).filter(st => st.status === 'running').map(st => st.agentId)),
    ]);
    for (const [aid, tail] of collab.liveTails) if (tail.sessionId === s.id) ids.add(aid);
    return busy.filter(a => ids.has(a.id) || ids.has(a.parent_id));
  }

  function fmtElapsed(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
  }

  function thinkingPhrase(agentId) {
    const since = collab.busySince.get(agentId) || Date.now();
    const idx = Math.floor((Date.now() - since) / 3000) % THINKING_PHRASES.length;
    return THINKING_PHRASES[idx];
  }

  function renderThinkingBubbles() {
    // Agent lists can also be replaced by a full refresh (no events), so settle start times here too.
    for (const a of getState().agents || []) noteBusy(a);
    return thinkingAgents().map(a => {
      const color = agentColor(a.id);
      const since = collab.busySince.get(a.id) || Date.now();
      const task = a.current_task ? short(a.current_task, 80) : '';
      const tail = collab.liveTails.get(a.id)?.text || '';
      const preview = tail ? tail.split('\n').filter(l => l.trim()).slice(-4).join('\n') : '';
      return `
        <div class="chat-msg kind-thinking" data-thinking-agent="${esc(a.id)}" role="status" aria-live="polite" aria-label="${esc(a.name)} is working on a reply">
          <div class="chat-msg-avatar thinking-avatar" style="background:${color};color:#111">${esc(String(a.name || a.id).slice(0, 2).toUpperCase())}</div>
          <div class="chat-msg-body">
            <div class="chat-msg-head">
              <span class="chat-msg-from">${esc(a.name)}</span>
              <span class="chat-kind-tag kind-tag-thinking">Thinking</span>
              <span class="chat-msg-time" data-thinking-elapsed>${esc(fmtElapsed(Date.now() - since))}</span>
            </div>
            <div class="thinking-line">
              <span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>
              <span class="thinking-phrase" data-thinking-phrase>${esc(thinkingPhrase(a.id))}…</span>
              ${task ? `<span class="thinking-task">${esc(task)}</span>` : ''}
            </div>
            ${preview ? `<pre class="thinking-preview">${esc(preview)}<span class="typing-caret" aria-hidden="true"></span></pre>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  // Refresh only the elapsed time and phrase once a second; the bubbles themselves are rebuilt by
  // renderChatStream when agents or output change.
  function syncThinkingTicker() {
    const active = document.querySelector('[data-thinking-agent]');
    if (active && !collab.thinkingTimer) {
      collab.thinkingTimer = setInterval(() => {
        const nodes = document.querySelectorAll('[data-thinking-agent]');
        if (!nodes.length) { clearInterval(collab.thinkingTimer); collab.thinkingTimer = null; return; }
        nodes.forEach(node => {
          const aid = node.dataset.thinkingAgent;
          const since = collab.busySince.get(aid) || Date.now();
          const el = node.querySelector('[data-thinking-elapsed]');
          if (el) el.textContent = fmtElapsed(Date.now() - since);
          const ph = node.querySelector('[data-thinking-phrase]');
          if (ph) ph.textContent = `${thinkingPhrase(aid)}…`;
        });
      }, 1000);
    } else if (!active && collab.thinkingTimer) {
      clearInterval(collab.thinkingTimer);
      collab.thinkingTimer = null;
    }
  }

  function renderLiveBanner() {
    const el = $('collabLiveBanner');
    if (!el) return;
    const busyAgents = (getState().agents || []).filter(a => a.status === 'busy');
    if (!busyAgents.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.hidden = false;
    el.innerHTML = `
      <span class="dot dot-busy"></span>
      <span class="live-banner-text">
        <strong>${busyAgents.map(a => esc(a.name)).join(', ')}</strong> working live
        ${(() => {
          const snip = collab.liveStreamSnippets.get(busyAgents[0].id)?.text;
          return snip ? ` — <code>${esc(short(snip.replace(/\s+/g, ' ').trim(), 75))}</code>` : '';
        })()}
      </span>
    `;
  }

  function renderRightPane() {
    document.querySelectorAll('[data-collab-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.collabTab === collab.rightTab);
    });
    document.querySelectorAll('.inspector-pane').forEach(p => {
      p.classList.toggle('active', p.id === `collab-pane-${collab.rightTab}`);
    });

    if (collab.rightTab === 'graph') renderTaskGraph();
    if (collab.rightTab === 'terminal') renderTerminal();
    if (collab.rightTab === 'preview') renderPreview();
    if (collab.rightTab === 'brain') renderSessionBrain();
  }

  function renderTaskGraph() {
    const el = $('collabTaskGraph');
    if (!el) return;
    const steps = collab.activeSession?.plan?.steps || [];
    if (!steps.length) {
      el.innerHTML = '<div class="empty">No active plan yet. Submit a task to visualize parallel agents and dependencies.</div>';
      return;
    }

    const phasesOrder = ['audit', 'implement', 'review', 'consolidate'];
    const grouped = new Map();
    for (const st of steps) {
      const ph = st.phase || (st.kind === 'consolidate' ? 'consolidate' : 'implement');
      if (!grouped.has(ph)) grouped.set(ph, []);
      grouped.get(ph).push(st);
    }

    const orderedPhases = [
      ...phasesOrder.filter(p => grouped.has(p)),
      ...[...grouped.keys()].filter(p => !phasesOrder.includes(p)),
    ];

    const phaseTitles = {
      audit: '1. Audit & Discovery',
      implement: '2. Parallel Implementation',
      review: '3. Cross-Review & Testing',
      consolidate: '4. CEO T3 Consolidation',
    };

    el.innerHTML = orderedPhases.map((ph, idx) => {
      const list = grouped.get(ph) || [];
      return `
        <div class="graph-phase">
          <div class="graph-phase-head">
            <span class="graph-phase-title">${esc(phaseTitles[ph] || ph)}</span>
            <span class="graph-phase-count">${list.filter(s => s.status === 'completed').length}/${list.length}</span>
          </div>
          <div class="graph-nodes ${list.length > 1 ? 'parallel' : ''}">
            ${list.map(st => {
              const runId = st.result?.runId;
              const pct = st.status === 'completed' ? 100 : (st.status === 'running' ? Math.max(20, st.progress || 35) : 0);
              return `
                <div class="graph-node st-${esc(st.status || 'pending')}">
                  <div class="graph-node-top">
                    <span class="graph-agent-tag" style="border-color:${agentColor(st.agentId)}">
                      <span class="dot" style="background:${agentColor(st.agentId)}"></span>
                      ${esc(agentLabel(st.agentId))}
                    </span>
                    ${statusBadge(st.status || 'pending')}
                  </div>
                  <div class="graph-node-title">${esc(st.title || st.kind)}</div>
                  <div class="graph-node-meta">
                    <span>${esc(st.role || st.kind)}</span>
                    ${st.isolate ? '<span>isolated</span>' : ''}
                    ${st.dependsOn?.length ? `<span>deps: ${st.dependsOn.length}</span>` : ''}
                    ${st.result?.changesCount ? `<span>${st.result.changesCount} file(s)</span>` : ''}
                  </div>
                  <div class="mini-progress"><div class="mini-progress-fill" style="width:${pct}%"></div></div>
                  ${runId ? `<div class="graph-node-actions"><button type="button" class="link-btn" data-collab-inspect-run="${esc(runId)}" data-collab-inspect-agent="${esc(st.agentId)}">Inspect output</button></div>` : ''}
                </div>
              `;
            }).join('')}
          </div>
          ${idx < orderedPhases.length - 1 ? '<div class="graph-connector">↓</div>' : ''}
        </div>
      `;
    }).join('');
  }

  /** Clear the Terminal view for a new ask; real CLI output from the new run still streams in. */
  function clearTerminal() {
    const logs = collab.activeSession?.logs || [];
    for (const l of logs) {
      if (l.id) collab.terminalHiddenLogIds.add(l.id);
      if (l.run_id) collab.terminalHiddenRunIds.add(l.run_id);
    }
    if (collab.terminalHiddenLogIds.size > 5000) {
      collab.terminalHiddenLogIds = new Set([...collab.terminalHiddenLogIds].slice(-5000));
      collab.terminalHiddenRunIds = new Set([...collab.terminalHiddenRunIds].slice(-5000));
    }
    if (collab.activeSession) collab.activeSession.logs = [];
    if (collab.rightTab === 'terminal' && collab.open) scheduleRender(renderTerminal);
  }

  function renderTerminal() {
    const out = $('collabTerminalOut');
    const filterSel = $('collabTerminalAgentFilter');
    if (!out) return;

    // Terminal shows only real CLI stdout/stderr — never T3's own [spawned ...] system lines.
    const logs = (collab.activeSession?.logs || []).filter(l =>
      !collab.terminalHiddenLogIds.has(l.id) && !collab.terminalHiddenRunIds.has(l.run_id) &&
      (l.stream === 'stdout' || l.stream === 'stderr' || !l.stream));
    if (filterSel) {
      const agentsInLogs = [...new Set(logs.map(l => l.agent_id).filter(Boolean))];
      const cur = collab.terminalAgentFilter;
      filterSel.innerHTML = `<option value="all">All Agents (${logs.length})</option>` +
        agentsInLogs.map(aid => `<option value="${esc(aid)}">${esc(agentLabel(aid))}</option>`).join('');
      filterSel.value = agentsInLogs.includes(cur) ? cur : 'all';
    }

    const visible = collab.terminalAgentFilter === 'all'
      ? logs
      : logs.filter(l => l.agent_id === collab.terminalAgentFilter);

    if (!visible.length) {
      out.innerHTML = '<div class="term-empty">Waiting for real CLI process output...</div>';
      return;
    }

    out.innerHTML = visible.slice(-400).map(l => `
      <div class="term-line stream-${esc(l.stream || 'stdout')}">
        <span class="term-meta">[${esc(fmtClock(l.created_at))}] <strong style="color:${agentColor(l.agent_id)}">${esc(l.agent_id || 'sys')}</strong></span>
        <span class="term-chunk">${esc(l.chunk)}</span>
      </div>
    `).join('');

    if (collab.terminalAutoScroll) out.scrollTop = out.scrollHeight;
  }

  function renderUnifiedDiff(diffText) {
    if (!diffText) return '<div class="empty-mini">No diff text available.</div>';
    return `<pre class="diff-view">${String(diffText).split(/\r?\n/).map(line => {
      let cls = 'diff-ctx';
      if (line.startsWith('+++') || line.startsWith('---')) cls = 'diff-hdr';
      else if (line.startsWith('@@')) cls = 'diff-hunk';
      else if (line.startsWith('+')) cls = 'diff-add';
      else if (line.startsWith('-')) cls = 'diff-del';
      return `<span class="${cls}">${esc(line)}</span>`;
    }).join('\n')}</pre>`;
  }

  function renderPreview() {
    const listEl = $('collabChangesList');
    const detailEl = $('collabChangeDetail');
    const testsEl = $('collabTestSummary');
    if (!listEl || !detailEl) return;

    const changes = collab.activeSession?.changes || [];
    const msgs = collab.activeSession?.messages || [];
    const testBadges = [];
    for (const m of msgs) {
      if (Array.isArray(m.metadata?.testResults)) {
        for (const t of m.metadata.testResults) {
          testBadges.push({ agent: m.from_agent_id, ...t });
        }
      }
    }

    if (testsEl) {
      testsEl.innerHTML = testBadges.length
        ? `<div class="test-verdict-list">${testBadges.map(t => `<div class="test-verdict st-${esc(t.status.toLowerCase())}"><strong>[${esc(t.status)}]</strong> ${esc(agentLabel(t.agent))}: ${esc(t.summary)}</div>`).join('')}</div>`
        : '<div class="empty-mini">No test verdicts reported yet.</div>';
    }

    if (!changes.length) {
      listEl.innerHTML = '<div class="empty-mini">No workspace file modifications detected yet.</div>';
      detailEl.innerHTML = '<div class="empty-mini">File diffs and live code/HTML previews appear here as agents edit files.</div>';
      return;
    }

    if (!collab.selectedChangeId || !changes.some(c => c.id === collab.selectedChangeId)) {
      collab.selectedChangeId = changes[0].id;
    }

    listEl.innerHTML = changes.map(c => `
      <button type="button" class="change-item ${c.id === collab.selectedChangeId ? 'active' : ''}" data-collab-change="${esc(c.id)}">
        <span class="chg-type chg-${esc(c.change_type)}">${esc(c.change_type.slice(0, 3).toUpperCase())}</span>
        <span class="chg-path">${esc(c.file_path)}</span>
        <span class="chg-agent">${esc(c.agent_id || '')}</span>
      </button>
    `).join('');

    const sel = changes.find(c => c.id === collab.selectedChangeId);
    if (!sel) return;

    const isHtml = /\.html?$/i.test(sel.file_path || '');
    const modeButtons = `
      <div class="preview-toolbar">
        <span class="preview-file-name">${esc(sel.file_path)}</span>
        <div class="preview-mode-btns">
          <button type="button" class="btn btn-ghost btn-sm ${collab.previewMode === 'diff' ? 'active-pill' : ''}" data-collab-preview-mode="diff">Diff</button>
          <button type="button" class="btn btn-ghost btn-sm ${collab.previewMode === 'code' ? 'active-pill' : ''}" data-collab-preview-mode="code">File Content</button>
          ${isHtml ? `<button type="button" class="btn btn-ghost btn-sm ${collab.previewMode === 'render' ? 'active-pill' : ''}" data-collab-preview-mode="render">Live HTML</button>` : ''}
        </div>
      </div>
    `;

    if (collab.previewMode === 'render' && isHtml && sel.preview_text) {
      detailEl.innerHTML = `${modeButtons}<iframe class="preview-iframe" sandbox="allow-scripts" srcdoc="${esc(sel.preview_text)}"></iframe>`;
    } else if (collab.previewMode === 'code') {
      detailEl.innerHTML = `${modeButtons}<pre class="pre preview-code">${esc(sel.preview_text || '(File deleted or binary)')}</pre>`;
    } else {
      detailEl.innerHTML = `${modeButtons}${renderUnifiedDiff(sel.diff_text)}`;
    }
  }

  function renderSessionBrain() {
    const el = $('collabBrainList');
    if (!el) return;
    const recalled = collab.activeSession?.memories || [];
    const recentGlobal = (getState().memories || []).slice(0, 12);
    const seen = new Set();
    const combined = [];
    for (const m of [...recalled, ...recentGlobal]) {
      if (!m || seen.has(m.id)) continue;
      seen.add(m.id);
      combined.push({ ...m, _recalled: recalled.some(r => r.id === m.id) });
    }
    if (!combined.length) {
      el.innerHTML = '<div class="empty-mini">No shared memories yet. Findings and decisions from agents are automatically stored here.</div>';
      return;
    }
    el.innerHTML = combined.map(m => `
      <div class="brain-mini-card">
        <div class="brain-mini-top">
          <span class="brain-mini-title">${esc(m.title)}</span>
          <span class="memory-cat">${esc(m.category)}</span>
        </div>
        <div class="brain-mini-body">${esc(short(m.content, 240))}</div>
        <div class="brain-mini-meta">
          ${m._recalled ? '<span class="msg-chip chip-accent">recalled</span>' : ''}
          <span>source: ${esc(m.source_type)}:${esc(m.source_id || 'system')}</span>
        </div>
      </div>
    `).join('');
  }

  function renderAll() {
    renderSessionSelector();
    renderSessionHistory();
    renderHeaderControls();
    renderTeamRail();
    renderChatStream();
    renderRightPane();
  }

  // Handle real-time WebSocket / SSE events incrementally (zero full-page flicker!)
  function handleLiveEvent(evt) {
    if (!evt || !evt.event) return;
    const { event, payload } = evt;

    if (event === 'agent:update' && payload) {
      const agents = getState().agents || [];
      if (payload.removed) {
        const idx = agents.findIndex(a => a.id === payload.id);
        if (idx >= 0) agents.splice(idx, 1);
      } else if (payload.id) {
        const idx = agents.findIndex(a => a.id === payload.id);
        if (idx >= 0) agents[idx] = { ...agents[idx], ...payload };
        else agents.push(payload);
        noteBusy(agents.find(a => a.id === payload.id));
      }
      renderTeamRail();
      renderComposerAgentChips();
      renderLiveBanner();
      scheduleRender(renderChatStream); // show / hide the agent's thinking bubble
      emitIndicators();
      return;
    }

    if (event === 'session:deleted' && payload) {
      removeSessionsLocally(payload.ids || [payload.id]);
      return;
    }

    if (event === 'session:update' && payload) {
      const idx = collab.sessions.findIndex(s => s.id === payload.id);
      if (idx >= 0) collab.sessions[idx] = { ...collab.sessions[idx], ...payload };
      else collab.sessions.unshift(payload);

      if (collab.activeSessionId === payload.id && collab.activeSession) {
        collab.activeSession = { ...collab.activeSession, ...payload };
        renderHeaderControls();
        renderTaskGraph();
      }
      renderSessionSelector();
      renderSessionHistory();
      return;
    }

    if (event === 'step:update' && payload) {
      if (collab.activeSession && collab.activeSessionId === payload.sessionId) {
        const steps = collab.activeSession.plan?.steps || [];
        const idx = steps.findIndex(s => s.id === payload.step?.id);
        if (idx >= 0) steps[idx] = payload.step;
        renderHeaderControls();
        renderTaskGraph();
      }
      return;
    }

    if (event === 'collab:message' && payload) {
      if (collab.activeSession && collab.activeSessionId === payload.session_id) {
        if (!collab.activeSession.messages) collab.activeSession.messages = [];
        if (!collab.activeSession.messages.some(m => m.id === payload.id)) {
          collab.activeSession.messages.push(payload);
          if (collab.activeSession.contextUsage) collab.activeSession.contextUsage.tokens = undefined;
          scheduleRender(renderHeaderControls);
          if (!collab.open && payload.from_agent_id !== 'user' && NOTIFY_KINDS.has(payload.kind)) {
            collab.unreadWhileClosed++;
            emitIndicators();
          }
        }
        const ch = payload.channel || 'team';
        if (ch !== collab.channel) {
          collab.unreadByChannel.set(ch, (collab.unreadByChannel.get(ch) || 0) + 1);
          renderTeamRail();
        } else {
          scheduleRender(renderChatStream);
        }
        if (collab.rightTab === 'preview' && payload.metadata?.testResults?.length) scheduleRender(renderPreview);
      }
      return;
    }

    if (event === 'run:output' && payload) {
      // Only agent output feeds the banner and thinking preview; T3's own [spawned ...] lines do not.
      if (payload.agent_id && payload.chunk && payload.stream !== 'system') {
        collab.liveStreamSnippets.set(payload.agent_id, { text: payload.chunk, updatedAt: Date.now() });
        scheduleRender(renderLiveBanner);
        {
          const prev = collab.liveTails.get(payload.agent_id)?.text || '';
          const text = (prev + payload.chunk).slice(-THINKING_TAIL_CHARS);
          collab.liveTails.set(payload.agent_id, { text, sessionId: payload.session_id || null, updatedAt: Date.now() });
          if (document.querySelector(`[data-thinking-agent="${CSS.escape(payload.agent_id)}"]`) || collab.activeSessionId === payload.session_id) {
            scheduleRender(renderChatStream);
          }
        }
      }
      if (collab.activeSession && collab.activeSessionId === payload.session_id && !collab.terminalHiddenRunIds.has(payload.run_id)) {
        if (!collab.activeSession.logs) collab.activeSession.logs = [];
        collab.activeSession.logs.push(payload);
        if (collab.activeSession.logs.length > 1500) collab.activeSession.logs.shift();
        if (collab.rightTab === 'terminal' && collab.open) scheduleRender(renderTerminal);
      }
      return;
    }

    if (event === 'workspace:change' && payload) {
      if (collab.activeSession && collab.activeSessionId === payload.session_id) {
        if (!collab.activeSession.changes) collab.activeSession.changes = [];
        collab.activeSession.changes.unshift(payload);
        if (collab.rightTab === 'preview') scheduleRender(renderPreview);
      }
      return;
    }

    if (event === 'context:compacted' && payload) {
      if (collab.activeSessionId === payload.sessionId) {
        loadActiveSession(payload.sessionId);
      }
      notify(`Context archived (${(payload.clearedTokens || 0).toLocaleString()} tok → Archive Port) & cleared with Continuity Brief.`, 'ok');
      onGlobalRefresh?.({ event: 'memory:created' });
      return;
    }

    if (event === 'memory:created' && payload?.memory) {
      const mems = getState().memories || [];
      if (!mems.some(m => m.id === payload.memory.id)) mems.unshift(payload.memory);
      if (collab.rightTab === 'brain') renderSessionBrain();
    }
  }

  async function resyncAfterReconnect() {
    onGlobalRefresh?.({ event: 'resync' });
    const composing = collab.composerNewMode; // don't throw away a new mission being drafted
    try {
      await loadSessions(false);
    } catch {}
    if (composing && !collab.composerNewMode) { collab.composerNewMode = true; renderAll(); }
  }

  function connectWebSocket(onStatusChange) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}/ws`;
    let retryTimer = null;
    let retryDelay = 1000;
    let everConnected = false;

    function open() {
      try {
        const ws = new WebSocket(wsUrl);
        collab.ws = ws;
        ws.onopen = () => {
          retryDelay = 1000;
          collab.wsConnected = true;
          onStatusChange?.('ws', true);
          // Events sent while we were disconnected (e.g. a server restart) are lost: resync everything.
          if (everConnected) resyncAfterReconnect();
          everConnected = true;
        };
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data);
            if (parsed.event === 'hello' || parsed.event === 'pong') return;
            handleLiveEvent(parsed);
            if (['task:update', 'session:update', 'session:deleted', 'agent:update', 'memory:created'].includes(parsed.event)) {
              onGlobalRefresh?.(parsed);
            }
          } catch {}
        };
        ws.onclose = () => {
          collab.wsConnected = false;
          onStatusChange?.('ws', false);
          clearTimeout(retryTimer);
          retryTimer = setTimeout(open, retryDelay);
          retryDelay = Math.min(15000, retryDelay * 2); // back off while the server is down
        };
        ws.onerror = () => {
          try { ws.close(); } catch {}
        };
      } catch {
        collab.wsConnected = false;
        onStatusChange?.('ws', false);
      }
    }
    open();
  }

  function bindEvents() {
    $('collabSessionSelect')?.addEventListener('change', async (e) => {
      const val = e.target.value;
      if (!val) {
        collab.composerNewMode = true;
        collab.channel = 'team';
        renderAll();
        $('collabComposerInput')?.focus();
      } else {
        collab.composerNewMode = false;
        await loadActiveSession(val);
      }
    });

    $('collabSessionSearch')?.addEventListener('input', (e) => {
      collab.sessionQuery = e.target.value || '';
      renderSessionHistory();
    });
    $('collabClearSessionsBtn')?.addEventListener('click', () => clearFinishedSessions());

    const historyEl = $('collabHistoryList');
    historyEl?.addEventListener('keydown', async (e) => {
      const input = e.target.closest?.('[data-collab-rename-input]');
      if (input) {
        if (e.key === 'Enter') { e.preventDefault(); await commitRename(input.dataset.collabRenameInput, input.value); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); collab.renamingSessionId = null; renderSessionHistory(); }
        return;
      }
      const row = e.target.closest?.('[data-collab-session]');
      if (row && e.target === row) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); collab.composerNewMode = false; await loadActiveSession(row.dataset.collabSession); }
        else if (e.key === 'Delete') { e.preventDefault(); if (!isSessionLive(collab.sessions.find(x => x.id === row.dataset.collabSession))) await deleteSession(row.dataset.collabSession); }
        else if (e.key === 'F2') { e.preventDefault(); collab.renamingSessionId = row.dataset.collabSession; renderSessionHistory(); }
      }
    });
    historyEl?.addEventListener('focusout', (e) => {
      const input = e.target.closest?.('[data-collab-rename-input]');
      if (input && collab.renamingSessionId === input.dataset.collabRenameInput) commitRename(input.dataset.collabRenameInput, input.value);
    });

    $('collabNewSessionBtn')?.addEventListener('click', () => {
      collab.composerNewMode = true;
      collab.channel = 'team';
      renderAll();
      $('collabComposerInput')?.focus();
    });

    $('collabBackTeamBtn')?.addEventListener('click', () => {
      collab.channel = 'team';
      collab.unreadByChannel.set('team', 0);
      renderTeamRail();
      renderChatStream();
    });

    $('collabPauseBtn')?.addEventListener('click', async () => {
      if (!collab.activeSessionId) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/pause`, { method: 'POST', body: '{}' });
        notify('Session paused.', 'info');
      } catch (err) { reportErr(err); }
    });

    $('collabResumeBtn')?.addEventListener('click', async () => {
      if (!collab.activeSessionId) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/resume`, { method: 'POST', body: '{}' });
        notify('Session resumed.', 'ok');
      } catch (err) { reportErr(err); }
    });

    $('collabStopBtn')?.addEventListener('click', async () => {
      if (!collab.activeSessionId) return;
      const ok = await askConfirm({
        title: 'Stop Active Session',
        message: 'Terminate all running agents in this live session immediately?',
        detail: short(collab.activeSession?.objective || collab.activeSessionId, 180),
        confirmLabel: 'Stop Session',
        tone: 'danger',
      });
      if (!ok) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/stop`, { method: 'POST', body: JSON.stringify({ reason: 'Stopped by user from Live Workspace' }) });
        notify('Stop requested for active session.', 'warn');
      } catch (err) { reportErr(err); }
    });

    $('collabApproveBtn')?.addEventListener('click', async () => {
      if (!collab.activeSessionId) return;
      const ok = await askConfirm({
        title: 'Approve & Launch Team',
        message: 'Approve this plan and let the assigned agents execute in the workspace?',
        detail: short(collab.activeSession?.objective || collab.activeSessionId, 200),
        confirmLabel: 'Approve & Run',
        tone: 'approve',
      });
      if (!ok) return;
      try {
        await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/approve`, { method: 'POST', body: '{}' });
        notify('Session approved and running.', 'ok');
      } catch (err) { reportErr(err); }
    });

    $('collabRedirectToggleBtn')?.addEventListener('click', () => {
      const bar = $('collabRedirectBar');
      if (!bar) return;
      bar.hidden = !bar.hidden;
      if (!bar.hidden) $('collabRedirectInput')?.focus();
    });

    $('collabOptionsToggle')?.addEventListener('click', (e) => {
      const extra = $('collabExtraOptions');
      if (!extra) return;
      extra.hidden = !extra.hidden;
      e.currentTarget.setAttribute('aria-expanded', String(!extra.hidden));
    });

    $('collabRedirectForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!collab.activeSessionId) return;
      const instruction = $('collabRedirectInput').value.trim();
      if (!instruction) return;
      const targetAgentId = $('collabRedirectTarget').value || null;
      try {
        await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/redirect`, {
          method: 'POST',
          body: JSON.stringify({ instruction, targetAgentId }),
        });
        $('collabRedirectInput').value = '';
        $('collabRedirectBar').hidden = true;
        notify('Redirect instruction applied.', 'ok');
      } catch (err) { reportErr(err); }
    });

    $('collabCompactBtn')?.addEventListener('click', async () => {
      if (!collab.activeSessionId) return;
      try {
        const res = await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/compact`, {
          method: 'POST',
          body: JSON.stringify({ force: true, reason: 'manual_compact' }),
        });
        if (res.compacted) {
          await loadActiveSession(collab.activeSessionId);
          notify(`Archived ${res.clearedMessages} msg(s) (${res.clearedTokens.toLocaleString()} tok) to Archive Port & refreshed context.`, 'ok');
        } else {
          notify('No context messages to compact.', 'info');
        }
      } catch (err) { reportErr(err); }
    });

    $('collabQuickCloneBtn')?.addEventListener('click', async () => {
      try {
        const originals = (getState().agents || []).filter(a => a.type === 'original' && a.status !== 'offline');
        const parent = originals[0]?.id || 'codex';
        const c = await api('/api/clones', { method: 'POST', body: JSON.stringify({ parentId: parent }) });
        notify(`Spawned shadow clone ${c.name}.`, 'ok');
        onGlobalRefresh?.({ event: 'agent:update' });
      } catch (err) { reportErr(err); }
    });

    $('collabTerminalAgentFilter')?.addEventListener('change', (e) => {
      collab.terminalAgentFilter = e.target.value;
      renderTerminal();
    });

    $('collabTerminalAutoScroll')?.addEventListener('change', (e) => {
      collab.terminalAutoScroll = e.target.checked;
    });

    $('collabQuickBrainForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = $('collabQuickBrainTitle').value.trim();
      const content = $('collabQuickBrainContent').value.trim();
      if (!title || !content) return;
      try {
        await api('/api/memories', {
          method: 'POST',
          body: JSON.stringify({ title, content, category: 'decisions', tags: ['live-chat'] }),
        });
        $('collabQuickBrainTitle').value = '';
        $('collabQuickBrainContent').value = '';
        notify('Saved to Shared Brain.', 'ok');
        renderSessionBrain();
      } catch (err) { reportErr(err); }
    });

    // Main composer submit
    $('collabComposerForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideCmdPalette();
      const input = $('collabComposerInput');
      const text = input.value.trim();
      if (!text) return;

      const submitBtn = $('collabComposerSubmit');
      if (submitBtn) submitBtn.disabled = true;
      try {
        // Handle slash control commands (/help, /status, /pause, /stop, /compact, /clone, /test, /remember, /model...)
        if (text.startsWith('/')) {
          if (collab.activeSession && !collab.composerNewMode) {
            const res = await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/messages`, {
              method: 'POST',
              body: JSON.stringify({ channel: collab.channel, content: text }),
            });
            if (res?.data?.theme) onTheme?.(res.data.theme);
            input.value = '';
          } else if (/^\/clear\s*$/i.test(text)) {
            // Nothing to archive without an open session: clear the composer and last result.
            input.value = '';
            hideCmdResult();
            notify('Cleared.', 'ok');
          } else {
            let res;
            try {
              res = await api('/api/commands', {
                method: 'POST',
                body: JSON.stringify({ command: text, sessionId: collab.activeSessionId || null, channel: collab.channel }),
              });
            } catch (err) {
              // The API answers failed commands with HTTP 400 plus the command's own message.
              const body = err?.body || err?.data;
              if (body?.handled) res = body;
              else throw err;
            }
            if (res?.data?.theme) onTheme?.(res.data.theme);
            input.value = '';
            showCmdResult(res);
            onGlobalRefresh?.({ event: 'agent:update' });
          }
          return;
        }

        // A new ask starts a fresh Terminal view; previous command output stays hidden.
        clearTerminal();

        if (!collab.activeSession || collab.composerNewMode) {
          const isDirectChannel = collab.channel.startsWith('agent:');
          const directAgentId = isDirectChannel ? collab.channel.slice('agent:'.length) : null;
          const mode = directAgentId ? 'single' : ($('collabModeSelect')?.value || 'collaborative');
          const cloneCount = directAgentId ? 0 : Number($('collabCloneCount')?.value || 0);
          const requireApproval = !!$('collabRequireApproval')?.checked;
          const workspace = $('collabWorkspaceInput')?.value.trim() || undefined;
          const checkedAgents = [...document.querySelectorAll('input[name="collabAgent"]:checked')].map(i => i.value);
          const agentIds = directAgentId ? [directAgentId] : (checkedAgents.length ? checkedAgents : undefined);

          const res = await api('/api/sessions', {
            method: 'POST',
            body: JSON.stringify({
              objective: text,
              mode,
              agentIds,
              cloneCount,
              requireApproval,
              workspace,
              autoRun: true,
            }),
          });
          input.value = '';
          collab.composerNewMode = false;
          collab.channel = directAgentId ? `agent:${directAgentId}` : 'team';
          if (res?.session?.id) {
            collab.activeSessionId = res.session.id;
            await loadSessions(false);
            await loadActiveSession(res.session.id);
          }
          notify('Mission launched.', 'ok');
        } else {
          await api(`/api/sessions/${encodeURIComponent(collab.activeSessionId)}/messages`, {
            method: 'POST',
            body: JSON.stringify({
              channel: collab.channel,
              content: text,
            }),
          });
          input.value = '';
        }
      } catch (err) {
        reportErr(err);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
        syncComposerClear();
      }
    });

    // Slash command palette helpers
    // Ranks commands for the typed token: name prefix first, then name substring, then description.
    function getFilteredCommands(val) {
      if (!val.startsWith('/') || /\s/.test(val)) return [];
      const token = val.slice(1).toLowerCase();
      const all = collab.commands || [];
      if (!token) return all;
      const prefix = all.filter(c => c.name.startsWith(token));
      const inName = all.filter(c => !prefix.includes(c) && c.name.includes(token));
      const inDesc = all.filter(c => !prefix.includes(c) && !inName.includes(c) && c.description.toLowerCase().includes(token));
      return [...prefix, ...inName, ...inDesc];
    }

    // The command being given arguments ("/inspect @cl" -> inspect), or null.
    function getArgCommand(val) {
      const m = val.match(/^\/([a-zA-Z][\w-]*)\s/);
      if (!m) return null;
      return (collab.commands || []).find(c => c.name === m[1].toLowerCase()) || null;
    }

    function hideCmdPalette() {
      const pal = $('collabCmdPalette');
      if (pal) { pal.hidden = true; pal.dataset.mode = ''; }
    }

    function isPickMode() {
      const pal = $('collabCmdPalette');
      return !!pal && !pal.hidden && pal.dataset.mode === 'pick';
    }

    function syncComposerClear() {
      const inp = $('collabComposerInput');
      const btn = $('collabComposerClear');
      if (inp && btn) btn.hidden = !inp.value;
    }

    function applyCmdSelection(cmd) {
      const inp = $('collabComposerInput');
      if (!inp || !cmd) return;
      const needsArgs = /<|\[/.test(cmd.usage);
      inp.value = needsArgs ? `/${cmd.name} ` : `/${cmd.name}`;
      syncComposerClear();
      inp.focus();
      if (needsArgs) { renderCmdPalette(inp.value); return; }
      hideCmdPalette();
      $('collabComposerForm')?.requestSubmit();
    }

    function highlightMatch(name, token) {
      const i = token ? name.indexOf(token) : -1;
      if (i < 0) return esc(name);
      return `${esc(name.slice(0, i))}<mark>${esc(name.slice(i, i + token.length))}</mark>${esc(name.slice(i + token.length))}`;
    }

    function renderCmdPalette(val) {
      const pal = $('collabCmdPalette');
      if (!pal) return;
      const agentIds = (getState?.().agents || []).map(a => `@${a.id}`);

      // Typing arguments: show the usage of the chosen command as a hint.
      const argCmd = getArgCommand(val);
      if (argCmd) {
        if (!/<|\[/.test(argCmd.usage)) { hideCmdPalette(); return; }
        const mentionsAgent = /@agent|codex\|claude/.test(argCmd.usage);
        pal.innerHTML = `
          <div class="cmd-hint">
            <span class="cmd-usage">${esc(argCmd.usage)}</span>
            <span class="cmd-hint-sub">${esc(argCmd.description)}${mentionsAgent && agentIds.length ? ` · agents: ${esc(agentIds.slice(0, 8).join(' '))}` : ''}</span>
          </div>
          <div class="cmd-palette-foot">Enter to run · Esc to close</div>`;
        pal.dataset.mode = 'hint';
        pal.hidden = false;
        return;
      }

      if (!val.startsWith('/')) { hideCmdPalette(); return; }
      const token = val.slice(1).toLowerCase();
      const list = getFilteredCommands(val);
      if (!list.length) {
        pal.innerHTML = `<div class="cmd-empty">No command matches <code class="inline-code">${esc(val)}</code>. Try <code class="inline-code">/help</code>.</div>`;
        pal.dataset.mode = 'empty';
        pal.hidden = false;
        return;
      }
      collab.cmdActiveIndex = Math.max(0, Math.min(collab.cmdActiveIndex, list.length - 1));
      pal.innerHTML = list.map((c, idx) => `
        <button type="button" role="option" id="collabCmdOpt-${esc(c.name)}" aria-selected="${idx === collab.cmdActiveIndex}" class="cmd-item ${idx === collab.cmdActiveIndex ? 'active' : ''}" data-cmd-pick="${esc(c.name)}" data-cmd-index="${idx}">
          <span class="cmd-usage">/${highlightMatch(c.name, token)}${esc(c.usage.slice(c.name.length + 1))}</span>
          <span class="cmd-desc">${esc(c.description)}</span>
        </button>
      `).join('') + '<div class="cmd-palette-foot">↑↓ to move · Enter or Tab to pick · Esc to close</div>';
      pal.dataset.mode = 'pick';
      pal.hidden = false;
      pal.querySelector('.cmd-item.active')?.scrollIntoView({ block: 'nearest' });
    }

    // Shows a command's reply when there is no open session to post it into.
    function showCmdResult(res) {
      const box = $('collabCmdResult');
      const message = String(res?.message || `Command /${res?.command || ''} done.`);
      if (!box) { notify(message.replace(/\*\*/g, '').replace(/`/g, ''), res?.ok ? 'ok' : 'warn'); return; }
      box.classList.toggle('is-error', res?.ok === false);
      box.innerHTML = `
        <div class="cmd-result-head">
          <span class="cmd-result-title">/${esc(res?.command || 'command')}${res?.ok === false ? ' · failed' : ''}</span>
          <button type="button" class="cmd-result-close" data-cmd-result-close aria-label="Dismiss">&times;</button>
        </div>
        <div class="cmd-result-body">${formatRichText(message)}</div>`;
      box.hidden = false;
    }

    function hideCmdResult() {
      const box = $('collabCmdResult');
      if (box) { box.hidden = true; box.innerHTML = ''; }
    }

    function clearComposer() {
      const inp = $('collabComposerInput');
      if (!inp) return;
      inp.value = '';
      hideCmdPalette();
      syncComposerClear();
      inp.focus();
    }

    $('collabComposerClear')?.addEventListener('click', clearComposer);
    $('collabCmdResult')?.addEventListener('click', (e) => {
      if (e.target.closest('[data-cmd-result-close]')) hideCmdResult();
    });

    $('collabCmdBtn')?.addEventListener('click', () => {
      const inp = $('collabComposerInput');
      const pal = $('collabCmdPalette');
      if (!inp || !pal) return;
      if (!pal.hidden) { hideCmdPalette(); return; }
      if (!inp.value.startsWith('/')) inp.value = '/';
      collab.cmdActiveIndex = 0;
      renderCmdPalette(inp.value);
      inp.focus();
    });

    $('collabCmdPalette')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-cmd-pick]');
      if (!btn) return;
      const cmd = (collab.commands || []).find(c => c.name === btn.dataset.cmdPick);
      applyCmdSelection(cmd);
    });

    $('collabCmdPalette')?.addEventListener('mouseover', (e) => {
      const btn = e.target.closest('[data-cmd-index]');
      if (!btn) return;
      const idx = Number(btn.dataset.cmdIndex);
      if (idx === collab.cmdActiveIndex) return;
      collab.cmdActiveIndex = idx;
      $('collabCmdPalette').querySelectorAll('.cmd-item').forEach((el, i) => {
        el.classList.toggle('active', i === idx);
        el.setAttribute('aria-selected', String(i === idx));
      });
    });

    $('collabComposerInput')?.addEventListener('input', (e) => {
      collab.cmdActiveIndex = 0;
      renderCmdPalette(e.target.value);
      syncComposerClear();
    });

    // Enter sends (or picks command when palette is open), Shift+Enter inserts newline
    $('collabComposerInput')?.addEventListener('keydown', (e) => {
      const pal = $('collabCmdPalette');
      if (pal && !pal.hidden && !isPickMode() && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideCmdPalette();
        return;
      }
      if (isPickMode()) {
        const list = getFilteredCommands(e.target.value);
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          collab.cmdActiveIndex = (collab.cmdActiveIndex + 1) % Math.max(1, list.length);
          renderCmdPalette(e.target.value);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          collab.cmdActiveIndex = (collab.cmdActiveIndex - 1 + Math.max(1, list.length)) % Math.max(1, list.length);
          renderCmdPalette(e.target.value);
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault();
          applyCmdSelection(list[collab.cmdActiveIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation(); // close the palette, not the whole chat
          hideCmdPalette();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        $('collabComposerForm')?.requestSubmit();
      }
    });

    // Delegated clicks inside #view-collab
    $('view-collab')?.addEventListener('click', async (e) => {
      const chBtn = e.target.closest('[data-collab-channel]');
      if (chBtn) {
        collab.channel = chBtn.dataset.collabChannel;
        collab.unreadByChannel.set(collab.channel, 0);
        renderTeamRail();
        renderChatStream();
        return;
      }

      const stopAg = e.target.closest('[data-collab-stop-agent]');
      if (stopAg) {
        e.stopPropagation();
        try {
          await api(`/api/agents/${encodeURIComponent(stopAg.dataset.collabStopAgent)}/stop`, { method: 'POST', body: '{}' });
          notify(`Stopped ${stopAg.dataset.collabStopAgent}.`, 'warn');
        } catch (err) { reportErr(err); }
        return;
      }

      const renameBtn = e.target.closest('[data-collab-rename-session]');
      if (renameBtn) {
        e.stopPropagation();
        collab.renamingSessionId = renameBtn.dataset.collabRenameSession;
        renderSessionHistory();
        return;
      }

      const delSessBtn = e.target.closest('[data-collab-delete-session]');
      if (delSessBtn) {
        e.stopPropagation();
        if (!delSessBtn.disabled) await deleteSession(delSessBtn.dataset.collabDeleteSession);
        return;
      }

      if (e.target.closest('[data-collab-rename-input]')) return;

      const sessBtn = e.target.closest('[data-collab-session]');
      if (sessBtn) {
        collab.composerNewMode = false;
        await loadActiveSession(sessBtn.dataset.collabSession);
        return;
      }

      const tabBtn = e.target.closest('[data-collab-tab]');
      if (tabBtn) {
        collab.rightTab = tabBtn.dataset.collabTab;
        renderRightPane();
        return;
      }

      const filterBtn = e.target.closest('[data-collab-filter]');
      if (filterBtn) {
        collab.filterKind = filterBtn.dataset.collabFilter;
        document.querySelectorAll('[data-collab-filter]').forEach(b => b.classList.toggle('active', b === filterBtn));
        renderChatStream();
        return;
      }

      const openTab = e.target.closest('[data-collab-open-tab]');
      if (openTab) {
        collab.rightTab = openTab.dataset.collabOpenTab;
        renderRightPane();
        return;
      }

      const inspectRun = e.target.closest('[data-collab-inspect-run]');
      if (inspectRun) {
        collab.rightTab = 'terminal';
        collab.terminalAgentFilter = inspectRun.dataset.collabInspectAgent || 'all';
        renderRightPane();
        return;
      }

      const chgBtn = e.target.closest('[data-collab-change]');
      if (chgBtn) {
        collab.selectedChangeId = chgBtn.dataset.collabChange;
        renderPreview();
        return;
      }

      const pMode = e.target.closest('[data-collab-preview-mode]');
      if (pMode) {
        collab.previewMode = pMode.dataset.collabPreviewMode;
        renderPreview();
        return;
      }

      const copyBtn = e.target.closest('[data-collab-copy-msg]');
      if (copyBtn) {
        const mid = copyBtn.dataset.collabCopyMsg;
        const found = (collab.activeSession?.messages || []).find(m => m.id === mid);
        if (found) {
          const ok = await copyText(found.content);
          if (ok) {
            copyBtn.textContent = 'Copied ✓';
            copyBtn.classList.add('copied');
            setTimeout(() => { copyBtn.textContent = 'Copy'; copyBtn.classList.remove('copied'); }, 1500);
          } else {
            notify('Could not copy to clipboard.', 'warn');
          }
        }
        return;
      }

      const tpl = e.target.closest('[data-collab-tpl]');
      if (tpl) {
        const inp = $('collabComposerInput');
        if (inp) { inp.value = tpl.dataset.collabTpl; inp.focus(); }
      }
    });
  }

  return {
    state: collab,
    init() {
      bindEvents();
      api('/api/commands').then(list => { if (Array.isArray(list)) collab.commands = list; }).catch(() => {});
    },
    setOpen,
    emitIndicators,
    connectWebSocket,
    loadSessions,
    loadActiveSession,
    handleLiveEvent,
    renderAll,
    renderComposerAgentChips,
    syncWorkspaceDefault(wsPath) {
      const inp = $('collabWorkspaceInput');
      if (inp && !inp.value && wsPath) inp.value = wsPath;
      renderHeaderControls();
    },
  };
}
