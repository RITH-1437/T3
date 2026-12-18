import test from 'node:test';
import assert from 'node:assert/strict';
import { AgyAdapter, AgyStreamParser } from '../src/adapters/agy.js';

// Event shapes captured from a real `agy --output-format stream-json --print=...` run.
const step = (fields) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c1', ...fields } });
const lines = [
  JSON.stringify({ event: 'init', conversation_id: 'c1', init: { cwd: '/x', tools: ['run_command'] } }),
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' }),
  step({ step_index: 1, state: 'ACTIVE', step_type: 'run_command', command: 'npm test' }),
  step({ step_index: 1, state: 'DONE', step_type: 'run_command', command: 'npm test' }),
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '1\n' }),
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: '2\ndone' }),
  step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '\n', duration_seconds: 3.5 }),
  JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '1\n2\ndone\n', duration_seconds: 8.2, num_turns: 1, usage: { input_tokens: 17858, output_tokens: 80 } } }),
].join('\n') + '\n';

test('parser streams reply text and announces each tool step once', () => {
  const p = new AgyStreamParser();
  // Feed in awkward chunks to prove lines are reassembled.
  let live = '';
  for (let i = 0; i < lines.length; i += 37) live += p.push(lines.slice(i, i + 37));
  const { output, result } = p.finish();
  assert.equal(live, '\n▸ Run command: npm test\n1\n2\ndone\n');
  assert.equal(output, '1\n2\ndone');
  assert.equal(result.status, 'SUCCESS');
});

test('parser falls back to deltas, then to plain text from older builds', () => {
  const p = new AgyStreamParser();
  p.push(step({ step_index: 1, step_type: 'agent_response', text_delta: 'partial reply' }) + '\n');
  assert.equal(p.finish().output, 'partial reply');
  const plain = new AgyStreamParser();
  assert.equal(plain.push('just text\n'), 'just text\n');
  assert.equal(plain.finish().output, 'just text');
});

test('stream-json is the default output format; text can still be requested', () => {
  const a = new AgyAdapter({ id: 'agy', cliCommand: 'agy' });
  const args = a.buildRunArgs('x', {}).args;
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  const text = a.buildRunArgs('x', { outputFormat: 'text' }).args;
  assert.equal(text[text.indexOf('--output-format') + 1], 'text');
});

test('runPrompt returns the response, streams live text, and fails on a non-SUCCESS result', async () => {
  const a = new AgyAdapter({ id: 'agy', cliCommand: 'agy' });
  a.detect = () => ({ installed: true, path: process.execPath });
  const script = (body) => ['-e', body];
  a.buildRunArgs = () => ({ args: script(`process.stdout.write(${JSON.stringify(lines)})`) });
  const live = [];
  const ok = await a.runPrompt('x', { onStdout: (t) => live.push(t), timeoutMs: 20000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.output, '1\n2\ndone');
  assert.ok(live.join('').includes('▸ Run command: npm test'));
  assert.equal(ok.usage.input_tokens, 17858);
  assert.equal(ok.agyDurationSeconds, 8.2);

  const errLine = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'Quota exhausted', response: '' } }) + '\n';
  a.buildRunArgs = () => ({ args: script(`process.stdout.write(${JSON.stringify(errLine)})`) });
  const bad = await a.runPrompt('x', { timeoutMs: 20000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error, 'Quota exhausted');
});
