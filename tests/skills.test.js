import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillManager, DEFAULT_SKILLS_DIR } from '../src/core/skills.js';

test('built-in skills are loaded and assigned to all 3 main agents (codex, claude, agy)', () => {
  const sm = new SkillManager(DEFAULT_SKILLS_DIR);
  const all = sm.list();
  assert.ok(all.length >= 4, `expected at least 4 built-in skills, got ${all.length}`);

  for (const agentId of ['codex', 'claude', 'agy', 'codex-1', 'claude-2', 'agy-1']) {
    const assigned = sm.forAgent(agentId);
    assert.ok(assigned.some(s => s.id === 't3-team-protocol'), `${agentId} missing t3-team-protocol`);
    assert.ok(assigned.some(s => s.id === 't3-code-review'), `${agentId} missing t3-code-review`);
    assert.ok(assigned.some(s => s.id === 't3-safe-refactor'), `${agentId} missing t3-safe-refactor`);
    assert.ok(assigned.some(s => s.id === 't3-architecture-audit'), `${agentId} missing t3-architecture-audit`);
    const promptBlock = sm.formatForPrompt(agentId);
    assert.ok(promptBlock.includes('Active Agent Skills'));
    assert.ok(promptBlock.includes('t3-team-protocol'));
  }
});

test('SkillManager CRUD: create, update, filter by agent, and delete custom skill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-skills-'));
  const sm = new SkillManager(tmp);
  try {
    const created = sm.save({
      name: 't3-api-checks',
      description: 'Verify REST endpoints',
      agents: ['codex', 'claude'],
      content: '- Validate HTTP status codes and JSON schemas.',
    });
    assert.equal(created.id, 't3-api-checks');
    assert.deepEqual(created.agents, ['codex', 'claude']);
    assert.equal(sm.forAgent('codex').length, 1);
    assert.equal(sm.forAgent('claude').length, 1);
    assert.equal(sm.forAgent('agy').length, 0);

    const updated = sm.save({
      id: 't3-api-checks',
      name: 't3-api-checks',
      description: 'Verify REST endpoints across all agents',
      agents: ['codex', 'claude', 'agy'],
      content: '- Validate status codes, headers, and JSON schemas.',
    });
    assert.equal(sm.forAgent('agy').length, 1);
    assert.ok(updated.content.includes('headers'));

    sm.remove('t3-api-checks');
    assert.equal(sm.list().length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
