import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { BaseCLIAdapter } from '../src/adapters/base.js';
import { createServer } from '../src/server/index.js';

/**
 * Real child-process CLI adapter powered by `node -e` so tests spawn genuine OS processes,
 * stream real stdout/stderr chunks, write real files, and honor real cancellation/timeouts.
 */
class NodeProcessAdapter extends BaseCLIAdapter {
  constructor(def, scriptBody) {
    super(def);
    this.scriptBody = scriptBody;
  }

  detect() {
    return {
      id: this.id,
      installed: true,
      path: process.execPath,
      version: process.version,
      helpOk: true,
      helpPreview: 'Real Node CLI test harness',
      authStatus: 'authenticated',
    };
  }

  buildRunArgs(prompt) {
    return {
      args: ['-e', this.scriptBody],
      stdin: String(prompt || ''),
    };
  }
}

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeHarness(scriptsByAgent, settingsOverride = {}) {
  const tmpDir = createTempDir('t3-collab-ws-');
  const dbPath = path.join(tmpDir, 't3.db');
  const workspace = path.join(tmpDir, 'repo');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'README.md'), '# Test Repo\n', 'utf8');

  const db = openDb(dbPath);
  const store = new Store(db);
  const registry = new AgentRegistry(store);

  for (const [id, script] of Object.entries(scriptsByAgent)) {
    const existingDef = registry.adapters.get(id)?.definition || { id, name: id, cliCommand: 'node', capabilities: ['code'] };
    registry.adapters.set(id, new NodeProcessAdapter(existingDef, script));
  }
  registry.ensureOriginalAgents();

  const settings = {
    port: 0,
    host: '127.0.0.1',
    dbPath,
    workspaceRoot: workspace,
    requireCommandApproval: true,
    maxClonesPerAgent: 5,
    maxParallelTasks: 3,
    taskTimeoutMs: 20000,
    logLevel: 'info',
    ...settingsOverride,
  };
  const orchestrator = new Orchestrator({ store, registry, settings });
  return { tmpDir, workspace, db, store, registry, orchestrator, settings };
}

async function waitFor(predicate, timeoutMs = 12000, intervalMs = 60) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test('full multi-agent collaboration: parallel audit, Q&A, real file diffs, cross-review, and Shared Brain', async () => {
  const opencodeScript = `
    const fs = require('fs');
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      if (input.includes('Phase: audit')) {
        console.log('OpenCode auditing source tree...');
        console.log('[FINDING: code] Found missing utility helper module.');
        console.log('[QUESTION @claude] Should we export ESM named helpers?');
      } else if (input.includes('Phase: implement')) {
        console.log('OpenCode implementing helper.js...');
        fs.writeFileSync('helper.js', 'export const add = (a, b) => a + b;\\n');
        console.log('[DECISION] Created ESM helper.js with add().');
      } else if (input.includes('Phase: review')) {
        console.log('OpenCode running verification...');
        console.log('[TEST: PASS] Verified helper.js and project files.');
      } else {
        console.log('OpenCode direct reply: acknowledged.');
      }
    });
  `;

  const claudeScript = `
    const fs = require('fs');
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      if (input.includes('asked you a question')) {
        console.log('Claude answering OpenCode: Yes, use clean ESM named exports.');
      } else if (input.includes('Phase: audit')) {
        console.log('Claude auditing architecture...');
        console.log('[MEMORY: codebase_understanding] Module format :: Project uses native ESM modules.');
      } else if (input.includes('Phase: implement')) {
        console.log('Claude writing design note...');
        fs.writeFileSync('DESIGN.md', '# Design\\nESM helper module.\\n');
      } else if (input.includes('Phase: review')) {
        console.log('Claude cross-reviewing diff...');
        console.log('[TEST: PASS] Cross-review approved with zero defects.');
      } else {
        console.log('Claude reply ready.');
      }
    });
  `;

  const agyScript = `
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      console.log('AGY runtime check complete.');
    });
  `;

  const { store, orchestrator, workspace } = makeHarness({ opencode: opencodeScript, claude: claudeScript, agy: agyScript });
  // Seed a prior Shared Brain memory to verify recall
  const priorMem = store.createMemory({
    category: 'codebase_understanding',
    title: 'ESM helper convention',
    content: 'Always use ESM named exports for utility helpers.',
    tags: ['esm', 'helper'],
    source_type: 'user',
  });

  const { session, task } = await orchestrator.startCollabSession({
    objective: 'Audit repo, add ESM helper module, cross-review and test',
    mode: 'collaborative',
    agentIds: ['opencode', 'claude'],
    workspace,
    autoRun: true,
  });

  assert.ok(session.id);
  assert.ok(session.memory_ids.includes(priorMem.id), 'CEO T3 should recall relevant Shared Brain memory');

  const doneSession = await waitFor(() => {
    const s = store.getSession(session.id);
    return s && ['completed', 'failed'].includes(s.status) ? s : null;
  }, 15000);

  assert.equal(doneSession.status, 'completed', `Expected completed, got ${doneSession.status}: ${doneSession.error_text}`);
  assert.ok(fs.existsSync(path.join(workspace, 'helper.js')), 'OpenCode should have created helper.js');
  assert.ok(fs.existsSync(path.join(workspace, 'DESIGN.md')), 'Claude should have created DESIGN.md');

  const msgs = store.listCollabMessages({ session_id: session.id, limit: 200 });
  assert.ok(msgs.some(m => m.kind === 'plan'), 'CEO T3 plan message posted');
  assert.ok(msgs.some(m => m.kind === 'finding'), 'Structured [FINDING] posted to team chat');
  assert.ok(msgs.some(m => m.kind === 'question' && m.from_agent_id === 'opencode' && m.to_agent_id === 'claude'), 'Agent-to-agent question posted');
  assert.ok(msgs.some(m => m.kind === 'answer' && m.from_agent_id === 'claude' && m.to_agent_id === 'opencode'), 'Agent-to-agent answer executed via real CLI');
  assert.ok(msgs.some(m => m.kind === 'decision'), 'Structured [DECISION] posted');
  assert.ok(msgs.some(m => m.kind === 'summary'), 'CEO T3 final summary posted');

  const logs = store.listRunLogs({ session_id: session.id, limit: 500 });
  assert.ok(logs.length >= 4, 'Real terminal output logs persisted');

  const changes = store.listWorkspaceChanges({ session_id: session.id });
  assert.ok(changes.some(c => c.file_path === 'helper.js' && c.change_type === 'added'), 'helper.js diff captured');
  assert.ok(changes.some(c => c.file_path === 'DESIGN.md' && c.change_type === 'added'), 'DESIGN.md diff captured');

  const memories = store.listMemories({ limit: 50 });
  assert.ok(memories.some(m => m.title.includes('Module format')), 'Agent [MEMORY] directive persisted to Shared Brain');
  assert.ok(memories.some(m => m.category === 'decisions'), 'Agent [DECISION] persisted to Shared Brain');

  const doneTask = store.getTask(task.id);
  assert.equal(doneTask.status, 'completed');
});

test('git worktree isolation merges clean parallel edits and flags overlapping file conflicts', async () => {
  const opencodeScript = `
    const fs = require('fs');
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      fs.writeFileSync('opencode_only.txt', 'from opencode\\n');
      fs.writeFileSync('shared.txt', 'opencode version\\n');
      console.log('OpenCode wrote opencode_only.txt and shared.txt');
    });
  `;
  const claudeScript = `
    const fs = require('fs');
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      setTimeout(() => {
        fs.writeFileSync('claude_only.txt', 'from claude\\n');
        fs.writeFileSync('shared.txt', 'claude version\\n');
        console.log('Claude wrote claude_only.txt and shared.txt');
      }, 150);
    });
  `;

  const { store, orchestrator, workspace } = makeHarness({ opencode: opencodeScript, claude: claudeScript, agy: opencodeScript });

  // Initialize git repo with initial commit so WorkspaceGuard uses real git worktrees
  spawnSync('git', ['init'], { cwd: workspace, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 't3@local'], { cwd: workspace, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'T3 Test'], { cwd: workspace, windowsHide: true });
  fs.writeFileSync(path.join(workspace, 'shared.txt'), 'initial\n', 'utf8');
  spawnSync('git', ['add', '.'], { cwd: workspace, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: workspace, windowsHide: true });

  const { session } = await orchestrator.startCollabSession({
    objective: 'Parallel isolated edits test',
    mode: 'parallel',
    agentIds: ['opencode', 'claude'],
    workspace,
    autoRun: true,
  });

  const doneSession = await waitFor(() => {
    const s = store.getSession(session.id);
    return s && ['completed', 'failed'].includes(s.status) ? s : null;
  }, 15000);

  assert.equal(doneSession.status, 'completed');
  assert.ok(fs.existsSync(path.join(workspace, 'opencode_only.txt')), 'Non-conflicting opencode file merged');
  assert.ok(fs.existsSync(path.join(workspace, 'claude_only.txt')), 'Non-conflicting claude file merged');

  const msgs = store.listCollabMessages({ session_id: session.id, limit: 100 });
  assert.ok(msgs.some(m => m.kind === 'conflict' && m.content.includes('shared.txt')), 'Overlapping edit conflict surfaced to CEO T3 & team chat');
});

test('human controls: approval gate, pause/resume, live redirect, and real process stop/cancellation', async () => {
  const slowScript = `
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      console.log('STARTED_WORKER');
      if (input.includes('REDIRECT_MARKER_XYZ')) console.log('RECEIVED_REDIRECT_MARKER_XYZ');
      const delay = input.includes('LONG_SLEEP_TEST') ? 25000 : 120;
      setTimeout(() => { console.log('FINISHED_WORKER'); }, delay);
    });
  `;

  const { store, orchestrator, workspace } = makeHarness({ opencode: slowScript, claude: slowScript, agy: slowScript });

  // 1. Approval gate + redirect before approve
  const gated = await orchestrator.startCollabSession({
    objective: 'Careful migration task',
    mode: 'review',
    agentIds: ['opencode', 'claude'],
    requireApproval: true,
    workspace,
    autoRun: true,
  });
  assert.equal(gated.session.status, 'awaiting_approval');

  await orchestrator.redirectSession(gated.session.id, 'Please include REDIRECT_MARKER_XYZ in output');

  // Pause before approving so step 2 waits after step 1 or before start
  orchestrator.pauseSession(gated.session.id);
  const approvePromise = orchestrator.approveSession(gated.session.id);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(store.getSession(gated.session.id).paused, true);

  orchestrator.resumeSession(gated.session.id);
  await approvePromise;

  const finished = store.getSession(gated.session.id);
  assert.equal(finished.status, 'completed');
  const logs = store.listRunLogs({ session_id: gated.session.id });
  assert.ok(logs.some(l => l.chunk.includes('RECEIVED_REDIRECT_MARKER_XYZ')), 'Human redirect was injected into real agent prompt');

  // 2. Real process cancellation (Stop kills 25s worker promptly)
  const longSess = await orchestrator.startCollabSession({
    objective: 'LONG_SLEEP_TEST cancellation check',
    mode: 'single',
    agentIds: ['opencode'],
    workspace,
    autoRun: true,
  });

  await waitFor(() => store.listRunLogs({ session_id: longSess.session.id }).some(l => l.chunk.includes('STARTED_WORKER')), 8000);
  const t0 = Date.now();
  orchestrator.stopSession(longSess.session.id, 'User pressed Stop All');
  const stoppedSess = await waitFor(() => {
    const s = store.getSession(longSess.session.id);
    const ag = store.getAgent('opencode');
    return s.status === 'cancelled' && ag.status !== 'busy' ? s : null;
  }, 5000);
  const elapsed = Date.now() - t0;
  assert.equal(stoppedSess.status, 'cancelled');
  assert.ok(elapsed < 5000, `Stop should kill real process promptly (took ${elapsed}ms)`);
});

test('WebSocket live streaming, individual agent chat API, workspace preview security, and crash recovery', async () => {
  const fastScript = `
    const fs = require('fs');
    let input = '';
    process.stdin.on('data', d => input += d);
    process.stdin.on('end', () => {
      fs.writeFileSync('preview.html', '<h1>Live Preview</h1>');
      console.log('STREAM_CHUNK_HELLO_WS');
    });
  `;

  const { store, registry, orchestrator, settings, workspace } = makeHarness({ opencode: fastScript, claude: fastScript, agy: fastScript });
  const server = createServer({ store, registry, orchestrator, settings });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  const receivedEvents = [];
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    try { receivedEvents.push(JSON.parse(ev.data)); } catch {}
  });

  try {
    // Launch session via HTTP API
    const createRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ objective: 'Create HTML preview', mode: 'single', agentIds: ['opencode'], workspace }),
    });
    assert.equal(createRes.status, 201);
    const { session } = await createRes.json();

    await waitFor(() => receivedEvents.some(e => e.event === 'run:output' && e.payload?.chunk?.includes('STREAM_CHUNK_HELLO_WS')), 10000);
    await waitFor(() => receivedEvents.some(e => e.event === 'workspace:change' && e.payload?.file_path === 'preview.html'), 10000);
    await waitFor(() => store.getSession(session.id)?.status === 'completed', 10000);

    // Send direct message to individual agent channel
    const dmRes = await fetch(`${baseUrl}/api/sessions/${encodeURIComponent(session.id)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel: 'agent:opencode', content: 'Say hello in your direct channel' }),
    });
    assert.equal(dmRes.status, 201);
    const dmData = await dmRes.json();
    assert.equal(dmData.dispatchedTo, 'opencode');

    await waitFor(() => {
      const msgs = store.listCollabMessages({ session_id: session.id, channel: 'agent:opencode' });
      return msgs.some(m => m.from_agent_id === 'opencode' && m.content.includes('STREAM_CHUNK_HELLO_WS'));
    }, 10000);

    // Safe workspace file preview + traversal block
    const goodPreview = await fetch(`${baseUrl}/api/workspace/file?path=preview.html&workspace=${encodeURIComponent(workspace)}`);
    assert.equal(goodPreview.status, 200);
    const goodJson = await goodPreview.json();
    assert.equal(goodJson.content, '<h1>Live Preview</h1>');

    const badPreview = await fetch(`${baseUrl}/api/workspace/file?path=../../etc/passwd&workspace=${encodeURIComponent(workspace)}`);
    assert.equal(badPreview.status, 403);

    // Test startup crash recovery
    const stuck = store.createSession({ objective: 'Stuck before restart', status: 'running' });
    store.updateAgentStatus('opencode', 'busy', { current_task: 'stuck', progress: 50 });
    const rec = store.recoverInterruptedWork();
    assert.ok(rec.sessions >= 1);
    assert.equal(store.getSession(stuck.id).status, 'failed');
    assert.equal(store.getAgent('opencode').status, 'idle');
  } finally {
    ws.close();
    await new Promise(resolve => server.close(resolve));
  }
});
