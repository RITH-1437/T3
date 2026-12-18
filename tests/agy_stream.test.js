import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AgyAdapter, AgyStreamParser, ensureAgyReadonlyHook, agyReadonlyHookEntry, AGY_READONLY_HOOK_SCRIPT } from '../src/adapters/agy.js';

const tmpDirs = [];
const tmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 't3-agy-')); tmpDirs.push(d); return d; };
test.after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
/** An adapter that never touches the real ~/.gemini. */
const makeAdapter = () => {
  const a = new AgyAdapter({ id: 'agy', cliCommand: 'agy' });
  a.hookOptions = { configDir: tmpDir() };
  a.detect = () => ({ installed: true, path: process.execPath });
  return a;
};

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
  const a = makeAdapter();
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

test('hook installer adds T3 entry, keeps other hooks, and refuses to touch broken JSON', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'hooks.json');
  fs.writeFileSync(file, JSON.stringify({ 'my-linter': { PostToolUse: [] } }));
  ensureAgyReadonlyHook({ configDir: dir });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(saved['my-linter']);
  assert.match(saved['t3-readonly'].PreToolUse[0].matcher, /write_file/);
  assert.doesNotMatch(saved['t3-readonly'].PreToolUse[0].matcher, /view_file|read_file/);
  const before = fs.statSync(file).mtimeMs;
  ensureAgyReadonlyHook({ configDir: dir }); // unchanged entry: no rewrite
  assert.equal(fs.statSync(file).mtimeMs, before);
  fs.writeFileSync(file, '{ broken');
  assert.throws(() => ensureAgyReadonlyHook({ configDir: dir }), /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('hook command is gated on T3_AGY_READONLY in the shell', () => {
  const win = agyReadonlyHookEntry({ platform: 'win32', nodePath: 'C:\\node.exe', script: 'C:\\h.mjs' }).PreToolUse[0].hooks[0].command;
  assert.equal(win, 'if "%T3_AGY_READONLY%"=="1" ("C:\\node.exe" "C:\\h.mjs") else (echo {})');
  const nix = agyReadonlyHookEntry({ platform: 'linux', nodePath: '/usr/bin/node', script: '/t3/h.mjs' }).PreToolUse[0].hooks[0].command;
  assert.equal(nix, `if [ "$T3_AGY_READONLY" = "1" ]; then exec '/usr/bin/node' '/t3/h.mjs'; else echo '{}'; fi`);
});

test('hook script denies edits and commands only in read-only mode', () => {
  const run = (payload, env) => JSON.parse(spawnSync(process.execPath, [AGY_READONLY_HOOK_SCRIPT], {
    input: JSON.stringify(payload), encoding: 'utf8', env: { ...process.env, T3_AGY_READONLY: '', ...env },
  }).stdout);
  const ws = path.resolve(tmpDir());
  const write = { toolCall: { name: 'write_file', args: { Path: path.join(ws, 'a.txt') } }, cwd: ws, artifactDirectoryPath: path.join(ws, '.art') };
  assert.equal(run(write, { T3_AGY_READONLY: '1' }).decision, 'deny');
  assert.equal(run(write, {}).decision, 'allow');
  assert.equal(run({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf x' } } }, { T3_AGY_READONLY: '1' }).decision, 'deny');
  assert.equal(run({ toolCall: { name: 'view_file', args: {} } }, { T3_AGY_READONLY: '1' }).decision, 'allow');
  // agy's own notes in its artifact folder are fine.
  assert.equal(run({ ...write, toolCall: { name: 'write_file', args: { Path: path.join(ws, '.art', 'plan.md') } } }, { T3_AGY_READONLY: '1' }).decision, 'allow');
});

test('read-only runs set T3_AGY_READONLY; write runs do not', async () => {
  const a = makeAdapter();
  const echoEnv = JSON.stringify(step({ step_index: 1, step_type: 'agent_response', text_delta: 'x' }) + '\n');
  a.buildRunArgs = () => ({ args: ['-e', `process.stdout.write(${echoEnv}.replace('"x"', JSON.stringify(process.env.T3_AGY_READONLY || 'unset')))`] });
  assert.equal((await a.runPrompt('x', { permission: 'read', timeoutMs: 20000 })).output, '1');
  assert.equal((await a.runPrompt('x', { permission: 'write', timeoutMs: 20000 })).output, 'unset');
  assert.ok(fs.existsSync(path.join(a.hookOptions.configDir, 'hooks.json')));
});

test('agy is stopped after repeated blocked tools instead of running to the timeout', async () => {
  const a = makeAdapter();
  const denied = (i) => step({ step_index: i, state: 'ERROR', step_type: 'tool', tool_name: 'write_file', tool_info: { error: { message: 'tool call denied by pre-tool hook: read-only' } } });
  const out = [step({ step_index: 1, step_type: 'agent_response', text_delta: 'I will add it.' }), denied(2), denied(3), denied(4), denied(5)].join('\n') + '\n';
  // Emits the denials, then would hang for a minute if not stopped.
  a.buildRunArgs = () => ({ args: ['-e', `process.stdout.write(${JSON.stringify(out)});setTimeout(()=>{},60000)`] });
  const t0 = Date.now();
  const res = await a.runPrompt('x', { permission: 'read', timeoutMs: 30000 });
  assert.ok(Date.now() - t0 < 15000);
  assert.equal(res.ok, true);
  assert.equal(res.deniedTools, 4);
  assert.match(res.output, /^I will add it\.\n\nStopped agy: this step is read-only/);
});
