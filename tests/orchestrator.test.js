import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';

function makeStore() {
  const dir = path.resolve('./data/test-tmp');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, `t3-test-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  const db = openDb(dbPath);
  return { store: new Store(db) };
}

test('planner creates parallel steps and requires approval for dangerous objective', () => {
  const { store } = makeStore();
  const registry = new AgentRegistry(store);
  registry.ensureOriginalAgents();
  const orch = new Orchestrator({ store, registry, settings: { maxClonesPerAgent: 5, maxParallelTasks: 3, taskTimeoutMs: 1000, requireCommandApproval: true, workspaceRoot: process.cwd() } });

  const plan = orch.planObjective('Analyze architecture and review code', { mode: 'parallel', agentIds: ['codex','claude'] });
  assert.equal(plan.mode, 'parallel');
  assert.equal(plan.steps.filter(s => s.kind === 'execute').length, 2);
  assert.ok(plan.steps.some(s => s.kind === 'consolidate'));

  const dangerous = orch.planObjective('please run rm -rf /', { mode: 'single', agentIds: ['codex'] });
  assert.equal(dangerous.requiresApproval, true);
  assert.equal(dangerous.safety.safe, false);
});
