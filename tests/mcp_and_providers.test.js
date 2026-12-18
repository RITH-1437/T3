import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { OpenCodeAdapter, openCodeHasStoredCredentials } from '../src/adapters/opencode.js';
import { ClixadAdapter } from '../src/adapters/clixad.js';
import { AgyAdapter } from '../src/adapters/agy.js';
import { resolveTargetMention } from '../src/core/agent_communicator.js';
import { MCPManager } from '../src/core/mcp.js';

test('OpenCode, Clixad, and unified Antigravity/Gemini adapters build clean args and @gemini aliases to agy', () => {
  const oc = new OpenCodeAdapter({ id: 'opencode', cliCommand: 'opencode' });
  const ocW = oc.buildRunArgs('fix bug', { permission: 'write', model: 'anthropic/claude-sonnet' });
  assert.equal(ocW.stdin, 'fix bug');
  assert.ok(ocW.args.includes('run'));
  assert.ok(ocW.args.includes('--auto'));
  assert.ok(ocW.args.includes('--model'));

  const agy = new AgyAdapter({ id: 'agy', cliCommand: 'agy' });
  assert.ok(!agy.buildRunArgs('hi', { permission: 'read' }).args.includes('--mode')); // read-only is enforced by the agy hook
  const m = resolveTargetMention('@gemini check this', [{ id: 'agy', name: 'Antigravity (Gemini)' }]);
  assert.equal(m.targetId, 'agy');
  assert.equal(m.body, 'check this');

  const cd = new ClixadAdapter({ id: 'clixad', cliCommand: 'clixad' });
  assert.deepEqual(cd.buildRunArgs('audit repo').args, ['-p', 'audit repo']);
  assert.deepEqual(cd.buildRunArgs('hi', { oneShot: true }).args, ['ask', 'hi']);
});

test('OpenCode auth detection falls back to stored credentials when auth list is not a TTY', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-openCode-auth-'));
  const file = path.join(dir, 'auth.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ 'github-copilot': { type: 'oauth' } }), 'utf8');
    assert.equal(openCodeHasStoredCredentials([file]), true);

    fs.writeFileSync(file, '{}', 'utf8');
    assert.equal(openCodeHasStoredCredentials([file]), false);

    fs.writeFileSync(file, 'not json', 'utf8');
    assert.equal(openCodeHasStoredCredentials([file]), false);

    assert.equal(openCodeHasStoredCredentials([path.join(dir, 'missing.json')]), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCPManager keeps stored HTTP headers when an edit round-trips the masked public view', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-mcp-headers-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const mcp = new MCPManager(store);

  try {
    const saved = mcp.save({
      name: 'Secure API',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer real-secret', 'X-Api-Key': 'key-123' },
    });
    assert.deepEqual(saved.headers, { Authorization: '***', 'X-Api-Key': '***' });

    const listed = mcp.list().find(s => s.id === saved.id);
    assert.deepEqual(listed.headers, { Authorization: '***', 'X-Api-Key': '***' });

    // An edit form sends the listed (masked) object back.
    mcp.save({ ...listed, name: 'Secure API (renamed)' });
    const stored = mcp.get(saved.id);
    assert.equal(stored.name, 'Secure API (renamed)');
    assert.deepEqual(stored.headers, { Authorization: 'Bearer real-secret', 'X-Api-Key': 'key-123' });

    // An empty value removes a single header; omitted ones are preserved.
    mcp.save({ ...mcp.list().find(s => s.id === saved.id), headers: { 'X-Api-Key': '' } });
    assert.deepEqual(mcp.get(saved.id).headers, { Authorization: 'Bearer real-secret' });
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('MCPManager connects to a real stdio MCP server, lists tools, and calls a tool via JSON-RPC 2.0', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-mcp-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const mcp = new MCPManager(store);

  // Create a minimal real stdio JSON-RPC MCP server script
  const serverScript = path.join(tmp, 'mock-mcp.cjs');
  fs.writeFileSync(serverScript, `
    let buf = '';
    process.stdin.on('data', d => {
      buf += d.toString();
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-mcp', version: '1.0' } } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_upper', description: 'Uppercase text' }] } }) + '\\n');
        } else if (msg.method === 'tools/call') {
          const text = String(msg.params?.arguments?.text || '').toUpperCase();
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } }) + '\\n');
        }
      }
    });
  `, 'utf8');

  try {
    const saved = mcp.save({
      name: 'Local Echo MCP',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
    });
    assert.equal(saved.id, 'local-echo-mcp');

    const conn = await mcp.connect(saved.id);
    assert.equal(conn.ok, true);
    assert.equal(conn.tools.length, 1);
    assert.equal(conn.tools[0].name, 'echo_upper');

    const call = await mcp.callTool(saved.id, 'echo_upper', { text: 'hello t3' });
    assert.equal(call.ok, true);
    assert.equal(call.result.content[0].text, 'HELLO T3');

    mcp.remove(saved.id);
    assert.equal(mcp.list().length, 0);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
