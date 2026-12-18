import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { SkillManager } from '../src/core/skills.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ContextArchiveStore } from '../src/server/archive_port.js';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-taskdel-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const archiveStore = new ContextArchiveStore(path.join(tmp, 'arch.db'));
  const registry = new AgentRegistry(store, { skillManager: new SkillManager(path.join(tmp, 'skills')) });
  store.upsertAgent({
    id: 'opencode', name: 'OpenCode', type: 'original', provider: 'OpenAI', cli_command: 'opencode',
    status: 'idle', capabilities: ['code'], config: {}, auth_status: 'authenticated',
  });
  const orchestrator = new Orchestrator({
    store, registry, archiveStore,
    settings: { port: 0, host: '127.0.0.1', workspaceRoot: tmp, maxClonesPerAgent: 5, maxParallelTasks: 2, taskTimeoutMs: 15000, contextTokenLimit: 100000 },
  });
  const cleanup = () => { archiveStore.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); };
  return { db, store, orchestrator, cleanup };
}

const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;

test('deleting a task removes its history and keeps linked sessions and retries', () => {
  const { db, store, orchestrator, cleanup } = setup();
  try {
    const session = store.createSession({ objective: 'Chat stays', mode: 'single' });
    const task = store.createTask({ objective: 'Old work', status: 'completed', session_id: session.id });
    store.updateSession(session.id, { task_id: task.id });
    const retry = store.createTask({ objective: 'Retry of old work', status: 'failed', parent_task_id: task.id });
    const run = store.createRun({ task_id: task.id, agent_id: 'opencode', status: 'completed', session_id: session.id });
    store.appendRunLog({ run_id: run.id, task_id: task.id, agent_id: 'opencode', chunk: 'log line' });
    store.recordWorkspaceChange({ task_id: task.id, run_id: run.id, file_path: 'a.txt' });
    store.createMessage({ from_agent_id: 't3', to_agent_id: 'opencode', task_id: task.id, content: 'handoff' });
    store.createCollabMessage({ session_id: session.id, task_id: task.id, from_agent_id: 'user', content: 'hello' });

    const res = orchestrator.deleteTask(task.id);
    assert.deepEqual(res, { deleted: true, id: task.id });

    assert.equal(store.getTask(task.id), null);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM task_runs WHERE task_id=?', task.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM run_logs WHERE task_id=?', task.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM workspace_changes WHERE task_id=?', task.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM messages WHERE task_id=?', task.id), 0);

    // The chat session and its messages survive, just unlinked; the retry survives as a root task.
    assert.ok(store.getSession(session.id));
    assert.equal(store.getSession(session.id).task_id, null);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM collab_messages WHERE session_id=?', session.id), 1);
    assert.equal(store.getTask(retry.id).parent_task_id ?? null, null);

    assert.ok(count(db, "SELECT COUNT(*) n FROM audits WHERE action='task.deleted'") >= 1);
  } finally {
    cleanup();
  }
});

test('active tasks cannot be deleted; unknown tasks are 404', () => {
  const { store, orchestrator, cleanup } = setup();
  try {
    const running = store.createTask({ objective: 'Busy', status: 'running' });
    assert.throws(() => orchestrator.deleteTask(running.id), err => err.status === 409);
    assert.ok(store.getTask(running.id));

    // A finished task whose agent process is still registered as running is also protected.
    const finishing = store.createTask({ objective: 'Wrapping up', status: 'completed' });
    orchestrator.activeRuns.set('run_x', { taskId: finishing.id, agentId: 'opencode' });
    assert.throws(() => orchestrator.deleteTask(finishing.id), err => err.status === 409);
    orchestrator.activeRuns.delete('run_x');
    assert.equal(orchestrator.deleteTask(finishing.id).deleted, true);

    assert.throws(() => orchestrator.deleteTask('task_missing'), err => err.status === 404);
  } finally {
    cleanup();
  }
});

test('bulk delete removes finished tasks and keeps active ones', () => {
  const { store, orchestrator, cleanup } = setup();
  try {
    const done = store.createTask({ objective: 'Done', status: 'completed' });
    const failed = store.createTask({ objective: 'Failed', status: 'failed' });
    const waiting = store.createTask({ objective: 'Awaiting approval', status: 'awaiting_approval' });
    const running = store.createTask({ objective: 'Running', status: 'running' });
    store.createTask({ objective: 'Retry child', status: 'cancelled', parent_task_id: done.id });

    const res = orchestrator.deleteFinishedTasks();
    assert.equal(res.deleted, 4);
    assert.equal(res.kept, 1);
    assert.ok(res.ids.includes(done.id) && res.ids.includes(failed.id) && res.ids.includes(waiting.id));
    assert.deepEqual(store.listTasks(100).map(t => t.id), [running.id]);
  } finally {
    cleanup();
  }
});

test('deleting a session removes its chat, runs, logs, tasks and archives', () => {
  const { db, store, orchestrator, cleanup } = setup();
  try {
    const session = store.createSession({ objective: 'Throwaway chat', mode: 'collaborative', status: 'completed' });
    const task = store.createTask({ objective: 'Throwaway chat', status: 'completed', session_id: session.id });
    store.updateSession(session.id, { task_id: task.id });
    const run = store.createRun({ task_id: task.id, agent_id: 'opencode', status: 'completed', session_id: session.id });
    store.appendRunLog({ run_id: run.id, task_id: task.id, session_id: session.id, agent_id: 'opencode', chunk: 'log' });
    store.recordWorkspaceChange({ session_id: session.id, task_id: task.id, run_id: run.id, file_path: 'a.txt' });
    store.createCollabMessage({ session_id: session.id, task_id: task.id, from_agent_id: 'user', content: 'hi' });
    orchestrator.archiveStore.importContext({ session_id: session.id, messages: [{ content: 'old' }] });
    const other = store.createSession({ objective: 'Keep me', status: 'completed' });

    assert.deepEqual(orchestrator.deleteSession(session.id), { deleted: true, id: session.id });
    assert.equal(store.getSession(session.id), null);
    assert.equal(store.getTask(task.id), null);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM collab_messages WHERE session_id=?', session.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM run_logs WHERE session_id=?', session.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM workspace_changes WHERE session_id=?', session.id), 0);
    assert.equal(count(db, 'SELECT COUNT(*) n FROM task_runs WHERE id=?', run.id), 0);
    assert.equal(orchestrator.archiveStore.listForSession(session.id).length, 0);
    assert.ok(store.getSession(other.id));
  } finally {
    cleanup();
  }
});

test('running sessions are protected; bulk clear keeps them; rename trims', () => {
  const { store, orchestrator, cleanup } = setup();
  try {
    const running = store.createSession({ objective: 'Busy', status: 'running' });
    const done = store.createSession({ objective: 'Done', status: 'completed' });
    const failed = store.createSession({ objective: 'Failed', status: 'failed' });
    assert.throws(() => orchestrator.deleteSession(running.id), err => err.status === 409);
    assert.throws(() => orchestrator.deleteSession('sess_missing'), err => err.status === 404);

    // A finished session with a follow-up turn still running is protected too.
    orchestrator.activeRuns.set('run_y', { sessionId: done.id, agentId: 'opencode' });
    assert.throws(() => orchestrator.deleteSession(done.id), err => err.status === 409);
    orchestrator.activeRuns.delete('run_y');

    const res = orchestrator.deleteFinishedSessions();
    assert.equal(res.deleted, 2);
    assert.equal(res.kept, 1);
    assert.ok(res.ids.includes(done.id) && res.ids.includes(failed.id));
    assert.deepEqual(store.listSessions(10).map(s => s.id), [running.id]);

    assert.equal(orchestrator.renameSession(running.id, '   New   name  ').title, 'New name');
    assert.throws(() => orchestrator.renameSession(running.id, '  '), err => err.status === 400);
  } finally {
    cleanup();
  }
});
