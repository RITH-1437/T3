import test from 'node:test';
import assert from 'node:assert/strict';
import { stripDirectiveLines, parseAgentDirectives } from '../src/core/agent_communicator.js';
import { oneLine } from '../src/core/utils.js';

test('directive lines are removed from the visible reply but still parsed', () => {
  const out = 'Reviewed the diff.\n[DECISION] Ship it\n[FINDING: security] Token in log\n[MEMORY] Port :: 7433\n[TEST: PASS] 56 tests\n- one nit';
  assert.equal(stripDirectiveLines(out), 'Reviewed the diff.\n[TEST: PASS] 56 tests\n- one nit');
  const d = parseAgentDirectives(out);
  assert.equal(d.decisions.length, 1);
  assert.equal(d.findings.length, 1);
  assert.equal(d.memories.length, 1);
  // Inline mentions of a tag are ordinary text.
  assert.equal(stripDirectiveLines('Use the [DECISION] tag sparingly'), 'Use the [DECISION] tag sparingly');
});

test('oneLine makes a clean single-line label', () => {
  assert.equal(oneLine('Continuity Rollover\n(arch_1)', 60), 'Continuity Rollover (arch_1)');
  assert.equal(oneLine('abcdefghij', 6), 'abcde\u2026');
});
