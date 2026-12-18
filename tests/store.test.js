import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';

const cleanups = [];
test.after(() => { for (const fn of cleanups) fn(); });

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-test-'));
  const dbPath = path.join(dir, 't3.db');
  const db = openDb(dbPath);
  cleanups.push(() => { try { db.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { store: new Store(db), dbPath };
}

test('memory CRUD and search', () => {
  const { store } = makeStore();
  const m = store.createMemory({ category: 'global', title: 'Repo fact', content: 'T3 uses node sqlite', tags: ['t3','sqlite'], source_type: 'user' });
  assert.equal(m.title, 'Repo fact');
  const got = store.getMemory(m.id);
  assert.equal(got.category, 'global');
  const list = store.searchMemories('sqlite');
  assert.ok(list.some(x => x.id === m.id));
  const upd = store.updateMemory(m.id, { content: 'T3 uses node:sqlite built-in' });
  assert.equal(upd.version, 2);
  store.deleteMemory(m.id);
  assert.equal(store.getMemory(m.id), null);
});

test('memory dedupe by title+content+project', () => {
  const { store } = makeStore();
  const a = store.createMemory({ category: 'projects', title: 'Same', content: 'Same content', project: 'p1' });
  const b = store.createMemory({ category: 'projects', title: 'Same', content: 'Same content', project: 'p1' });
  assert.equal(a.id, b.id);
  assert.equal(b.deduped, true);
});

test('memory rejects obvious secrets', () => {
  const { store } = makeStore();
  assert.throws(() => store.createMemory({ title: 'bad', content: 'api_key=sk-12345678901234567890', category: 'global' }));
});
