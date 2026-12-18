import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';

const cleanups = [];
test.after(() => { for (const fn of cleanups) fn(); });

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-test-'));
  const dbPath = path.join(dir, 't3.db');
  const db = openDb(dbPath);
  cleanups.push(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { store: new Store(db) };
}

test('planner creates parallel steps and requires approval for dangerous objective', () => {
  const { store } = makeStore();
  const registry = new AgentRegistry(store);
  registry.ensureOriginalAgents();
  const orch = new Orchestrator({ store, registry, settings: { maxClonesPerAgent: 5, maxParallelTasks: 3, taskTimeoutMs: 1000, requireCommandApproval: true, workspaceRoot: process.cwd() } });

  const plan = orch.planObjective('Analyze architecture and review code', { mode: 'parallel', agentIds: ['opencode','claude'] });
  assert.equal(plan.mode, 'parallel');
  assert.equal(plan.steps.filter(s => s.kind === 'execute').length, 2);
  assert.ok(plan.steps.some(s => s.kind === 'consolidate'));

  const dangerous = orch.planObjective('please run rm -rf /', { mode: 'single', agentIds: ['opencode'] });
  assert.equal(dangerous.requiresApproval, true);
  assert.equal(dangerous.safety.safe, false);
});
