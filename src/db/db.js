import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL, -- original | clone
  parent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  cli_command TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'offline', -- offline | idle | busy | error | stopped
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  config_json TEXT NOT NULL DEFAULT '{}',
  clone_index INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | planning | running | completed | failed | cancelled | awaiting_approval
  plan_json TEXT NOT NULL DEFAULT '{}',
  assigned_agent_id TEXT REFERENCES agents(id),
  parent_task_id TEXT REFERENCES tasks(id),
  priority INTEGER NOT NULL DEFAULT 0,
  result_text TEXT,
  error_text TEXT,
  created_by TEXT NOT NULL DEFAULT 'user',
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'queued',
  prompt TEXT,
  output_text TEXT,
  error_text TEXT,
  exit_code INTEGER,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  project TEXT,
  source_type TEXT NOT NULL DEFAULT 'system', -- user|agent|t3|system|task
  source_id TEXT,
  confidence REAL NOT NULL DEFAULT 0.8,
  version INTEGER NOT NULL DEFAULT 1,
  supersedes_id TEXT REFERENCES memories(id),
  sensitive INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_links (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  linked_type TEXT NOT NULL,
  linked_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  from_agent_id TEXT,
  to_agent_id TEXT,
  task_id TEXT REFERENCES tasks(id),
  kind TEXT NOT NULL DEFAULT 'message', -- message|handoff|request|report|system
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'delivered',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audits (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS collab_sessions (
  id TEXT PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  workspace TEXT,
  mode TEXT NOT NULL DEFAULT 'collaborative',
  status TEXT NOT NULL DEFAULT 'planning',
  participants_json TEXT NOT NULL DEFAULT '[]',
  plan_json TEXT NOT NULL DEFAULT '{}',
  memory_ids_json TEXT NOT NULL DEFAULT '[]',
  summary_text TEXT,
  error_text TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS collab_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES collab_sessions(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  channel TEXT NOT NULL DEFAULT 'team', -- team | agent:<id> | dm:<a1>:<a2>
  from_agent_id TEXT,
  to_agent_id TEXT,
  kind TEXT NOT NULL DEFAULT 'message', -- user|plan|assignment|thought|output|question|answer|finding|delegation|review|conflict|decision|control|system|summary
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  session_id TEXT REFERENCES collab_sessions(id) ON DELETE CASCADE,
  agent_id TEXT,
  stream TEXT NOT NULL DEFAULT 'stdout', -- stdout|stderr|system
  chunk TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspace_changes (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES collab_sessions(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  agent_id TEXT,
  run_id TEXT REFERENCES task_runs(id) ON DELETE SET NULL,
  file_path TEXT NOT NULL,
  change_type TEXT NOT NULL DEFAULT 'modified', -- added|modified|deleted
  diff_text TEXT,
  preview_text TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
CREATE INDEX IF NOT EXISTS idx_runs_task ON task_runs(task_id);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project);
CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent_id);
CREATE INDEX IF NOT EXISTS idx_audits_created ON audits(created_at);
CREATE INDEX IF NOT EXISTS idx_collab_sessions_updated ON collab_sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_collab_messages_session ON collab_messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_collab_messages_channel ON collab_messages(session_id, channel);
CREATE INDEX IF NOT EXISTS idx_run_logs_run ON run_logs(run_id, seq);
CREATE INDEX IF NOT EXISTS idx_run_logs_session ON run_logs(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_workspace_changes_session ON workspace_changes(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_run_logs_created ON run_logs(created_at);
`;

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // Concurrent readers (UI polling) while runs stream logs: wait briefly instead of failing with SQLITE_BUSY.
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  ensureColumn(db, 'agents', 'last_seen_at', 'TEXT');
  ensureColumn(db, 'agents', 'auth_status', "TEXT NOT NULL DEFAULT 'unknown'");
  ensureColumn(db, 'agents', 'current_task', 'TEXT');
  ensureColumn(db, 'agents', 'progress', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'tasks', 'workspace', 'TEXT');
  ensureColumn(db, 'tasks', 'session_id', 'TEXT');
  ensureColumn(db, 'tasks', 'paused', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'task_runs', 'session_id', 'TEXT');
  ensureColumn(db, 'task_runs', 'step_id', 'TEXT');
  ensureColumn(db, 'task_runs', 'role', 'TEXT');
  ensureColumn(db, 'task_runs', 'phase', 'TEXT');
  ensureColumn(db, 'task_runs', 'progress', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'task_runs', 'cwd', 'TEXT');
  ensureColumn(db, 'task_runs', 'worktree_path', 'TEXT');
  ensureColumn(db, 'memories', 'expires_at', 'TEXT');
  return db;
}

function ensureColumn(db, table, column, def) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
}

export function now() {
  return new Date().toISOString();
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
}

export function j(value) { return JSON.stringify(value ?? null); }
export function p(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}
