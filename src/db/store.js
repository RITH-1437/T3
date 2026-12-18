import { now, uid, j, p } from './db.js';

/**
 * Close out a plan whose task/session is no longer executing: running steps become failed,
 * queued/pending ones cancelled. Returns the plan and how many steps changed.
 */
export function settlePlanSteps(plan, reason = 'Interrupted') {
  const steps = Array.isArray(plan?.steps) ? plan.steps : [];
  let changed = 0;
  for (const step of steps) {
    if (step.status === 'running') {
      step.status = 'failed';
      step.error = step.error || reason;
      changed++;
    } else if (step.status === 'pending' || step.status === 'queued' || !step.status) {
      step.status = 'cancelled';
      changed++;
    }
  }
  return { plan, changed };
}

export class Store {
  constructor(db) { this.db = db; }

  // Settings
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value_json FROM settings WHERE key=?').get(key);
    return row ? p(row.value_json, fallback) : fallback;
  }
  setSetting(key, value) {
    this.db.prepare(`INSERT INTO settings(key,value_json,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`)
      .run(key, j(value), now());
    return value;
  }
  allSettings() {
    const rows = this.db.prepare('SELECT key, value_json FROM settings').all();
    const out = {};
    for (const r of rows) out[r.key] = p(r.value_json);
    return out;
  }

  // Agents
  upsertAgent(agent) {
    const ts = now();
    const existing = this.db.prepare('SELECT id FROM agents WHERE id=?').get(agent.id);
    const base = {
      id: agent.id,
      name: agent.name,
      type: agent.type,
      parent_id: agent.parent_id ?? null,
      provider: agent.provider,
      cli_command: agent.cli_command,
      model: agent.model ?? null,
      status: agent.status ?? 'offline',
      capabilities_json: j(agent.capabilities ?? []),
      config_json: j(agent.config ?? {}),
      clone_index: agent.clone_index ?? null,
      updated_at: ts,
      last_seen_at: agent.last_seen_at ?? ts,
      auth_status: agent.auth_status ?? 'unknown',
    };
    if (existing) {
      this.db.prepare(`UPDATE agents SET name=@name,type=@type,parent_id=@parent_id,provider=@provider,
        cli_command=@cli_command,model=@model,status=@status,capabilities_json=@capabilities_json,
        config_json=@config_json,clone_index=@clone_index,updated_at=@updated_at,last_seen_at=@last_seen_at,auth_status=@auth_status
        WHERE id=@id`).run(base);
    } else {
      this.db.prepare(`INSERT INTO agents(id,name,type,parent_id,provider,cli_command,model,status,capabilities_json,config_json,clone_index,created_at,updated_at,last_seen_at,auth_status)
        VALUES(@id,@name,@type,@parent_id,@provider,@cli_command,@model,@status,@capabilities_json,@config_json,@clone_index,@created_at,@updated_at,@last_seen_at,@auth_status)`)
        .run({ ...base, created_at: ts });
    }
    return this.getAgent(agent.id);
  }
  getAgent(id) {
    const r = this.db.prepare('SELECT * FROM agents WHERE id=?').get(id);
    return r ? this._agent(r) : null;
  }
  listAgents() {
    return this.db.prepare('SELECT * FROM agents ORDER BY type DESC, parent_id IS NOT NULL, parent_id, clone_index, name').all().map(r => this._agent(r));
  }
  updateAgentStatus(id, status, patch = {}) {
    const fields = ['status=?', 'updated_at=?'];
    const vals = [status, now()];
    if (patch.model !== undefined) { fields.push('model=?'); vals.push(patch.model); }
    if (patch.last_seen_at !== undefined) { fields.push('last_seen_at=?'); vals.push(patch.last_seen_at); }
    if (patch.auth_status !== undefined) { fields.push('auth_status=?'); vals.push(patch.auth_status); }
    if (patch.config !== undefined) { fields.push('config_json=?'); vals.push(j(patch.config)); }
    if (patch.current_task !== undefined) { fields.push('current_task=?'); vals.push(patch.current_task); }
    if (patch.progress !== undefined) { fields.push('progress=?'); vals.push(Number(patch.progress) || 0); }
    vals.push(id);
    this.db.prepare(`UPDATE agents SET ${fields.join(', ')} WHERE id=?`).run(...vals);
    return this.getAgent(id);
  }
  deleteAgent(id) {
    // Run/task history keeps referencing the removed (clone) agent id by design, so the delete must
    // not be blocked by those foreign keys. PRAGMA foreign_keys cannot change inside a transaction.
    this.db.exec('PRAGMA foreign_keys = OFF');
    try { this.db.prepare('DELETE FROM agents WHERE id=?').run(id); }
    finally { this.db.exec('PRAGMA foreign_keys = ON'); }
  }
  _agent(r) {
    return { ...r, capabilities: p(r.capabilities_json, []), config: p(r.config_json, {}), capabilities_json: undefined, config_json: undefined };
  }

  // Tasks
  createTask(data) {
    const id = data.id || uid('task');
    const ts = now();
    this.db.prepare(`INSERT INTO tasks(id,objective,status,plan_json,assigned_agent_id,parent_task_id,priority,result_text,error_text,created_by,approved,created_at,updated_at,workspace,session_id,paused)
      VALUES(@id,@objective,@status,@plan_json,@assigned_agent_id,@parent_task_id,@priority,@result_text,@error_text,@created_by,@approved,@created_at,@updated_at,@workspace,@session_id,@paused)`)
      .run({
        id,
        objective: data.objective,
        status: data.status ?? 'pending',
        plan_json: j(data.plan ?? {}),
        assigned_agent_id: data.assigned_agent_id ?? null,
        parent_task_id: data.parent_task_id ?? null,
        priority: data.priority ?? 0,
        result_text: data.result_text ?? null,
        error_text: data.error_text ?? null,
        created_by: data.created_by ?? 'user',
        approved: data.approved ? 1 : 0,
        created_at: ts,
        updated_at: ts,
        workspace: data.workspace ?? null,
        session_id: data.session_id ?? null,
        paused: data.paused ? 1 : 0,
      });
    return this.getTask(id);
  }
  getTask(id) {
    const r = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    return r ? this._task(r) : null;
  }
  listTasks(limit = 100) {
    return this.db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?').all(limit).map(r => this._task(r));
  }
  /**
   * Delete a task and its history in one transaction. Runs, run logs and workspace change records
   * cascade; bus messages are removed (their FK has no ON DELETE rule); retries of this task and
   * collaboration sessions/messages keep existing but lose the link.
   */
  deleteTask(id) {
    if (!this.getTask(id)) return false;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM messages WHERE task_id=?').run(id);
      this.db.prepare('UPDATE tasks SET parent_task_id=NULL WHERE parent_task_id=?').run(id);
      this.db.prepare('DELETE FROM tasks WHERE id=?').run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }
  updateTask(id, patch) {
    const existing = this.getTask(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare(`UPDATE tasks SET status=@status, plan_json=@plan_json, assigned_agent_id=@assigned_agent_id,
      result_text=@result_text, error_text=@error_text, approved=@approved, updated_at=@updated_at,
      started_at=@started_at, finished_at=@finished_at, workspace=@workspace, session_id=@session_id, paused=@paused WHERE id=@id`)
      .run({
        id,
        status: next.status,
        plan_json: j(next.plan ?? {}),
        assigned_agent_id: next.assigned_agent_id ?? null,
        result_text: next.result_text ?? null,
        error_text: next.error_text ?? null,
        approved: next.approved ? 1 : 0,
        updated_at: now(),
        started_at: next.started_at ?? null,
        finished_at: next.finished_at ?? null,
        workspace: next.workspace ?? null,
        session_id: next.session_id ?? null,
        paused: next.paused ? 1 : 0,
      });
    return this.getTask(id);
  }
  _task(r) { return { ...r, plan: p(r.plan_json, {}), approved: !!r.approved, paused: !!r.paused, plan_json: undefined }; }

  // Task runs
  createRun(data) {
    const id = data.id || uid('run');
    this.db.prepare(`INSERT INTO task_runs(id,task_id,agent_id,status,prompt,output_text,error_text,exit_code,started_at,finished_at,created_at,session_id,step_id,role,phase,progress,cwd,worktree_path)
      VALUES(@id,@task_id,@agent_id,@status,@prompt,@output_text,@error_text,@exit_code,@started_at,@finished_at,@created_at,@session_id,@step_id,@role,@phase,@progress,@cwd,@worktree_path)`)
      .run({
        id,
        task_id: data.task_id,
        agent_id: data.agent_id,
        status: data.status ?? 'queued',
        prompt: data.prompt ?? null,
        output_text: data.output_text ?? null,
        error_text: data.error_text ?? null,
        exit_code: data.exit_code ?? null,
        started_at: data.started_at ?? null,
        finished_at: data.finished_at ?? null,
        created_at: now(),
        session_id: data.session_id ?? null,
        step_id: data.step_id ?? null,
        role: data.role ?? null,
        phase: data.phase ?? null,
        progress: Number(data.progress ?? 0),
        cwd: data.cwd ?? null,
        worktree_path: data.worktree_path ?? null,
      });
    return this.getRun(id);
  }
  getRun(id) { return this.db.prepare('SELECT * FROM task_runs WHERE id=?').get(id) || null; }
  listRunsForTask(taskId) { return this.db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY created_at ASC').all(taskId); }
  listRunsForSession(sessionId) { return this.db.prepare('SELECT * FROM task_runs WHERE session_id=? ORDER BY created_at ASC').all(sessionId); }
  listAllRuns({ limit = 2000, sinceIso = null, agentId = null } = {}) {
    let sql = 'SELECT * FROM task_runs WHERE 1=1';
    const args = [];
    if (sinceIso) { sql += ' AND created_at >= ?'; args.push(sinceIso); }
    if (agentId) { sql += ' AND agent_id = ?'; args.push(agentId); }
    sql += ' ORDER BY created_at DESC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args);
  }
  updateRun(id, patch) {
    const existing = this.getRun(id); if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare(`UPDATE task_runs SET status=@status, output_text=@output_text, error_text=@error_text, exit_code=@exit_code, started_at=@started_at, finished_at=@finished_at, progress=@progress, worktree_path=@worktree_path WHERE id=@id`)
      .run({
        id,
        status: next.status,
        output_text: next.output_text ?? null,
        error_text: next.error_text ?? null,
        exit_code: next.exit_code ?? null,
        started_at: next.started_at ?? null,
        finished_at: next.finished_at ?? null,
        progress: Number(next.progress ?? 0),
        worktree_path: next.worktree_path ?? null,
      });
    return this.getRun(id);
  }

  // Memories
  createMemory(data) {
    const content = String(data.content || '').trim();
    const title = String(data.title || '').trim();
    if (!content || !title) throw new Error('Memory title and content are required');
    this._assertSafeMemory(content);
    this._assertSafeMemory(title);
    const dup = this.findDuplicateMemory(title, content, data.project ?? null);
    if (dup) return { ...dup, deduped: true };
    const id = data.id || uid('mem');
    const ts = now();
    this.db.prepare(`INSERT INTO memories(id,category,title,content,tags_json,project,source_type,source_id,confidence,version,supersedes_id,sensitive,approved,created_at,updated_at,expires_at)
      VALUES(@id,@category,@title,@content,@tags_json,@project,@source_type,@source_id,@confidence,@version,@supersedes_id,@sensitive,@approved,@created_at,@updated_at,@expires_at)`)
      .run({ id, category: data.category || 'global', title, content, tags_json: j(data.tags || []), project: data.project ?? null, source_type: data.source_type || 'system', source_id: data.source_id ?? null, confidence: Number(data.confidence ?? 0.8), version: 1, supersedes_id: data.supersedes_id ?? null, sensitive: data.sensitive ? 1 : 0, approved: data.approved === false ? 0 : 1, created_at: ts, updated_at: ts, expires_at: data.expires_at ?? null });
    return this.getMemory(id);
  }
  findDuplicateMemory(title, content, project) {
    const row = this.db.prepare(`SELECT * FROM memories WHERE lower(title)=lower(?) AND lower(content)=lower(?) AND ifnull(project,'')=ifnull(?, '') ORDER BY created_at DESC LIMIT 1`).get(title, content, project);
    return row ? this._memory(row) : null;
  }
  getMemory(id) { const r = this.db.prepare('SELECT * FROM memories WHERE id=?').get(id); return r ? this._memory(r) : null; }
  listMemories({ q, category, project, limit = 100 } = {}) {
    let sql = 'SELECT * FROM memories WHERE 1=1';
    const args = [];
    if (category) { sql += ' AND category=?'; args.push(category); }
    if (project) { sql += ' AND project=?'; args.push(project); }
    if (q) { sql += ' AND (lower(title) LIKE ? OR lower(content) LIKE ? OR lower(tags_json) LIKE ?)'; const like = `%${q.toLowerCase()}%`; args.push(like, like, like); }
    sql += ' ORDER BY updated_at DESC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args).map(r => this._memory(r));
  }
  updateMemory(id, patch) {
    const existing = this.getMemory(id); if (!existing) return null;
    const next = { ...existing, ...patch };
    const title = String(next.title || '').trim();
    const content = String(next.content || '').trim();
    this._assertSafeMemory(content); this._assertSafeMemory(title);
    this.db.prepare(`UPDATE memories SET category=@category,title=@title,content=@content,tags_json=@tags_json,project=@project,
      confidence=@confidence,version=@version,sensitive=@sensitive,approved=@approved,updated_at=@updated_at,expires_at=@expires_at WHERE id=@id`)
      .run({ id, category: next.category, title, content, tags_json: j(next.tags || []), project: next.project ?? null, confidence: Number(next.confidence ?? 0.8), version: (existing.version || 1) + 1, sensitive: next.sensitive ? 1 : 0, approved: next.approved === false ? 0 : 1, updated_at: now(), expires_at: next.expires_at ?? null });
    return this.getMemory(id);
  }
  deleteMemory(id) { this.db.prepare('DELETE FROM memories WHERE id=?').run(id); }
  searchMemories(query, limit = 20, { category, project } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.listMemories({ category, project, limit });
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 8);
    let sql = 'SELECT * FROM memories WHERE approved=1';
    const args = [];
    if (category) { sql += ' AND category=?'; args.push(category); }
    if (project) { sql += ' AND project=?'; args.push(project); }
    sql += ' ORDER BY updated_at DESC LIMIT 2000';
    const rows = this.db.prepare(sql).all(...args).map(r => this._memory(r));
    const scored = rows.map(m => {
      const hay = `${m.title}\n${m.content}\n${(m.tags||[]).join(' ')}\n${m.project||''}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (m.title.toLowerCase().includes(t)) score += 5;
        if ((m.tags||[]).some(tag => tag.toLowerCase().includes(t))) score += 3;
        if (hay.includes(t)) score += 1;
      }
      if (hay.includes(q)) score += 4;
      return { ...m, _score: score };
    }).filter(m => m._score > 0).sort((a,b) => b._score - a._score || b.updated_at.localeCompare(a.updated_at));
    return scored.slice(0, limit).map(({_score, ...m}) => m);
  }
  _assertSafeMemory(text) {
    const patterns = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /sk-[A-Za-z0-9]{16,}/,
      /ghp_[A-Za-z0-9]{20,}/,
      /AKIA[0-9A-Z]{16}/,
      /xox[baprs]-[A-Za-z0-9-]{10,}/,
      /password\s*[:=]\s*\S+/i,
      /api[_-]?key\s*[:=]\s*\S+/i,
    ];
    for (const ptn of patterns) if (ptn.test(text)) throw new Error('Refused to store suspected secret/credential in shared memory');
  }
  _memory(r) { return { ...r, tags: p(r.tags_json, []), sensitive: !!r.sensitive, approved: !!r.approved, tags_json: undefined }; }

  // Messages
  createMessage(data) {
    const id = data.id || uid('msg');
    const ts = now();
    this.db.prepare(`INSERT INTO messages(id,from_agent_id,to_agent_id,task_id,kind,content,metadata_json,status,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, data.from_agent_id ?? null, data.to_agent_id ?? null, data.task_id ?? null, data.kind || 'message', String(data.content || ''), j(data.metadata || {}), data.status || 'delivered', ts);
    return this.getMessage(id);
  }
  getMessage(id) { const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id); return r ? { ...r, metadata: p(r.metadata_json, {}) } : null; }
  listMessages({ task_id, limit = 200 } = {}) {
    if (task_id) return this.db.prepare('SELECT * FROM messages WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(task_id, limit).map(r => ({...r, metadata: p(r.metadata_json,{})})).reverse();
    return this.db.prepare('SELECT * FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit).map(r => ({...r, metadata: p(r.metadata_json,{})})).reverse();
  }

  // Audits
  audit(actor, action, target_type = null, target_id = null, detail = {}) {
    const id = uid('audit');
    this.db.prepare(`INSERT INTO audits(id,actor,action,target_type,target_id,detail_json,created_at) VALUES(?,?,?,?,?,?,?)`)
      .run(id, actor, action, target_type, target_id, j(detail), now());
    return id;
  }
  listAudits(limit = 200) {
    return this.db.prepare('SELECT * FROM audits ORDER BY created_at DESC LIMIT ?').all(limit).map(r => ({...r, detail: p(r.detail_json,{})}));
  }

  // Collaboration Sessions
  createSession(data) {
    const id = data.id || uid('sess');
    const ts = now();
    this.db.prepare(`INSERT INTO collab_sessions(id,task_id,title,objective,workspace,mode,status,participants_json,plan_json,memory_ids_json,summary_text,error_text,paused,created_at,updated_at,finished_at)
      VALUES(@id,@task_id,@title,@objective,@workspace,@mode,@status,@participants_json,@plan_json,@memory_ids_json,@summary_text,@error_text,@paused,@created_at,@updated_at,@finished_at)`)
      .run({
        id,
        task_id: data.task_id ?? null,
        title: data.title || String(data.objective || 'Collaboration Session').slice(0, 90),
        objective: data.objective || '',
        workspace: data.workspace ?? null,
        mode: data.mode || 'collaborative',
        status: data.status || 'planning',
        participants_json: j(data.participants || []),
        plan_json: j(data.plan || {}),
        memory_ids_json: j(data.memory_ids || []),
        summary_text: data.summary_text ?? null,
        error_text: data.error_text ?? null,
        paused: data.paused ? 1 : 0,
        created_at: ts,
        updated_at: ts,
        finished_at: data.finished_at ?? null,
      });
    return this.getSession(id);
  }
  getSession(id) {
    const r = this.db.prepare('SELECT * FROM collab_sessions WHERE id=?').get(id);
    return r ? this._session(r) : null;
  }
  getSessionByTask(taskId) {
    const r = this.db.prepare('SELECT * FROM collab_sessions WHERE task_id=? ORDER BY created_at DESC LIMIT 1').get(taskId);
    return r ? this._session(r) : null;
  }
  listSessions(limit = 50) {
    return this.db.prepare('SELECT * FROM collab_sessions ORDER BY updated_at DESC LIMIT ?').all(limit).map(r => this._session(r));
  }
  /** Ids of every task that belongs to a session: its main task plus any task tagged with the session. */
  sessionTaskIds(id) {
    const ids = new Set(this.db.prepare('SELECT id FROM tasks WHERE session_id=?').all(id).map(r => r.id));
    const s = this.db.prepare('SELECT task_id FROM collab_sessions WHERE id=?').get(id);
    if (s?.task_id) ids.add(s.task_id);
    return [...ids];
  }
  /**
   * Delete a session and everything it produced in one transaction: chat messages, run logs and
   * workspace changes cascade from the session; its tasks go with their runs and bus messages.
   */
  deleteSession(id) {
    if (!this.getSession(id)) return false;
    const taskIds = this.sessionTaskIds(id);
    this.db.exec('BEGIN');
    try {
      for (const tid of taskIds) {
        this.db.prepare('DELETE FROM messages WHERE task_id=?').run(tid);
        this.db.prepare('UPDATE tasks SET parent_task_id=NULL WHERE parent_task_id=?').run(tid);
      }
      this.db.prepare('DELETE FROM collab_sessions WHERE id=?').run(id);
      for (const tid of taskIds) this.db.prepare('DELETE FROM tasks WHERE id=?').run(tid);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }
  updateSession(id, patch) {
    const existing = this.getSession(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare(`UPDATE collab_sessions SET task_id=@task_id,title=@title,objective=@objective,workspace=@workspace,mode=@mode,
      status=@status,participants_json=@participants_json,plan_json=@plan_json,memory_ids_json=@memory_ids_json,
      summary_text=@summary_text,error_text=@error_text,paused=@paused,updated_at=@updated_at,finished_at=@finished_at WHERE id=@id`)
      .run({
        id,
        task_id: next.task_id ?? null,
        title: next.title,
        objective: next.objective,
        workspace: next.workspace ?? null,
        mode: next.mode || 'collaborative',
        status: next.status,
        participants_json: j(next.participants || []),
        plan_json: j(next.plan || {}),
        memory_ids_json: j(next.memory_ids || []),
        summary_text: next.summary_text ?? null,
        error_text: next.error_text ?? null,
        paused: next.paused ? 1 : 0,
        updated_at: now(),
        finished_at: next.finished_at ?? null,
      });
    return this.getSession(id);
  }
  _session(r) {
    return {
      ...r,
      participants: p(r.participants_json, []),
      plan: p(r.plan_json, {}),
      memory_ids: p(r.memory_ids_json, []),
      paused: !!r.paused,
      participants_json: undefined,
      plan_json: undefined,
      memory_ids_json: undefined,
    };
  }

  // Collaboration Messages
  createCollabMessage(data) {
    const id = data.id || uid('cmsg');
    const ts = now();
    this.db.prepare(`INSERT INTO collab_messages(id,session_id,task_id,channel,from_agent_id,to_agent_id,kind,content,metadata_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(id, data.session_id, data.task_id ?? null, data.channel || 'team', data.from_agent_id ?? null, data.to_agent_id ?? null, data.kind || 'message', String(data.content || ''), j(data.metadata || {}), ts);
    return this.getCollabMessage(id);
  }
  getCollabMessage(id) {
    const r = this.db.prepare('SELECT * FROM collab_messages WHERE id=?').get(id);
    return r ? { ...r, metadata: p(r.metadata_json, {}), metadata_json: undefined } : null;
  }
  listCollabMessages({ session_id, channel, limit = 500 } = {}) {
    let sql = 'SELECT * FROM collab_messages WHERE 1=1';
    const args = [];
    if (session_id) { sql += ' AND session_id=?'; args.push(session_id); }
    if (channel && channel !== 'all') { sql += ' AND channel=?'; args.push(channel); }
    sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args).reverse().map(r => ({ ...r, metadata: p(r.metadata_json, {}), metadata_json: undefined }));
  }
  clearCollabMessages(session_id) {
    const info = this.db.prepare('DELETE FROM collab_messages WHERE session_id=?').run(session_id);
    return info.changes || 0;
  }

  // Run Logs (terminal output chunks)
  appendRunLog(data) {
    const id = data.id || uid('log');
    const ts = now();
    this.db.prepare(`INSERT INTO run_logs(id,run_id,task_id,session_id,agent_id,stream,chunk,seq,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(id, data.run_id, data.task_id ?? null, data.session_id ?? null, data.agent_id ?? null, data.stream || 'stdout', String(data.chunk || ''), Number(data.seq || 0), ts);
    return { id, run_id: data.run_id, task_id: data.task_id ?? null, session_id: data.session_id ?? null, agent_id: data.agent_id ?? null, stream: data.stream || 'stdout', chunk: String(data.chunk || ''), seq: Number(data.seq || 0), created_at: ts };
  }
  listRunLogs({ run_id, session_id, agent_id, limit = 1000 } = {}) {
    let sql = 'SELECT * FROM run_logs WHERE 1=1';
    const args = [];
    if (run_id) { sql += ' AND run_id=?'; args.push(run_id); }
    if (session_id) { sql += ' AND session_id=?'; args.push(session_id); }
    if (agent_id) { sql += ' AND agent_id=?'; args.push(agent_id); }
    sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args).reverse();
  }
  pruneRunLogs(retentionDays = 14) {
    const days = Number(retentionDays);
    if (!Number.isFinite(days) || days <= 0) return 0;
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    return Number(this.db.prepare('DELETE FROM run_logs WHERE created_at < ?').run(cutoff).changes || 0);
  }

  // Workspace Changes / Live Previews
  recordWorkspaceChange(data) {
    const id = data.id || uid('chg');
    const ts = now();
    this.db.prepare(`INSERT INTO workspace_changes(id,session_id,task_id,agent_id,run_id,file_path,change_type,diff_text,preview_text,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(id, data.session_id ?? null, data.task_id ?? null, data.agent_id ?? null, data.run_id ?? null, data.file_path, data.change_type || 'modified', data.diff_text ?? null, data.preview_text ?? null, ts);
    return this.db.prepare('SELECT * FROM workspace_changes WHERE id=?').get(id);
  }
  listWorkspaceChanges({ session_id, task_id, limit = 300 } = {}) {
    let sql = 'SELECT * FROM workspace_changes WHERE 1=1';
    const args = [];
    if (session_id) { sql += ' AND session_id=?'; args.push(session_id); }
    if (task_id) { sql += ' AND task_id=?'; args.push(task_id); }
    sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?';
    args.push(limit);
    return this.db.prepare(sql).all(...args);
  }

  /** Distinct workspaces that sessions/tasks have actually run in (used to scope file previews). */
  listKnownWorkspaces() {
    return this.db.prepare(`SELECT workspace FROM collab_sessions WHERE workspace IS NOT NULL
      UNION SELECT workspace FROM tasks WHERE workspace IS NOT NULL`).all().map(r => r.workspace);
  }

  // Startup crash recovery
  /**
   * Fail work that was in flight when the server stopped, and leave every record consistent:
   * plan steps of finished tasks/sessions no longer claim to be running or pending, and each
   * session whose agent run was cut off gets a chat notice so the user knows to resend.
   */
  recoverInterruptedWork() {
    const ts = now();
    const reason = 'Interrupted by server restart';
    const interruptedRuns = this.db.prepare(`SELECT id, session_id, agent_id, role FROM task_runs WHERE status IN ('running','queued')`).all();

    this.db.exec('BEGIN');
    try {
      const r1 = this.db.prepare(`UPDATE tasks SET status='failed', error_text=COALESCE(error_text, '${reason}'), finished_at=? WHERE status IN ('running','planning')`).run(ts);
      const r2 = this.db.prepare(`UPDATE task_runs SET status='failed', error_text=COALESCE(error_text, '${reason}'), finished_at=? WHERE status IN ('running','queued')`).run(ts);
      const r3 = this.db.prepare(`UPDATE collab_sessions SET status='failed', error_text=COALESCE(error_text, '${reason}'), paused=0, finished_at=?, updated_at=? WHERE status IN ('running','planning','paused')`).run(ts, ts);
      this.db.prepare(`UPDATE agents SET status='idle', current_task=NULL, progress=0, updated_at=? WHERE status='busy'`).run(ts);

      // Steps of anything no longer executing must not stay "running"/"pending" in the plan graph.
      const finished = `status IN ('failed','cancelled','completed')`;
      let steps = 0;
      for (const table of ['tasks', 'collab_sessions']) {
        const rows = this.db.prepare(`SELECT id, plan_json FROM ${table} WHERE ${finished}`).all();
        const update = this.db.prepare(`UPDATE ${table} SET plan_json=? WHERE id=?`);
        for (const row of rows) {
          const { plan, changed } = settlePlanSteps(p(row.plan_json, {}), reason);
          if (changed) { update.run(j(plan), row.id); steps += changed; }
        }
      }

      for (const run of interruptedRuns) {
        if (!run.session_id || !this.getSession(run.session_id)) continue;
        this.createCollabMessage({
          session_id: run.session_id,
          channel: 'team',
          from_agent_id: 't3',
          to_agent_id: 'user',
          kind: 'system',
          content: `The server restarted while @${run.agent_id} was working${run.role ? ` on "${run.role}"` : ''}, so that run was stopped. Send your message again to retry.`,
          metadata: { interruptedRunId: run.id, reason: 'server_restart' },
        });
      }

      this.db.exec('COMMIT');
      return { tasks: r1.changes || 0, runs: r2.changes || 0, sessions: r3.changes || 0, steps };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  stats() {
    const count = (sql) => this.db.prepare(sql).get().n;
    return {
      agents: count('SELECT COUNT(*) n FROM agents'),
      clones: count("SELECT COUNT(*) n FROM agents WHERE type='clone'"),
      tasks: count('SELECT COUNT(*) n FROM tasks'),
      runningTasks: count("SELECT COUNT(*) n FROM tasks WHERE status='running'"),
      sessions: count('SELECT COUNT(*) n FROM collab_sessions'),
      activeSessions: count("SELECT COUNT(*) n FROM collab_sessions WHERE status IN ('planning','running','paused','awaiting_approval')"),
      memories: count('SELECT COUNT(*) n FROM memories'),
      messages: count('SELECT COUNT(*) n FROM messages'),
    };
  }
}
