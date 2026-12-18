import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { ContextArchiveStore, createContextArchiveServer } from '../src/server/archive_port.js';
import { fetchArchivedContinuity } from '../src/core/context_manager.js';

test('400k-token context rollover imports full history to Archive Port, clears live chat, and preserves user intent', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-ctx-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const archiveStore = new ContextArchiveStore(path.join(tmp, 't3-archive.db'));
  const archiveServer = createContextArchiveServer({ archiveStore, host: '127.0.0.1' });

  await new Promise(r => archiveServer.listen(0, '127.0.0.1', r));
  const archivePort = archiveServer.address().port;
  const archiveBaseUrl = `http://127.0.0.1:${archivePort}`;

  const registry = new AgentRegistry(store);
  const settings = {
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: tmp,
    maxClonesPerAgent: 5,
    maxParallelTasks: 2,
    taskTimeoutMs: 15000,
    contextTokenLimit: 400_000,
    archivePort,
  };
  const orchestrator = new Orchestrator({ store, registry, settings, archiveStore, archiveBaseUrl });

  try {
    // 1. Verify Archive Port health endpoint
    const health = await (await fetch(`${archiveBaseUrl}/archive/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, 't3-context-archive');

    // 2. Create session with clear user intent + decisions + >100k tokens of verbose output
    const session = store.createSession({
      objective: 'Build clean JWT auth middleware and keep rate limiting enabled',
      mode: 'collaborative',
      workspace: tmp,
    });
    store.createCollabMessage({
      session_id: session.id,
      from_agent_id: 'user',
      kind: 'user',
      content: 'Please keep strict rate limiting on /api/login and never store secrets in logs.',
    });
    store.createCollabMessage({
      session_id: session.id,
      from_agent_id: 'claude',
      kind: 'decision',
      content: 'Using HttpOnly SameSite=Strict cookies with HS256 rotation.',
    });
    // Push context over 400,000 tokens (~1,610,000 chars = ~402,500 tokens)
    const bigChunk = 'x'.repeat(402_500);
    for (let i = 0; i < 4; i++) {
      store.createCollabMessage({
        session_id: session.id,
        from_agent_id: 'opencode',
        kind: 'output',
        content: `Verbose build log #${i}: ${bigChunk}`,
      });
    }

    const before = orchestrator.getSessionContextUsage(session.id);
    assert.ok(before.tokens >= 400_000, `expected >= 400k tokens, got ${before.tokens}`);
    assert.equal(before.needsCompaction, true);

    // 3. Trigger automatic threshold compaction (force: false proves 400k threshold triggers it)
    const res = await orchestrator.compactSessionContext(session.id, { force: false });
    assert.equal(res.compacted, true);
    assert.ok(res.archiveId, 'archiveId should be returned from Archive Port');
    assert.ok(res.archiveUrl.includes(`:${archivePort}/archive/`), `archiveUrl should point to secondary port: ${res.archiveUrl}`);
    assert.ok(res.clearedTokens >= 400_000);
    assert.equal(res.clearedMessages, 6);

    // 4. Verify live session was cleared down to a single clean 1-line rollover notice
    const after = orchestrator.getSessionContextUsage(session.id);
    assert.ok(after.tokens < 200, `expected < 200 tokens after clear, got ${after.tokens}`);
    assert.equal(after.messageCount, 1);
    const liveMsgs = store.listCollabMessages({ session_id: session.id });
    assert.equal(liveMsgs.length, 1);
    assert.ok(liveMsgs[0].content.includes('Auto-cleared'));
    assert.ok(liveMsgs[0].metadata.summary.includes('strict rate limiting on /api/login'));
    assert.ok(liveMsgs[0].metadata.summary.includes('HttpOnly SameSite=Strict'));

    // 5. Verify full raw messages were imported into the secondary Archive Port
    const archivedList = await (await fetch(`${archiveBaseUrl}/archive/sessions/${encodeURIComponent(session.id)}?includeMessages=1`)).json();
    assert.equal(archivedList.length, 1);
    assert.equal(archivedList[0].message_count, 6);
    assert.equal(archivedList[0].messages.length, 6);
    assert.ok(archivedList[0].continuity_summary.includes('strict rate limiting on /api/login'));

    // 6. Verify Shared Second Brain also recorded the Continuity Brief
    const memories = store.searchMemories('rate limiting', 10);
    assert.ok(memories.some(m => m.category === 'important_conversations' && m.tags.includes('context-rollover')));

    // 7. Verify agents can pull continuity back from the Archive Port
    const recalled = await fetchArchivedContinuity({ archiveBaseUrl, sessionId: session.id });
    assert.equal(recalled.length, 1);
    assert.ok(recalled[0].continuity_summary.includes('Build clean JWT auth middleware'));
  } finally {
    await archiveServer.shutdown();
    archiveStore.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
