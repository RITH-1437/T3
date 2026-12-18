import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { AGENT_DEFINITIONS } from '../src/core/config.js';
import { BaseCLIAdapter, resolveInvocation } from '../src/adapters/base.js';
import { killProcessTree } from '../src/core/utils.js';

const OPENCODE = AGENT_DEFINITIONS.find(a => a.id === 'opencode');

class FakeAdapter extends BaseCLIAdapter {
  constructor(def, { path: cliPath = process.execPath, authStatus = 'unauthorized', loginArgs = ['login'] } = {}) {
    super(def);
    this.cliPath = cliPath;
    this.authStatus = authStatus;
    this.loginArgs = loginArgs;
  }
  detect() {
    return { id: this.id, installed: true, path: this.cliPath, version: 'test', helpOk: true, helpPreview: '', authStatus: this.authStatus };
  }
  getLoginArgs() { return this.loginArgs; }
}

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-oauth-'));
  const db = openDb(path.join(dir, 't3.db'));
  return { store: new Store(db), db, dir };
}

test('OAuth login reports spawn failure instead of a false success, and clears pending state', async () => {
  const missing = path.join(os.tmpdir(), `t3-no-such-cli-${Date.now()}.exe`);
  const adapter = new FakeAdapter(OPENCODE, { path: missing });
  const completed = [];
  const res = await adapter.startOAuthLogin({ cwd: os.tmpdir(), onComplete: (info) => completed.push(info) });
  assert.equal(res.ok, false);
  assert.equal(res.started, false);
  assert.match(res.error, /Failed to start opencode login/);
  assert.equal(adapter._pendingLogin, null);
  assert.equal(completed.length, 1, 'completion callback fires exactly once');
  assert.equal(completed[0].ok, false);
});

test('OAuth login extracts a clean URL assembled from split OSC-8 chunks', async () => {
  const url = 'https://example.com/oauth/verify?code=abc123';
  const script = `process.stdout.write('\\x1b]8;;${url}\\x07Open me');setTimeout(()=>process.stdout.write('\\nPaste code here: '),40);setInterval(()=>{},1000);`;
  const adapter = new FakeAdapter(OPENCODE, { loginArgs: ['-e', script] });
  try {
    const res = await adapter.startOAuthLogin({ cwd: os.tmpdir() });
    assert.equal(res.ok, true);
    assert.equal(res.authUrl, url);
    assert.equal(res.needsCode, true);
    assert.doesNotMatch(res.output, /\x1b/);
    assert.ok(adapter._pendingLogin?.child, 'interactive process remains pending for code submission');
  } finally {
    try { killProcessTree(adapter._pendingLogin?.child); } catch {}
    adapter._pendingLogin = null;
  }
});

test('login, code submission and logout sync auth status across original and clones', async () => {
  const { store, db, dir } = makeStore();
  const adapter = new FakeAdapter(OPENCODE);
  const registry = new AgentRegistry(store);
  registry.adapters.set('opencode', adapter);
  registry.ensureOriginalAgents();
  const clone = registry.createClone('opencode', { maxClonesPerAgent: 2 });
  assert.equal(store.getAgent('opencode').auth_status, 'unauthorized');
  assert.equal(store.getAgent(clone.id).auth_status, 'unauthorized');

  const updates = [];
  adapter.authStatus = 'authenticated';
  adapter.startOAuthLogin = async ({ onComplete } = {}) => {
    onComplete?.({ ok: true });
    return { ok: true, started: true };
  };
  adapter.submitOAuthCode = async () => ({ ok: true, authStatus: 'authenticated' });
  await registry.loginAgent(clone.id, { onUpdate: (a) => updates.push(a.id) });
  assert.equal(store.getAgent('opencode').auth_status, 'authenticated');
  assert.equal(store.getAgent(clone.id).auth_status, 'authenticated');
  assert.ok(updates.includes('opencode') && updates.includes(clone.id));

  adapter.logout = () => { adapter.authStatus = 'unauthorized'; return { ok: true }; };
  registry.logoutAgent('opencode');
  assert.equal(store.getAgent(clone.id).auth_status, 'unauthorized');

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('resolveInvocation keeps fixed login/logout arguments safe on cmd shims', () => {
  const inv = resolveInvocation('opencode.cmd', 'C:\\bin\\opencode.cmd', ['login']);
  assert.deepEqual(inv.args, ['/d', '/s', '/c', 'C:\\bin\\opencode.cmd', 'login']);
  assert.throws(() => resolveInvocation('opencode.cmd', 'C:\\bin\\opencode.cmd', ['login&calc']), /Refusing to pass an argument/);
});

test('Re-OAuth proceeds to fresh login even if best-effort logout exits non-zero (already signed out)', async () => {
  const url = 'https://auth.openai.com/opencode/device';
  const script = `process.stdout.write('Open ${url}\\nCode: ABCD-12345\\n');setInterval(()=>{},1000);`;
  const adapter = new FakeAdapter(OPENCODE, { loginArgs: ['-e', script] });
  adapter.logout = () => ({ ok: false, exitCode: 1, output: 'Not currently logged in' });
  try {
    const res = await adapter.startOAuthLogin({ cwd: os.tmpdir(), reauth: true });
    assert.equal(res.ok, true);
    assert.equal(res.reauth, true);
    assert.equal(res.authUrl, url);
    assert.equal(res.deviceCode, 'ABCD-12345');
    assert.equal(res.needsCode, false);
  } finally {
    try { killProcessTree(adapter._pendingLogin?.child); } catch {}
    adapter._pendingLogin = null;
  }
});
