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
  const c1 = registry.createClone('codex', { maxClonesPerAgent: 2 });
  const c2 = registry.createClone('codex', { maxClonesPerAgent: 2 });
  assert.equal(c1.type, 'clone');
  assert.equal(c1.parent_id, 'codex');
  assert.equal(c2.id, 'codex-2');
  assert.notEqual(c1.id, c2.id);
  assert.throws(() => registry.createClone('codex', { maxClonesPerAgent: 2 }), /limit/i);
  const removed = registry.removeClone(c1.id);
  assert.equal(removed.removed, c1.id);
  assert.equal(store.getAgent(c1.id), null);
  // sibling still exists
  assert.ok(store.getAgent(c2.id));
});
