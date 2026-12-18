import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { parseControlCommand } from '../src/core/commands.js';
import { ContextArchiveStore } from '../src/server/archive_port.js';

test('slash control commands: parse, help, status, agents, clone, remember, model, compact, and unknown', async () => {
  assert.deepEqual(parseControlCommand('/pause'), { name: 'pause', argsText: '', raw: '/pause' });
  assert.deepEqual(parseControlCommand('/model claude sonnet'), { name: 'model', argsText: 'claude sonnet', raw: '/model claude sonnet' });
  assert.equal(parseControlCommand('normal message'), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-cmd-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const archiveStore = new ContextArchiveStore(path.join(tmp, 't3-arch.db'));
  const registry = new AgentRegistry(store);
  // Seed a mock original agent directly so test runs fast without spawning CLIs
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

  const settings = {
    port: 0,
    host: '127.0.0.1',
    workspaceRoot: tmp,
    maxClonesPerAgent: 5,
    maxParallelTasks: 2,
    taskTimeoutMs: 15000,
    contextTokenLimit: 400000,
  };
  const orchestrator = new Orchestrator({ store, registry, settings, archiveStore });
  const session = store.createSession({ objective: 'Verify control commands', mode: 'single', workspace: tmp });

  try {
    const help = await orchestrator.sendChatMessage(session.id, { content: '/help' });
    assert.equal(help.ok, true);
    assert.equal(help.command, 'help');
    assert.ok(help.message.includes('/compact'));

    const agents = await orchestrator.sendChatMessage(session.id, { content: '/agents' });
    assert.equal(agents.ok, true);
    assert.ok(agents.message.includes('Claude Code'));

    const status = await orchestrator.sendChatMessage(session.id, { content: '/status' });
    assert.equal(status.ok, true);
    assert.ok(status.message.includes('400,000 tokens'));

    const usage = await orchestrator.sendChatMessage(session.id, { content: '/usage' });
    assert.equal(usage.ok, true);
    assert.equal(usage.command, 'usage');
    assert.ok(usage.message.includes('T3 Usage'));
    assert.ok(usage.message.includes('Context window'));

    const usageAgent = await orchestrator.sendChatMessage(session.id, { content: '/usage @claude' });
    assert.equal(usageAgent.ok, true);
    assert.ok(usageAgent.message.includes('Claude Code'));

    const usageBad = await orchestrator.sendChatMessage(session.id, { content: '/usage @nonexistent' });
    assert.equal(usageBad.ok, false);

    const clone = await orchestrator.sendChatMessage(session.id, { content: '/clone claude' });
    assert.equal(clone.ok, true);
    assert.ok(clone.data?.clone?.id === 'claude-1');

    const model = await orchestrator.sendChatMessage(session.id, { content: '/model claude claude-sonnet-4' });
    assert.equal(model.ok, true);
    assert.equal(store.getAgent('claude').model, 'claude-sonnet-4');

    const resetModel = await orchestrator.sendChatMessage(session.id, { content: '/model claude default' });
    assert.equal(resetModel.ok, true);
    assert.equal(store.getAgent('claude').model, null);

    const rem = await orchestrator.sendChatMessage(session.id, { content: '/remember Auth Rule :: Always use HttpOnly cookies' });
    assert.equal(rem.ok, true);
    assert.ok(store.searchMemories('HttpOnly', 5).length >= 1);

    const compact = await orchestrator.sendChatMessage(session.id, { content: '/compact' });
    assert.equal(compact.ok, true);
    assert.equal(compact.data?.compacted, true);
    assert.equal(archiveStore.count(), 1);

    const themeList = await orchestrator.sendChatMessage(session.id, { content: '/theme' });
    assert.equal(themeList.ok, true);
    assert.ok(themeList.message.includes('obsidian'));
    assert.ok(themeList.message.includes('colorblind'));

    const themeSet = await orchestrator.sendChatMessage(session.id, { content: '/theme carbon diff colorblind' });
    assert.equal(themeSet.ok, true);
    assert.deepEqual(themeSet.data?.theme, { ui: 'carbon', diff: 'colorblind' });

    const themeBad = await orchestrator.sendChatMessage(session.id, { content: '/theme neon-unicorn' });
    assert.equal(themeBad.ok, false);

    const unknown = await orchestrator.sendChatMessage(session.id, { content: '/doesnotexist' });
    assert.equal(unknown.ok, false);
    assert.ok(unknown.message.includes('Unknown command'));

    // Starting a new collaborative session with "Hello" should reply instantly using Shared Brain (0 heavy steps!)
    const hello = await orchestrator.startCollabSession({ objective: 'Hello', mode: 'collaborative', workspace: tmp });
    assert.equal(hello.session.status, 'completed');
    assert.equal(hello.session.mode, 'chat');
    assert.equal(hello.task.plan.steps.length, 0);
    assert.ok(hello.task.result_text.includes('Shared Brain'));
    assert.ok(hello.task.result_text.includes('Auth Rule'));

    // A simple read-only question in collaborative mode should downgrade to 1 read-only step (not 9-step write pipeline)
    const qPlan = orchestrator.planObjective('What is our auth rule?', { mode: 'collaborative' });
    assert.equal(qPlan.mode, 'single');
    assert.equal(qPlan.steps[0].writeCapable, false);
  } finally {
    archiveStore.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
