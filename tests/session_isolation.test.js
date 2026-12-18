import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';

function makeHarness(maxClonesPerAgent = 3) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-iso-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const registry = new AgentRegistry(store);
  store.upsertAgent({
    id: 'claude',
    name: 'Claude Code',
    type: 'original',
    provider: 'Anthropic',
    cli_command: 'claude',
    status: 'idle',
    capabilities: ['code'],
    config: {},
    auth_status: 'authenticated',
  });
  store.upsertAgent({
    id: 'opencode',
    name: 'OpenCode',
    type: 'original',
    provider: 'OpenAI',
    cli_command: 'opencode',
    status: 'idle',
    capabilities: ['code'],
    config: {},
    auth_status: 'authenticated',
  });
  const settings = {
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: tmp,
    maxClonesPerAgent,
    maxParallelTasks: 4,
    taskTimeoutMs: 10000,
    contextTokenLimit: 400000,
  };
  const orchestrator = new Orchestrator({ store, registry, settings });
  return { tmp, db, store, registry, orchestrator };
}

test('different sessions never run on the same agent instance simultaneously', async () => {
  const { tmp, db, store, orchestrator } = makeHarness(2);
  try {
    const sessA = store.createSession({ objective: 'Session A', mode: 'single', workspace: tmp });
    const sessB = store.createSession({ objective: 'Session B', mode: 'single', workspace: tmp });

    // Session A acquires @claude
    const rA = orchestrator._resolveSessionIsolatedAgent('claude', sessA.id);
    assert.equal(rA.ok, true);
    assert.equal(rA.agent.id, 'claude');
    assert.equal(rA.isolated, false);

    // Session B requesting @claude while Session A owns it must get an isolated shadow clone (@claude-1)
    const rB = orchestrator._resolveSessionIsolatedAgent('claude', sessB.id);
    assert.equal(rB.ok, true);
    assert.equal(rB.isolated, true);
    assert.equal(rB.reason, 'spawned_clone');
    assert.equal(rB.agent.id, 'claude-1');
    assert.notEqual(rB.agent.id, rA.agent.id);

    // _pickAgents for a new session should prefer free @opencode over leased @claude
    const originals = store.listAgents().filter(a => a.type === 'original');
    const picked = orchestrator._pickAgents('plan architecture', originals, 'single');
    assert.ok(!picked.includes('claude'), `Expected leased @claude to be avoided, got ${picked}`);
    assert.ok(picked.includes('opencode'));

    // Releasing Session A's lease frees @claude again
    orchestrator._releaseSessionLeases(sessA.id);
    const rC = orchestrator._resolveSessionIsolatedAgent('claude', sessB.id);
    assert.equal(rC.ok, true);
    assert.equal(rC.agent.id, 'claude');
    assert.equal(rC.isolated, false);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('falls back to another free agent or blocks cleanly when clones are disabled', async () => {
  const { tmp, db, store, orchestrator } = makeHarness(0);
  try {
    const sessA = store.createSession({ objective: 'Session A', mode: 'single', workspace: tmp });
    const sessB = store.createSession({ objective: 'Session B', mode: 'single', workspace: tmp });
    const sessC = store.createSession({ objective: 'Session C', mode: 'single', workspace: tmp });

    const rA = orchestrator._resolveSessionIsolatedAgent('claude', sessA.id);
    assert.equal(rA.ok, true);
    assert.equal(rA.agent.id, 'claude');

    // With maxClonesPerAgent = 0, Session B falls back to free @opencode instead of sharing @claude
    const rB = orchestrator._resolveSessionIsolatedAgent('claude', sessB.id);
    assert.equal(rB.ok, true);
    assert.equal(rB.isolated, true);
    assert.equal(rB.reason, 'alternate_agent');
    assert.equal(rB.agent.id, 'opencode');

    // Now both @claude (sessA) and @opencode (sessB) are busy in other sessions; Session C must NOT double-book
    const rC = orchestrator._resolveSessionIsolatedAgent('claude', sessC.id);
    assert.equal(rC.ok, false);
    assert.equal(rC.reason, 'agent_busy_other_session');
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
