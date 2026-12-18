import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store, settlePlanSteps } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { SkillManager } from '../src/core/skills.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ContextArchiveStore } from '../src/server/archive_port.js';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-restart-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const archiveStore = new ContextArchiveStore(path.join(tmp, 'arch.db'));
  const registry = new AgentRegistry(store, { skillManager: new SkillManager(path.join(tmp, 'skills')) });
  store.upsertAgent({
    id: 'claude', name: 'Claude Code', type: 'original', provider: 'Anthropic', cli_command: 'claude',
    status: 'idle', capabilities: ['code'], config: {}, auth_status: 'authenticated',
  });
  const cleanup = () => { archiveStore.close(); db.close(); fs.rmSync(tmp, { recursive: true, force: true }); };
  return { tmp, store, registry, archiveStore, cleanup };
}

const plan = () => ({
  mode: 'collaborative',
  steps: [
    { id: 's1', kind: 'audit', status: 'completed', agentId: 'claude', progress: 100 },
    { id: 's2', kind: 'execute', status: 'running', agentId: 'claude', progress: 10 },
    { id: 's3', kind: 'test', status: 'pending', agentId: 'claude', progress: 0 },
    { id: 's4', kind: 'consolidate', status: 'pending', agentId: 't3', progress: 0 },
  ],
});

test('settlePlanSteps fails running steps and cancels waiting ones', () => {
  const { plan: settled, changed } = settlePlanSteps(plan(), 'boom');
  assert.equal(changed, 3);
  assert.deepEqual(settled.steps.map(s => s.status), ['completed', 'failed', 'cancelled', 'cancelled']);
  assert.equal(settled.steps[1].error, 'boom');
  assert.equal(settlePlanSteps(settled).changed, 0);
});

test('restart recovery settles plan steps and tells the chat which run was cut off', () => {
  const { store, cleanup } = setup();
  try {
    const task = store.createTask({ objective: 'Build it', status: 'running', plan: plan() });
    const live = store.createSession({ objective: 'Build it', status: 'running', plan: plan(), task_id: task.id });
    // A session that already failed earlier but kept stale steps (the bug seen in the UI).
    const stale = store.createSession({ objective: 'hi', status: 'failed', plan: plan() });
    store.createRun({ task_id: task.id, session_id: stale.id, agent_id: 'claude', status: 'running', role: 'Follow-up Turn' });
    store.updateAgentStatus('claude', 'busy', { current_task: 'Follow-up Turn', progress: 10 });

    const rec = store.recoverInterruptedWork();
    assert.equal(rec.sessions, 1);
    assert.equal(rec.runs, 1);
    assert.ok(rec.steps >= 9); // 3 steps each in task, live session and stale session

    for (const s of [store.getSession(live.id), store.getSession(stale.id), store.getTask(task.id)]) {
      assert.equal(s.status, 'failed');
      assert.deepEqual(s.plan.steps.map(st => st.status), ['completed', 'failed', 'cancelled', 'cancelled']);
    }
    assert.equal(store.getAgent('claude').status, 'idle');

    const notices = store.listCollabMessages({ session_id: stale.id }).filter(m => m.metadata?.reason === 'server_restart');
    assert.equal(notices.length, 1);
    assert.ok(notices[0].content.includes('@claude'));
    assert.ok(notices[0].content.includes('Follow-up Turn'));

    // Running recovery again changes nothing and posts no duplicate notice.
    const again = store.recoverInterruptedWork();
    assert.deepEqual([again.tasks, again.runs, again.sessions, again.steps], [0, 0, 0, 0]);
    assert.equal(store.listCollabMessages({ session_id: stale.id }).filter(m => m.metadata?.reason === 'server_restart').length, 1);
  } finally {
    cleanup();
  }
});

test('Stop on a finished session aborts its follow-up runs but keeps the outcome', () => {
  const { tmp, store, registry, archiveStore, cleanup } = setup();
  try {
    const orchestrator = new Orchestrator({
      store, registry, archiveStore,
      settings: { port: 0, host: '127.0.0.1', workspaceRoot: tmp, maxClonesPerAgent: 5, maxParallelTasks: 2, taskTimeoutMs: 15000, contextTokenLimit: 100000 },
    });
    const session = store.createSession({ objective: 'Done already', status: 'completed' });
    const controller = new AbortController();
    orchestrator.activeRuns.set('run_followup', { controller, agentId: 'claude', sessionId: session.id });
    orchestrator.activeRuns.set('run_other', { controller: new AbortController(), agentId: 'claude', sessionId: 'sess_other' });

    const after = orchestrator.stopSession(session.id);
    assert.equal(after.status, 'completed');
    assert.equal(controller.signal.aborted, true);
    assert.equal(orchestrator.activeRuns.has('run_followup'), false);
    assert.equal(orchestrator.activeRuns.has('run_other'), true);
  } finally {
    cleanup();
  }
});
