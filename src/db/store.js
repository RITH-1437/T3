import { now, uid, j, p } from './db.js';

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
    vals.push(id);
    this.db.prepare(`UPDATE agents SET ${fields.join(', ')} WHERE id=?`).run(...vals);
    return this.getAgent(id);
  }
  deleteAgent(id) { this.db.prepare('DELETE FROM agents WHERE id=?').run(id); }
  _agent(r) {
    return { ...r, capabilities: p(r.capabilities_json, []), config: p(r.config_json, {}), capabilities_json: undefined, config_json: undefined };
  }

  // Tasks
  createTask(data) {
    const id = data.id || uid('task');
    const ts = now();
    this.db.prepare(`INSERT INTO tasks(id,objective,status,plan_json,assigned_agent_id,parent_task_id,priority,result_text,error_text,created_by,approved,created_at,updated_at,workspace)
      VALUES(@id,@objective,@status,@plan_json,@assigned_agent_id,@parent_task_id,@priority,@result_text,@error_text,@created_by,@approved,@created_at,@updated_at,@workspace)`)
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
  updateTask(id, patch) {
    const existing = this.getTask(id);
    if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare(`UPDATE tasks SET status=@status, plan_json=@plan_json, assigned_agent_id=@assigned_agent_id,
      result_text=@result_text, error_text=@error_text, approved=@approved, updated_at=@updated_at,
      started_at=@started_at, finished_at=@finished_at, workspace=@workspace WHERE id=@id`)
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
      });
    return this.getTask(id);
  }
  _task(r) { return { ...r, plan: p(r.plan_json, {}), approved: !!r.approved, plan_json: undefined }; }

  // Task runs
  createRun(data) {
    const id = data.id || uid('run');
    this.db.prepare(`INSERT INTO task_runs(id,task_id,agent_id,status,prompt,output_text,error_text,exit_code,started_at,finished_at,created_at)
      VALUES(@id,@task_id,@agent_id,@status,@prompt,@output_text,@error_text,@exit_code,@started_at,@finished_at,@created_at)`)
      .run({ id, task_id: data.task_id, agent_id: data.agent_id, status: data.status ?? 'queued', prompt: data.prompt ?? null, output_text: data.output_text ?? null, error_text: data.error_text ?? null, exit_code: data.exit_code ?? null, started_at: data.started_at ?? null, finished_at: data.finished_at ?? null, created_at: now() });
    return this.getRun(id);
  }
  getRun(id) { return this.db.prepare('SELECT * FROM task_runs WHERE id=?').get(id) || null; }
  listRunsForTask(taskId) { return this.db.prepare('SELECT * FROM task_runs WHERE task_id=? ORDER BY created_at ASC').all(taskId); }
  updateRun(id, patch) {
    const existing = this.getRun(id); if (!existing) return null;
    const next = { ...existing, ...patch };
    this.db.prepare(`UPDATE task_runs SET status=@status, output_text=@output_text, error_text=@error_text, exit_code=@exit_code, started_at=@started_at, finished_at=@finished_at WHERE id=@id`)
      .run({ id, status: next.status, output_text: next.output_text ?? null, error_text: next.error_text ?? null, exit_code: next.exit_code ?? null, started_at: next.started_at ?? null, finished_at: next.finished_at ?? null });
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
  searchMemories(query, limit = 20) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return this.listMemories({ limit });
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 8);
    const rows = this.db.prepare('SELECT * FROM memories WHERE approved=1 ORDER BY updated_at DESC LIMIT 500').all().map(r => this._memory(r));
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
    if (task_id) return this.db.prepare('SELECT * FROM messages WHERE task_id=? ORDER BY created_at ASC LIMIT ?').all(task_id, limit).map(r => ({...r, metadata: p(r.metadata_json,{})}));
    return this.db.prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT ?').all(limit).map(r => ({...r, metadata: p(r.metadata_json,{})})).reverse();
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

  stats() {
    const count = (sql) => this.db.prepare(sql).get().n;
    return {
      agents: count('SELECT COUNT(*) n FROM agents'),
      clones: count("SELECT COUNT(*) n FROM agents WHERE type='clone'"),
      tasks: count('SELECT COUNT(*) n FROM tasks'),
      runningTasks: count("SELECT COUNT(*) n FROM tasks WHERE status='running'"),
      memories: count('SELECT COUNT(*) n FROM memories'),
      messages: count('SELECT COUNT(*) n FROM messages'),
    };
  }
}
