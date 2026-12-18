import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db/db.js';
import { Store } from '../src/db/store.js';
import { AgentRegistry } from '../src/core/registry.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { buildCollaborationPrompt } from '../src/core/agent_communicator.js';
import { SkillManager } from '../src/core/skills.js';
import { ContextArchiveStore } from '../src/server/archive_port.js';

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-inspect-'));
  const db = openDb(path.join(tmp, 't3.db'));
  const store = new Store(db);
  const archiveStore = new ContextArchiveStore(path.join(tmp, 't3-arch.db'));
  // Keep skills in the temp dir so tests never write into the repo's skills/ folder.
  const registry = new AgentRegistry(store, { skillManager: new SkillManager(path.join(tmp, 'skills')) });
  store.upsertAgent({
    id: 'claude',
    name: 'Claude Code',
    type: 'original',
    provider: 'Anthropic',
    cli_command: 'claude',
    status: 'idle',
    capabilities: ['code', 'review'],
    config: { detectedPath: '/usr/local/bin/claude', version: '9.9.9' },
    auth_status: 'authenticated',
  });
  const orchestrator = new Orchestrator({
    store,
    registry,
    archiveStore,
    settings: {
      port: 0,
      host: '127.0.0.1',
      workspaceRoot: tmp,
      maxClonesPerAgent: 5,
      maxParallelTasks: 2,
      taskTimeoutMs: 15000,
      contextTokenLimit: 100000,
    },
  });
  const cleanup = () => {
    archiveStore.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };
  return { tmp, store, registry, orchestrator, cleanup };
}

test('/inspect reports fleet, session, agent and clone inheritance', async () => {
  const { tmp, store, orchestrator, cleanup } = setup();
  try {
    assert.ok(orchestrator.listControlCommands().some(c => c.name === 'inspect'));

    // No session: fleet overview.
    const fleet = await orchestrator.runControlCommand('/inspect');
    assert.equal(fleet.ok, true);
    assert.equal(fleet.data.target, 'fleet');
    assert.ok(fleet.message.includes('Claude Code'));

    // Explicit session target without a session fails gracefully.
    const noSession = await orchestrator.runControlCommand('/inspect session');
    assert.equal(noSession.ok, false);

    const session = store.createSession({ objective: 'Inspect everything', mode: 'single', workspace: tmp });
    const sess = await orchestrator.sendChatMessage(session.id, { content: '/inspect' });
    assert.equal(sess.ok, true);
    assert.equal(sess.data.target, 'session');
    assert.ok(sess.message.includes('Inspect everything'));
    assert.ok(sess.message.includes('100,000 tokens'));

    const agent = await orchestrator.runControlCommand('/inspect @claude');
    assert.equal(agent.ok, true);
    assert.equal(agent.data.target, 'agent');
    assert.ok(agent.message.includes('/usr/local/bin/claude'));
    assert.ok(agent.message.includes('Clones: none'));

    await orchestrator.runControlCommand('/clone claude');
    const clone = await orchestrator.runControlCommand('/inspect claude-1');
    assert.equal(clone.ok, true);
    assert.ok(clone.message.includes('shadow clone of `@claude`'));
    assert.ok(clone.message.includes('in sync with parent'));

    const missing = await orchestrator.runControlCommand('/inspect @nobody');
    assert.equal(missing.ok, false);
  } finally {
    cleanup();
  }
});

test('/model on a parent carries over to clones that follow it, not to overridden clones', async () => {
  const { store, orchestrator, cleanup } = setup();
  try {
    await orchestrator.runControlCommand('/clone claude');
    await orchestrator.runControlCommand('/clone claude');
    await orchestrator.runControlCommand('/model claude-2 special-model');

    const res = await orchestrator.runControlCommand('/model claude sonnet-next');
    assert.equal(res.ok, true);
    assert.equal(store.getAgent('claude').model, 'sonnet-next');
    assert.equal(store.getAgent('claude-1').model, 'sonnet-next');
    assert.equal(store.getAgent('claude-2').model, 'special-model');
    assert.ok(res.message.includes('@claude-1'));

    const drift = await orchestrator.runControlCommand('/inspect claude-2');
    assert.ok(drift.message.includes('drift: model `special-model`'));
  } finally {
    cleanup();
  }
});

test('clone prompts state the clone identity and keep the parent skills', () => {
  const { registry, cleanup } = setup();
  try {
    registry.skillManager.save({
      name: 'Shared Style',
      description: 'house rules',
      agents: ['claude'],
      enabled: true,
      content: 'Always write tests first.',
    });
    const clone = registry.createClone('claude');
    const roster = registry.list();
    const prompt = buildCollaborationPrompt({
      agent: registry.get(clone.id),
      objective: 'Ship it',
      phase: 'implement',
      role: 'builder',
      stepPrompt: 'Implement the parser.',
      teamRoster: roster,
      agentSkillsText: registry.skillManager.formatForPrompt(clone.parent_id),
    });
    assert.ok(prompt.includes('You are a shadow clone of @claude'));
    assert.ok(prompt.includes('Do not delegate your step back to @claude'));
    assert.ok(prompt.includes('Always write tests first.'));

    const parentPrompt = buildCollaborationPrompt({
      agent: registry.get('claude'),
      objective: 'Ship it',
      stepPrompt: 'Review.',
      teamRoster: roster,
    });
    assert.ok(!parentPrompt.includes('shadow clone of'));
  } finally {
    cleanup();
  }
});
