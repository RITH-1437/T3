import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAdapter } from '../src/adapters/claude.js';
import { CodexAdapter } from '../src/adapters/codex.js';
import { AgyAdapter } from '../src/adapters/agy.js';
import { Orchestrator } from '../src/core/orchestrator.js';
import { createDefaultSettings } from '../src/core/config.js';

const flag = (args, name) => args[args.indexOf(name) + 1];

test('full access maps to each CLI\'s no-prompt mode', () => {
  const claude = new ClaudeAdapter({ id: 'claude', cliCommand: 'claude' }).buildRunArgs('x', { permission: 'full' }).args;
  assert.equal(flag(claude, '--permission-mode'), 'bypassPermissions');

  const codex = new CodexAdapter({ id: 'codex', cliCommand: 'codex' }).buildRunArgs('x', { permission: 'full' }).args;
  assert.equal(flag(codex, '--sandbox'), 'danger-full-access');

  const agy = new AgyAdapter({ id: 'agy', cliCommand: 'agy' }).buildRunArgs('x', { permission: 'full' }).args;
  assert.deepEqual(agy.slice(0, 2), ['--mode', 'accept-edits']);
});

test('orchestrator picks full, write or read per step from settings', () => {
  const pick = (settings, step) => Orchestrator.prototype._permissionFor.call({ getSettings: () => settings }, step);
  const write = { writeCapable: true };
  const read = { writeCapable: false };

  assert.equal(pick({ agentFullAccess: true, agentWriteAccess: false }, read), 'full');
  assert.equal(pick({ agentFullAccess: true }, write), 'full');
  assert.equal(pick({ agentFullAccess: false, agentWriteAccess: true }, write), 'write');
  assert.equal(pick({ agentWriteAccess: true }, read), 'read');
  assert.equal(pick({ agentWriteAccess: false }, write), 'read');
});

test('T3_AGENT_FULL_ACCESS is off unless set to true', () => {
  const read = (env) => createDefaultSettings(env).agentFullAccess;
  assert.equal(read({}), false);
  assert.equal(read({ T3_AGENT_FULL_ACCESS: 'true' }), true);
  assert.equal(read({ T3_AGENT_FULL_ACCESS: 'yes' }), false);
});
