import test from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAdapter, ClaudeStreamParser, describeToolUse } from '../src/adapters/claude.js';

const delta = (text) => JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const lines = [
  JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
  delta('Hello '), delta('there!'),
  JSON.stringify({ type: 'stream_event', event: { type: 'message_stop' } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello there!' }] } }),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }),
  delta('All '), delta('tests pass.'),
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'All tests pass.' }] } }),
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'All tests pass.', num_turns: 2, total_cost_usd: 0.01, usage: { output_tokens: 9 } }),
].join('\n') + '\n';

test('stream parser shows words and tool calls live and returns the final reply', () => {
  const p = new ClaudeStreamParser();
  // Feed in uneven pieces: JSON lines are split across chunks like real stdout.
  let live = '';
  for (let i = 0; i < lines.length; i += 37) live += p.push(lines.slice(i, i + 37));
  const { output, result } = p.finish();
  assert.equal(live, 'Hello there!\n\n▸ Bash: npm test\nAll tests pass.');
  assert.equal(output, 'All tests pass.');
  assert.equal(result.num_turns, 2);
});

test('stream parser falls back to plain text output and assistant blocks', () => {
  const plain = new ClaudeStreamParser();
  assert.equal(plain.push('ok\n'), 'ok\n');
  assert.equal(plain.finish().output, 'ok');

  const noDeltas = new ClaudeStreamParser();
  const live = noDeltas.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } }) + '\n');
  assert.equal(live, 'Hi\n');
  assert.equal(noDeltas.finish().output, 'Hi');
});

test('claude runs in stream-json mode by default; text mode still available', () => {
  const a = new ClaudeAdapter({ id: 'claude', cliCommand: 'claude' });
  const args = a.buildRunArgs('x', {}).args;
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(args.includes('--verbose') && args.includes('--include-partial-messages'));
  const text = a.buildRunArgs('x', { outputFormat: 'text' }).args;
  assert.ok(!text.includes('--verbose'));
  assert.equal(describeToolUse({ name: 'Edit', input: { file_path: 'src/a.js' } }), 'Edit: src/a.js');
});

test('runPrompt returns the result text and marks is_error results as failed', async () => {
  const a = new ClaudeAdapter({ id: 'claude', cliCommand: 'claude' });
  a.detect = () => ({ installed: true, path: process.execPath });
  const script = (body) => ['-e', `process.stdin.resume();process.stdin.on('end',()=>{${body}});`];
  a.buildRunArgs = () => ({ args: script(`process.stdout.write(${JSON.stringify(lines)})`), stdin: 'x' });
  const live = [];
  const ok = await a.runPrompt('x', { onStdout: (t) => live.push(t), timeoutMs: 20000 });
  assert.equal(ok.ok, true);
  assert.equal(ok.output, 'All tests pass.');
  assert.ok(live.join('').includes('▸ Bash: npm test'));
  assert.equal(ok.numTurns, 2);

  const errLine = JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Hit the turn limit' }) + '\n';
  a.buildRunArgs = () => ({ args: script(`process.stdout.write(${JSON.stringify(errLine)})`), stdin: 'x' });
  const bad = await a.runPrompt('x', { timeoutMs: 20000 });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.error, 'Hit the turn limit');
});
