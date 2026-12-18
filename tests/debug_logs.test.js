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
import { DebugLogger } from '../src/core/logger.js';
import { createServer } from '../src/server/index.js';

function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function harness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-debug-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const registry = new AgentRegistry(store);
  const settings = { port: 0, host: '127.0.0.1', workspaceRoot: tmp, logLevel: 'info' };
  const orchestrator = new Orchestrator({ store, registry, settings });
  return { tmp, db, store, registry, settings, orchestrator };
}

test('debug logger filters by level, caps history, and redacts secrets', () => {
  const logger = new DebugLogger('warn', 10);
  assert.equal(logger.debug('hidden debug line'), null);
  assert.equal(logger.info('hidden info line'), null);
  logger.warn('url?token=sk-abc123def456ghi');
  logger.error('auth failed', { authorization: 'Bearer abcdef123456' });
  const all = logger.list({ level: 'debug' });
  assert.equal(all.length, 2);
  const text = JSON.stringify(all);
  assert.doesNotMatch(text, /sk-abc123def456ghi/);
  assert.doesNotMatch(text, /abcdef123456/);
  assert.match(text, /REDACTED/);

  logger.setLevel('error');
  assert.equal(logger.debug('hidden after raise'), null);
  assert.equal(logger.warn('hidden after raise'), null);
  assert.equal(logger.list({ level: 'debug' }).length, 2, 'existing history stays until cleared');
  assert.equal(logger.list({ level: 'warn' }).length, 2, 'warn+ includes errors too');
  assert.equal(logger.getLevel(), 'error');
  logger.setLevel('bogus');
  assert.equal(logger.getLevel(), 'error');

  const meta = DebugLogger.eventMeta({ message: 'hello', count: 2, nested: { secret: 'x' }, list: [1, 2] });
  assert.equal(meta.message, 'hello');
  assert.equal(meta.count, 2);
  assert.equal(meta.nested, '{secret}');
  assert.equal(meta.list, '[2 item(s)]');

  const capped = new DebugLogger('debug', 10);
  for (let i = 0; i < 25; i++) capped.info(`line ${i}`);
  assert.equal(capped.list({ level: 'debug', limit: 100 }).length, 10);
  capped.clear();
  assert.equal(capped.list().length, 0);
});

test('Settings log level and redacted debug log API work end-to-end', async () => {
  const h = harness();
  const server = createServer({ store: h.store, registry: h.registry, orchestrator: h.orchestrator, settings: h.settings });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const headers = {
    'Content-Type': 'application/json',
    Host: `127.0.0.1:${port}`,
    Origin: `http://127.0.0.1:${port}`,
  };
  try {
    const bad = await rawRequest(port, { method: 'PUT', path: '/api/settings', headers, body: JSON.stringify({ logLevel: 'verbose' }) });
    assert.equal(bad.status, 400);
    assert.match(bad.body, /logLevel must be debug\|info\|warn\|error/);

    const set = await rawRequest(port, { method: 'PUT', path: '/api/settings', headers, body: JSON.stringify({ logLevel: 'debug' }) });
    assert.equal(set.status, 200);
    assert.equal(JSON.parse(set.body).logLevel, 'debug');
    assert.equal(server.logger.getLevel(), 'debug');

    const logs = await rawRequest(port, { path: '/api/logs?level=debug&token=topsecret-value&limit=100', headers });
    assert.equal(logs.status, 200);
    const parsed = JSON.parse(logs.body);
    assert.equal(parsed.level, 'debug');
    assert.ok(parsed.entries.some(e => e.message === 'settings.updated'), 'settings change is logged');
    assert.ok(parsed.entries.some(e => e.message === 'http.request'), 'API calls are logged at debug level');
    assert.doesNotMatch(logs.body, /topsecret-value/, 'query strings never enter the log');

    const errors = await rawRequest(port, { path: '/api/logs?level=error', headers });
    assert.ok(JSON.parse(errors.body).entries.every(e => e.level === 'error'));

    const cleared = await rawRequest(port, { method: 'DELETE', path: '/api/logs', headers });
    assert.equal(cleared.status, 200);
    const after = JSON.parse((await rawRequest(port, { path: '/api/logs?level=debug', headers })).body);
    assert.ok(!after.entries.some(e => e.message === 'settings.updated'), 'clear removes earlier entries');
    assert.ok(after.entries.some(e => e.message === 'logs.cleared'));

    const toWarn = await rawRequest(port, { method: 'PUT', path: '/api/settings', headers, body: JSON.stringify({ logLevel: 'warn' }) });
    assert.equal(toWarn.status, 200);
    assert.equal(server.logger.getLevel(), 'warn');
    await rawRequest(port, { method: 'DELETE', path: '/api/logs', headers });
    await rawRequest(port, { path: '/api/settings', headers });
    const quiet = JSON.parse((await rawRequest(port, { path: '/api/logs?level=debug', headers })).body);
    assert.ok(!quiet.entries.some(e => e.message === 'http.request'), 'raising the level stops recording debug calls');
  } finally {
    await server.shutdown();
    h.db.close();
    fs.rmSync(h.tmp, { recursive: true, force: true });
  }
});
