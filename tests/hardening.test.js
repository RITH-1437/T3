import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { BaseCLIAdapter, resolveInvocation } from '../src/adapters/base.js';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { AgyAdapter } from '../src/adapters/agy.js';
import { createServer } from '../src/server/index.js';
import { createRequestGuard } from '../src/server/security.js';

/** Real `node -e` child processes standing in for agent CLIs. */
class NodeProcessAdapter extends BaseCLIAdapter {
  constructor(def, scriptBody) { super(def); this.scriptBody = scriptBody; }
  detect() { return { id: this.id, installed: true, path: process.execPath, version: process.version, helpOk: true, helpPreview: '', authStatus: 'authenticated' }; }
  buildRunArgs(prompt) { return { args: ['-e', this.scriptBody], stdin: String(prompt || '') }; }
}

function harness(scripts, settingsOverride = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-hard-'));
  const workspace = path.join(tmp, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), '# repo\n');
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const registry = new AgentRegistry(store);
  for (const [id, script] of Object.entries(scripts)) {
    registry.adapters.set(id, new NodeProcessAdapter(registry.adapters.get(id).definition, script));
  }
  registry.ensureOriginalAgents();
  const settings = { port: 0, host: '127.0.0.1', workspaceRoot: workspace, requireCommandApproval: true, maxClonesPerAgent: 5, maxParallelTasks: 3, taskTimeoutMs: 20000, ...settingsOverride };
  const orchestrator = new Orchestrator({ store, registry, settings });
  return { tmp, workspace, db, store, registry, orchestrator, settings };
}

async function waitFor(pred, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await pred();
    if (v) return v;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for condition');
}

const ECHO = `let i='';process.stdin.on('data',d=>i+=d);process.stdin.on('end',()=>console.log('ok'));`;

function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function wsUpgrade(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers,
    } });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => (e.code === 'ECONNRESET' ? resolve('reset') : reject(e)));
    req.end();
  });
}

test('server refuses cross-site, rebinding, and non-JSON requests; WS checks Origin; preview is scoped', async () => {
  const h = harness({ codex: ECHO, claude: ECHO, agy: ECHO });
  const server = createServer({ store: h.store, registry: h.registry, orchestrator: h.orchestrator, settings: h.settings });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  try {
    const body = JSON.stringify({ objective: 'say hi', mode: 'single', agentIds: ['codex'] });
    const json = { 'Content-Type': 'application/json', Host: host };

    // Drive-by from another website
    assert.equal((await rawRequest(port, { method: 'POST', path: '/api/tasks', headers: { ...json, Origin: 'https://evil.example' }, body })).status, 403);
    // Sandboxed iframe (e.g. a previewed agent-written HTML file)
    assert.equal((await rawRequest(port, { method: 'POST', path: '/api/tasks', headers: { ...json, Origin: 'null' }, body })).status, 403);
    // DNS rebinding: attacker hostname resolving to 127.0.0.1
    assert.equal((await rawRequest(port, { path: '/api/settings', headers: { Host: `attacker.example:${port}` } })).status, 421);
    // Simple-form CSRF body
    assert.equal((await rawRequest(port, { method: 'POST', path: '/api/memories', headers: { Host: host, 'Content-Type': 'text/plain' }, body })).status, 415);
    // Same-origin UI request works
    const ok = await rawRequest(port, { method: 'PUT', path: '/api/settings', headers: { ...json, Origin: `http://${host}` }, body: JSON.stringify({ maxParallelTasks: 99 }) });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).maxParallelTasks, 16, 'settings are clamped');
    assert.match(ok.headers['content-security-policy'], /script-src 'self'/);

    // Cross-site WebSocket hijacking
    assert.notEqual(await wsUpgrade(port, { Host: host, Origin: 'https://evil.example' }), 101);
    assert.equal(await wsUpgrade(port, { Host: host, Origin: `http://${host}` }), 101);

    // File preview cannot be pointed at an arbitrary directory
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 't3-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
    const leak = await rawRequest(port, { path: `/api/workspace/file?path=secret.txt&workspace=${encodeURIComponent(outside)}`, headers: { Host: host } });
    assert.equal(leak.status, 403);
    const fine = await rawRequest(port, { path: '/api/workspace/file?path=README.md', headers: { Host: host } });
    assert.equal(fine.status, 200);
  } finally {
    await server.shutdown();
    h.db.close();
  }
});

test('auth token is enforced when configured', async () => {
  const guard = createRequestGuard({ host: '0.0.0.0', authToken: 's3cret-token' });
  const req = (headers) => ({ method: 'GET', headers: { host: '192.168.1.5:7433', ...headers } });
  assert.equal(guard.check(req({})).status, 401);
  assert.equal(guard.check(req({ authorization: 'Bearer s3cret-token' })).ok, true);
  assert.equal(guard.check(req({ cookie: 't3_token=s3cret-token' })).ok, true);
  assert.equal(guard.check(req({ cookie: 't3_token=wrong' })).status, 401);
});

test('a question asked while holding the only execution slot does not deadlock', async () => {
  const asker = `let i='';process.stdin.on('data',d=>i+=d);process.stdin.on('end',()=>{console.log('working');console.log('[QUESTION @claude] Which module format?');});`;
  const answerer = `let i='';process.stdin.on('data',d=>i+=d);process.stdin.on('end',()=>console.log('Use ESM.'));`;
  const h = harness({ codex: asker, claude: answerer, agy: ECHO }, { maxParallelTasks: 1 });
  try {
    const task = await h.orchestrator.submitObjective({ objective: 'Check module format', mode: 'single', agentIds: ['codex'] });
    const done = await waitFor(() => {
      const t = h.store.getTask(task.id);
      return ['completed', 'failed', 'cancelled'].includes(t.status) ? t : null;
    }, 20000);
    assert.equal(done.status, 'completed');
    const answers = h.store.listCollabMessages({ session_id: task.session_id }).filter(m => m.kind === 'answer');
    assert.ok(answers.some(m => /Use ESM/.test(m.content)), 'claude answered the question');
    assert.equal(h.store.getAgent('codex').status, 'idle');
    assert.equal(h.store.getAgent('claude').status, 'idle');
  } finally {
    h.db.close();
  }
});

test('a task whose every step fails is reported as failed, and dependents are skipped', async () => {
  const boom = `process.stdin.resume();process.stdin.on('end',()=>{console.error('boom');process.exit(3);});`;
  const h = harness({ codex: boom, claude: boom, agy: boom });
  try {
    const task = await h.orchestrator.submitObjective({ objective: 'Do the thing', mode: 'review', agentIds: ['codex', 'claude'] });
    const done = await waitFor(() => {
      const t = h.store.getTask(task.id);
      return ['completed', 'failed', 'cancelled'].includes(t.status) ? t : null;
    });
    assert.equal(done.status, 'failed');
    const review = done.plan.steps.find(s => s.kind === 'review');
    assert.equal(review.status, 'skipped', 'review is skipped when the work it reviews failed');
  } finally {
    h.db.close();
  }
});

test('auto-spawned shadow clones are removed when their session ends', async () => {
  const h = harness({ codex: ECHO, claude: ECHO, agy: ECHO });
  try {
    const task = await h.orchestrator.submitObjective({ objective: 'Parallel thing', mode: 'parallel', agentIds: ['codex'], cloneCount: 2 });
    assert.equal(h.registry.list().filter(a => a.type === 'clone').length, 2);
    await waitFor(() => h.store.getTask(task.id).status === 'completed');
    await waitFor(() => h.registry.list().filter(a => a.type === 'clone').length === 0);
  } finally {
    h.db.close();
  }
});

test('CLI adapters: prompts go over stdin, write steps get edit permission, cmd shims refuse unsafe args', () => {
  const claude = new ClaudeAdapter({ id: 'claude', cliCommand: 'claude' }).buildRunArgs('-rf "x" & calc\nline2', { permission: 'write' });
  assert.equal(claude.stdin, '-rf "x" & calc\nline2');
  assert.ok(!claude.args.includes('-rf "x" & calc\nline2'));
  assert.deepEqual(claude.args.slice(claude.args.indexOf('--permission-mode'), claude.args.indexOf('--permission-mode') + 2), ['--permission-mode', 'acceptEdits']);
  assert.ok(!new ClaudeAdapter({ id: 'claude', cliCommand: 'claude' }).buildRunArgs('x', { permission: 'read' }).args.includes('--permission-mode'));

  const codexW = new CodexAdapter({ id: 'codex', cliCommand: 'codex' }).buildRunArgs('x', { permission: 'write' }).args;
  assert.ok(codexW.includes('--skip-git-repo-check'));
  assert.equal(codexW[codexW.indexOf('--sandbox') + 1], 'workspace-write');
  const codexR = new CodexAdapter({ id: 'codex', cliCommand: 'codex' }).buildRunArgs('x', {}).args;
  assert.equal(codexR[codexR.indexOf('--sandbox') + 1], 'read-only');

  const agyW = new AgyAdapter({ id: 'agy', cliCommand: 'agy' }).buildRunArgs('-rf "x"', { permission: 'write' }).args;
  assert.deepEqual(agyW.slice(0, 2), ['--mode', 'accept-edits']);
  assert.ok(agyW.includes('--output-format'));
  assert.ok(agyW.includes('--disable-slash-commands'));
  assert.equal(agyW[agyW.length - 1], '--print=-rf "x"');
  const agyR = new AgyAdapter({ id: 'agy', cliCommand: 'agy' }).buildRunArgs('x', { permission: 'read' }).args;
  assert.ok(!agyR.includes('--mode')); // plan mode is a no-op in print mode; the read-only hook enforces it
  assert.equal(agyR[agyR.length - 1], '--print=x');

  if (process.platform === 'win32') {
    assert.throws(() => resolveInvocation('agy', 'C:\\bin\\agy.cmd', ['--print', 'hi & calc']), /metacharacters/);
    assert.equal(resolveInvocation('codex', 'C:\\bin\\codex.cmd', ['exec', '-']).cmd, 'cmd.exe');
  }
});

test('session history endpoints return the most recent items in chronological order', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-store-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  try {
    const s = store.createSession({ objective: 'x' });
    for (let i = 0; i < 30; i++) store.createCollabMessage({ session_id: s.id, content: `m${i}` });
    const latest = store.listCollabMessages({ session_id: s.id, limit: 5 }).map(m => m.content);
    assert.deepEqual(latest, ['m25', 'm26', 'm27', 'm28', 'm29']);
  } finally {
    db.close();
  }
});
