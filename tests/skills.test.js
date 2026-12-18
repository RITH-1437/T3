import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SkillManager, DEFAULT_SKILLS_DIR } from '../src/core/skills.js';

test('built-in and imported skills are loaded (>=30 skills) and assigned to all 3 main agents', () => {
  const sm = new SkillManager(DEFAULT_SKILLS_DIR);
  const all = sm.list();
  assert.ok(all.length >= 30, `expected >= 30 skills, got ${all.length}`);

  for (const agentId of ['opencode', 'claude', 'agy', 'opencode-1', 'claude-2', 'agy-1']) {
    const assigned = sm.forAgent(agentId);
    assert.equal(assigned.length, all.length, `${agentId} should have all ${all.length} skills`);
    assert.ok(assigned.some(s => s.id === 'frontend-design'));
    assert.ok(assigned.some(s => s.id === 'webapp-testing'));
    const promptBlock = sm.formatForPrompt(agentId, 'fix SQL injection security bug and add unit tests');
    assert.ok(promptBlock.includes('Active Agent Skills'));
    assert.ok(promptBlock.includes('t3-team-protocol'));
    assert.ok(promptBlock.includes('t3-security-audit') || promptBlock.includes('t3-database-sql'));
  }
});

test('SkillManager CRUD: create, update, filter by agent, and delete custom skill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 't3-skills-'));
  const sm = new SkillManager(tmp);
  try {
    const created = sm.save({
      name: 't3-api-checks',
      description: 'Verify REST endpoints',
      agents: ['opencode', 'claude'],
      content: '- Validate HTTP status codes and JSON schemas.',
    });
    assert.equal(created.id, 't3-api-checks');
    assert.deepEqual(created.agents, ['opencode', 'claude']);
    assert.equal(sm.forAgent('opencode').length, 1);
    assert.equal(sm.forAgent('claude').length, 1);
    assert.equal(sm.forAgent('agy').length, 0);

    const updated = sm.save({
      id: 't3-api-checks',
      name: 't3-api-checks',
      description: 'Verify REST endpoints across all agents',
      agents: ['opencode', 'claude', 'agy'],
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
