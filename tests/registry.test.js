import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';

const cleanups = [];
test.after(() => { for (const fn of cleanups) fn(); });

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-test-'));
  const dbPath = path.join(dir, 't3.db');
  const db = openDb(dbPath);
  cleanups.push(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { store: new Store(db), dbPath };
}

test('registry creates and removes clones with isolation and limits', () => {
  const { store } = makeStore();
  const registry = new AgentRegistry(store);
  registry.ensureOriginalAgents();
  const c1 = registry.createClone('opencode', { maxClonesPerAgent: 2 });
  const c2 = registry.createClone('opencode', { maxClonesPerAgent: 2 });
  assert.equal(c1.type, 'clone');
  assert.equal(c1.parent_id, 'opencode');
  assert.equal(c2.id, 'opencode-2');
  assert.notEqual(c1.id, c2.id);
  assert.throws(() => registry.createClone('opencode', { maxClonesPerAgent: 2 }), /limit/i);
  const removed = registry.removeClone(c1.id);
  assert.equal(removed.removed, c1.id);
  assert.equal(store.getAgent(c1.id), null);
  // sibling still exists
  assert.ok(store.getAgent(c2.id));
});

test('startup removes agents that are no longer supported, with their clones', () => {
  const { store } = makeStore();
  for (const id of ['codex', 'clixad']) {
    store.upsertAgent({ id, name: id, type: 'original', provider: 'old', cli_command: id, status: 'idle', capabilities: [], config: {} });
  }
  store.upsertAgent({ id: 'codex-1', name: 'Codex Clone 1', type: 'clone', parent_id: 'codex', provider: 'old', cli_command: 'codex', status: 'idle', capabilities: [], config: {}, clone_index: 1 });
  const registry = new AgentRegistry(store);
  const ids = registry.ensureOriginalAgents().map(a => a.id);
  for (const gone of ['codex', 'clixad', 'codex-1']) assert.ok(!ids.includes(gone), `${gone} should be removed`);
  assert.deepEqual(['agy', 'claude', 'opencode'].filter(id => ids.includes(id)), ['agy', 'claude', 'opencode']);
});
