import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkspaceGuard, snapshotDirectory, diffSnapshots, isSensitivePath } from '../src/core/workspace_guard.js';

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function makeRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-guard-'));
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'core.autocrlf', 'false');
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');

test('merge-back never overwrites or deletes files with uncommitted workspace edits', async (t) => {
  const repo = makeRepo({ 'a.txt': 'base a\n', 'b.txt': 'base b\n', 'c.txt': 'base c\n' });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const guard = new WorkspaceGuard();
  const iso = guard.prepareIsolation({ workspace: repo, sessionId: 's1', agentId: 'claude', stepId: 'st1', isolate: true });
  assert.equal(iso.isolated, true);

  // The agent edits a and b and deletes c in its worktree...
  fs.writeFileSync(path.join(iso.worktreePath, 'a.txt'), 'agent a\n');
  fs.writeFileSync(path.join(iso.worktreePath, 'b.txt'), 'agent b\n');
  fs.unlinkSync(path.join(iso.worktreePath, 'c.txt'));
  // ...while the user has uncommitted edits to a and c.
  fs.writeFileSync(path.join(repo, 'a.txt'), 'user a\n');
  fs.writeFileSync(path.join(repo, 'c.txt'), 'user c\n');

  const { changes, conflicts } = await guard.finalizeIsolation({ workspace: repo, isolation: iso, sessionId: 's1', agentId: 'claude' });
  assert.equal(changes.length, 3);
  assert.equal(read(repo, 'a.txt'), 'user a\n', 'user edit preserved');
  assert.equal(read(repo, 'b.txt'), 'agent b\n', 'clean file merged');
  assert.equal(read(repo, 'c.txt'), 'user c\n', 'edited file not deleted');
  assert.deepEqual(conflicts.map(c => c.file_path).sort(), ['a.txt', 'c.txt']);
  const aConflict = conflicts.find(c => c.file_path === 'a.txt');
  assert.ok(aConflict.saved_copy && fs.readFileSync(aConflict.saved_copy, 'utf8') === 'agent a\n', "agent's version kept");
  guard.cleanupSession('s1');
});

test('identical workspace content is not reported as a conflict', async (t) => {
  const repo = makeRepo({ 'a.txt': 'base\n' });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const guard = new WorkspaceGuard();
  const iso = guard.prepareIsolation({ workspace: repo, sessionId: 's2', agentId: 'opencode', stepId: 'st1', isolate: true });
  fs.writeFileSync(path.join(iso.worktreePath, 'a.txt'), 'same\n');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'same\n');
  const { conflicts } = await guard.finalizeIsolation({ workspace: repo, isolation: iso, sessionId: 's2', agentId: 'opencode' });
  assert.equal(conflicts.length, 0);
  guard.cleanupSession('s2');
});

test('repos above the snapshot cap: adding a file reports no phantom deletions', async (t) => {
  const files = {};
  for (let i = 0; i < 1250; i++) files[`f/${String(i).padStart(4, '0')}.txt`] = `${i}\n`;
  const repo = makeRepo(files);
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  // Isolated (git-based) path.
  const guard = new WorkspaceGuard();
  const iso = guard.prepareIsolation({ workspace: repo, sessionId: 's3', agentId: 'agy', stepId: 'st1', isolate: true });
  fs.writeFileSync(path.join(iso.worktreePath, 'f', '0000a.txt'), 'new\n');
  const { changes, conflicts } = await guard.finalizeIsolation({ workspace: repo, isolation: iso, sessionId: 's3', agentId: 'agy' });
  assert.deepEqual(changes.map(c => [c.change_type, c.file_path]), [['added', 'f/0000a.txt']]);
  assert.equal(conflicts.length, 0);
  for (let i = 0; i < 1250; i++) assert.ok(fs.existsSync(path.join(repo, 'f', `${String(i).padStart(4, '0')}.txt`)));
  guard.cleanupSession('s3');

  // Snapshot (non-isolated) path.
  const before = snapshotDirectory(repo);
  assert.equal(before.truncated, true);
  fs.writeFileSync(path.join(repo, 'f', '0000b.txt'), 'new\n');
  const after = snapshotDirectory(repo);
  assert.equal(diffSnapshots(before, after, repo).filter(c => c.change_type === 'deleted').length, 0);
});

test('sensitive files are tracked but their contents are redacted', async (t) => {
  assert.ok(isSensitivePath('.env') && isSensitivePath('config/.env.local') && isSensitivePath('certs/server.key'));
  assert.ok(!isSensitivePath('src/env.js') && !isSensitivePath('.envrc.md'));

  const repo = makeRepo({ 'README.md': 'hi\n' });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const guard = new WorkspaceGuard();
  const iso = guard.prepareIsolation({ workspace: repo, sessionId: 's4', agentId: 'claude', stepId: 'st1', isolate: true });
  fs.writeFileSync(path.join(iso.worktreePath, '.env'), 'API_KEY=supersecret\n');
  const { changes } = await guard.finalizeIsolation({ workspace: repo, isolation: iso, sessionId: 's4', agentId: 'claude' });
  const env = changes.find(c => c.file_path === '.env');
  assert.ok(env, '.env change is recorded');
  assert.equal(env.preview_text, null);
  assert.ok(!env.diff_text.includes('supersecret'));
  assert.equal(read(repo, '.env'), 'API_KEY=supersecret\n', 'file itself is still merged');
  guard.cleanupSession('s4');
});
