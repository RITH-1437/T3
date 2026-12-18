import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { short } from './utils.js';

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '.t3-worktrees', 'data']);
const MAX_SNAPSHOT_FILES = 1200;
const MAX_FILE_READ_BYTES = 128 * 1024;
const REDACTED = '[sensitive file: contents not recorded]';

function runGit(cwd, args, timeout = 15000) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
}

/** Files whose contents must never be copied into diffs, previews, the DB or the UI. */
export function isSensitivePath(relPath) {
  const base = path.basename(String(relPath || '')).toLowerCase();
  return /^\.env(\..*)?$/.test(base)
    || /\.(pem|key|p12|pfx|keystore|jks)$/.test(base)
    || /^id_(rsa|dsa|ecdsa|ed25519)$/.test(base)
    || base === '.npmrc' || base === '.netrc' || base === '.pgpass';
}

function makeChange(rel, change_type, beforeContent, afterContent) {
  if (isSensitivePath(rel)) {
    return { file_path: rel, change_type, diff_text: `--- a/${rel}\n+++ b/${rel}\n${REDACTED}`, preview_text: null, redacted: true };
  }
  const before = change_type === 'added' ? null : (beforeContent ?? '[binary or large file]');
  const after = change_type === 'deleted' ? null : (afterContent ?? '[binary or large file]');
  return {
    file_path: rel,
    change_type,
    diff_text: buildSimpleDiff(rel, before, after),
    preview_text: change_type !== 'deleted' && afterContent != null ? short(afterContent, 6000) : null,
  };
}

function readTextIfSmall(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_FILE_READ_BYTES) return null;
    const buf = fs.readFileSync(filePath);
    return buf.includes(0) ? null : buf.toString('utf8');
  } catch { return null; }
}

function gitBlobText(repoDir, rev, rel) {
  const r = spawnSync('git', ['cat-file', 'blob', `${rev}:${rel}`], { cwd: repoDir, timeout: 15000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout || r.stdout.length > MAX_FILE_READ_BYTES || r.stdout.includes(0)) return null;
  return r.stdout.toString('utf8');
}

/** Blob id of `rel` at `rev`, or null when the path does not exist there. */
function gitBlobId(repoDir, rev, rel) {
  const r = runGit(repoDir, ['rev-parse', '--verify', '-q', `${rev}:${rel}`]);
  return r.status === 0 ? String(r.stdout).trim() : null;
}

/** Blob id git would store for the working-tree file (honours autocrlf/filters), or null if absent. */
function gitWorkingBlobId(repoDir, rel) {
  const abs = path.join(repoDir, rel);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  const r = runGit(repoDir, ['hash-object', '--', rel]);
  return r.status === 0 ? String(r.stdout).trim() : `unhashable:${rel}`;
}

function filesEqual(a, b) {
  try {
    if (!fs.existsSync(a) || !fs.existsSync(b)) return false;
    const sa = fs.statSync(a); const sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch { return false; }
}

/**
 * Exact change list for a git worktree relative to the commit it was created from. Unlike a directory
 * walk this has no file cap (so no phantom deletions) and ignores gitignored build output.
 */
export function gitChangesSince(worktreeDir, baseCommit) {
  const changes = [];
  const seen = new Set();
  const diff = runGit(worktreeDir, ['diff', '--name-status', '--no-renames', '-z', baseCommit], 60000);
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr || diff.error?.message || 'unknown error'}`);
  const parts = String(diff.stdout || '').split('\0').filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i][0];
    const rel = parts[i + 1];
    seen.add(rel);
    const abs = path.join(worktreeDir, rel);
    if (status === 'D') changes.push(makeChange(rel, 'deleted', gitBlobText(worktreeDir, baseCommit, rel), null));
    else if (status === 'A') changes.push(makeChange(rel, 'added', null, readTextIfSmall(abs)));
    else changes.push(makeChange(rel, 'modified', gitBlobText(worktreeDir, baseCommit, rel), readTextIfSmall(abs)));
  }
  const untracked = runGit(worktreeDir, ['ls-files', '--others', '--exclude-standard', '-z'], 60000);
  if (untracked.status !== 0) throw new Error(`git ls-files failed: ${untracked.stderr || 'unknown error'}`);
  for (const rel of String(untracked.stdout || '').split('\0').filter(Boolean)) {
    if (seen.has(rel)) continue;
    changes.push(makeChange(rel, 'added', null, readTextIfSmall(path.join(worktreeDir, rel))));
  }
  return changes;
}

/** Keep the agent's version of a file it was not allowed to merge, so the work is not lost. */
function preserveAgentCopy(srcFile, sessionId, agentId, rel) {
  try {
    if (!fs.existsSync(srcFile)) return null;
    const dest = path.join(os.tmpdir(), 't3-conflicts', String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_'),
      String(agentId).replace(/[^a-zA-Z0-9_-]/g, '_'), rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(srcFile, dest);
    return dest;
  } catch { return null; }
}

export function isGitRepo(workspaceDir) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return false;
  const r = runGit(workspaceDir, ['rev-parse', '--is-inside-work-tree']);
  return r.status === 0 && String(r.stdout || '').trim() === 'true';
}

export function gitHeadExists(workspaceDir) {
  const r = runGit(workspaceDir, ['rev-parse', '--verify', 'HEAD']);
  return r.status === 0;
}

function hashFile(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_FILE_READ_BYTES) {
    return { size: stat.size, mtimeMs: stat.mtimeMs, hash: `large:${stat.size}:${stat.mtimeMs}`, content: null };
  }
  const buf = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha1').update(buf).digest('hex');
  const isBinary = buf.includes(0);
  return { size: stat.size, mtimeMs: stat.mtimeMs, hash, content: isBinary ? null : buf.toString('utf8') };
}

export function snapshotDirectory(rootDir) {
  const map = new Map();
  if (!rootDir || !fs.existsSync(rootDir)) return map;
  const root = path.resolve(rootDir);
  let count = 0;

  function walk(dir) {
    if (count >= MAX_SNAPSHOT_FILES) { map.truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (count >= MAX_SNAPSHOT_FILES) { map.truncated = true; return; }
      if (IGNORE_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        count++;
        try {
          const rel = path.relative(root, full).replace(/\\/g, '/');
          map.set(rel, hashFile(full));
        } catch {}
      }
    }
  }
  walk(root);
  return map;
}

export function buildSimpleDiff(filePath, beforeContent, afterContent) {
  const aLines = beforeContent == null ? [] : String(beforeContent).split(/\r?\n/);
  const bLines = afterContent == null ? [] : String(afterContent).split(/\r?\n/);
  const out = [`--- a/${filePath}`, `+++ b/${filePath}`];

  if (beforeContent == null) {
    out.push(`@@ -0,0 +1,${bLines.length} @@`);
    for (const line of bLines.slice(0, 120)) out.push(`+${line}`);
    if (bLines.length > 120) out.push(`+... (${bLines.length - 120} more lines)`);
    return out.join('\n');
  }
  if (afterContent == null) {
    out.push(`@@ -1,${aLines.length} +0,0 @@`);
    for (const line of aLines.slice(0, 120)) out.push(`-${line}`);
    return out.join('\n');
  }

  // Find changed span for concise readable unified diff
  let start = 0;
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) start++;
  let endA = aLines.length - 1;
  let endB = bLines.length - 1;
  while (endA >= start && endB >= start && aLines[endA] === bLines[endB]) { endA--; endB--; }

  const ctxStart = Math.max(0, start - 2);
  const ctxEndA = Math.min(aLines.length - 1, endA + 2);
  const ctxEndB = Math.min(bLines.length - 1, endB + 2);
  out.push(`@@ -${ctxStart + 1},${Math.max(0, ctxEndA - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, ctxEndB - ctxStart + 1)} @@`);

  for (let i = ctxStart; i < start; i++) out.push(` ${aLines[i]}`);
  for (let i = start; i <= endA && i < start + 80; i++) out.push(`-${aLines[i]}`);
  for (let i = start; i <= endB && i < start + 80; i++) out.push(`+${bLines[i]}`);
  for (let i = endA + 1; i <= ctxEndA; i++) out.push(` ${aLines[i]}`);
  return short(out.join('\n'), 12000);
}

/**
 * Compare two directory snapshots. When `rootDir` is given and the "after" snapshot hit the file cap,
 * a path missing from it is only reported as deleted if it is really gone from disk.
 */
export function diffSnapshots(beforeMap, afterMap, rootDir = null) {
  const changes = [];
  const allPaths = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  for (const rel of allPaths) {
    const b = beforeMap.get(rel);
    const a = afterMap.get(rel);
    if (!b && a) {
      // Before-snapshot was capped: the file may simply not have been scanned then.
      if (beforeMap.truncated) continue;
      changes.push(makeChange(rel, 'added', null, a.content));
    } else if (b && !a) {
      if (afterMap.truncated && (!rootDir || fs.existsSync(path.join(rootDir, rel)))) continue;
      changes.push(makeChange(rel, 'deleted', b.content, null));
    } else if (b && a && b.hash !== a.hash) {
      changes.push(makeChange(rel, 'modified', b.content, a.content));
    }
  }
  return changes;
}

export class WorkspaceGuard {
  constructor() {
    this.locks = new Map(); // workspacePath -> Promise chain
    this.worktrees = new Map(); // worktreePath -> { repoDir, worktreePath, sessionId, agentId }
    this.fileOwners = new Map(); // sessionId -> Map<relPath, Set<agentId>>
  }

  async withWriteLock(workspaceDir, fn) {
    const key = path.resolve(workspaceDir || process.cwd());
    const prev = this.locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    this.locks.set(key, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === next) this.locks.delete(key);
    }
  }

  /**
   * Prepare an isolated execution directory for a step.
   * For write-capable parallel steps inside a git repo with a valid HEAD, creates a detached git worktree
   * in os.tmpdir() so concurrent agents never clobber each other or pollute git status.
   */
  prepareIsolation({ workspace, sessionId, agentId, stepId, isolate = false, track = true, deferSnapshot = false }) {
    const resolved = path.resolve(workspace || process.cwd());
    // deferSnapshot: the caller snapshots later (after taking the write lock), so skip the costly walk here.
    const takeSnapshot = () => (track ? (deferSnapshot ? new Map() : snapshotDirectory(resolved)) : null);
    if (!isolate || !isGitRepo(resolved) || !gitHeadExists(resolved)) {
      // Read-only steps skip change tracking: snapshotting is costly, and their "changes" would
      // really be concurrent writers' edits.
      return { cwd: resolved, isolated: false, worktreePath: null, snapshot: takeSnapshot() };
    }
    const baseTmp = path.join(os.tmpdir(), 't3-worktrees', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    fs.mkdirSync(baseTmp, { recursive: true });
    const safeAgent = `${agentId}_${stepId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const worktreePath = path.join(baseTmp, safeAgent);
    if (fs.existsSync(worktreePath)) {
      this.cleanupWorktree(worktreePath);
    }
    const head = runGit(resolved, ['rev-parse', 'HEAD']);
    const top = runGit(resolved, ['rev-parse', '--show-toplevel']);
    const baseCommit = head.status === 0 ? String(head.stdout).trim() : '';
    const repoRoot = top.status === 0 ? path.resolve(String(top.stdout).trim()) : resolved;
    const r = baseCommit ? runGit(resolved, ['worktree', 'add', '--detach', worktreePath, baseCommit]) : { status: 1, stderr: 'Could not resolve HEAD' };
    if (r.status !== 0) {
      return { cwd: resolved, isolated: false, worktreePath: null, snapshot: takeSnapshot(), note: r.stderr || 'Worktree fallback to shared workspace' };
    }
    this.worktrees.set(worktreePath, { repoDir: resolved, worktreePath, sessionId, agentId });
    // Changes are computed with git against baseCommit at finalize time, so no directory snapshot is needed.
    return { cwd: worktreePath, isolated: true, worktreePath, baseCommit, repoRoot, snapshot: null };
  }

  /**
   * Capture changes after a step finishes, and if isolated in a worktree, safely apply non-conflicting
   * file changes back into the primary workspace (or flag conflicts for CEO T3).
   */
  async finalizeIsolation({ workspace, isolation, sessionId, agentId, applyChanges = true }) {
    const resolved = path.resolve(workspace || process.cwd());
    const targetCwd = isolation.cwd || resolved;
    const conflicts = [];
    let changes = [];
    if (isolation.isolated && isolation.worktreePath && isolation.baseCommit) {
      try {
        changes = gitChangesSince(isolation.worktreePath, isolation.baseCommit);
      } catch (err) {
        // Never merge from a change list we could not compute. Keep the worktree for manual recovery.
        conflicts.push({
          file_path: '*',
          agents: [agentId],
          reason: `Could not compute ${agentId}'s changes (${err.message}); nothing was merged. Its worktree is left at ${isolation.worktreePath} until the session ends.`,
          diff_text: '',
        });
        return { changes, conflicts };
      }
    } else if (isolation.snapshot) {
      changes = diffSnapshots(isolation.snapshot, snapshotDirectory(targetCwd), targetCwd);
    }

    if (!this.fileOwners.has(sessionId)) this.fileOwners.set(sessionId, new Map());
    const owners = this.fileOwners.get(sessionId);

    if (isolation.isolated && isolation.worktreePath && changes.length > 0 && applyChanges) {
      const repoRoot = isolation.repoRoot || resolved;
      const base = isolation.baseCommit;
      await this.withWriteLock(resolved, async () => {
        const recordOwner = (rel) => {
          if (!owners.has(rel)) owners.set(rel, new Set());
          owners.get(rel).add(agentId);
        };
        for (const ch of changes) {
          const srcFile = path.join(isolation.worktreePath, ch.file_path);
          const dstFile = path.join(repoRoot, ch.file_path);
          const prevAgents = owners.get(ch.file_path);
          if (prevAgents && [...prevAgents].some(a => a !== agentId)) {
            const saved = ch.change_type === 'deleted' ? null : preserveAgentCopy(srcFile, sessionId, agentId, ch.file_path);
            conflicts.push({
              file_path: ch.file_path,
              agents: [...prevAgents, agentId],
              reason: `Concurrent modification detected on ${ch.file_path} between ${[...prevAgents].join(', ')} and ${agentId}.${saved ? ` ${agentId}'s version saved at ${saved}.` : ''}`,
              diff_text: ch.diff_text,
              saved_copy: saved,
            });
            continue;
          }

          // The worktree started from `base`. If the workspace copy no longer matches `base`, someone
          // (the user, or an earlier step) changed it since: never overwrite or delete it blindly.
          const baseId = base ? gitBlobId(repoRoot, base, ch.file_path) : null;
          const currentId = gitWorkingBlobId(repoRoot, ch.file_path);
          if (base && baseId !== currentId) {
            const alreadyApplied = ch.change_type === 'deleted' ? currentId === null : filesEqual(srcFile, dstFile);
            if (alreadyApplied) { recordOwner(ch.file_path); continue; }
            const saved = ch.change_type === 'deleted' ? null : preserveAgentCopy(srcFile, sessionId, agentId, ch.file_path);
            conflicts.push({
              file_path: ch.file_path,
              agents: [agentId],
              reason: `${ch.file_path} has uncommitted changes in the workspace that ${agentId} did not start from; `
                + `${ch.change_type === 'deleted' ? 'not deleting it' : 'not overwriting it'}.${saved ? ` ${agentId}'s version saved at ${saved}.` : ''}`,
              diff_text: ch.diff_text,
              saved_copy: saved,
            });
            continue;
          }

          if (ch.change_type === 'deleted') {
            if (fs.existsSync(dstFile)) fs.unlinkSync(dstFile);
          } else if (fs.existsSync(srcFile)) {
            fs.mkdirSync(path.dirname(dstFile), { recursive: true });
            fs.copyFileSync(srcFile, dstFile);
          }
          recordOwner(ch.file_path);
        }
      });
    } else if (changes.length > 0) {
      for (const ch of changes) {
        if (!owners.has(ch.file_path)) owners.set(ch.file_path, new Set());
        owners.get(ch.file_path).add(agentId);
      }
    }

    if (isolation.isolated && isolation.worktreePath) {
      this.cleanupWorktree(isolation.worktreePath);
    }

    return { changes, conflicts };
  }

  cleanupWorktree(worktreePath) {
    const meta = this.worktrees.get(worktreePath);
    if (meta) {
      runGit(meta.repoDir, ['worktree', 'remove', '--force', worktreePath]);
      this.worktrees.delete(worktreePath);
    }
    try {
      if (fs.existsSync(worktreePath)) fs.rmSync(worktreePath, { recursive: true, force: true });
    } catch {}
  }

  cleanupSession(sessionId) {
    for (const [wtPath, meta] of [...this.worktrees.entries()]) {
      if (meta.sessionId === sessionId) this.cleanupWorktree(wtPath);
    }
    this.fileOwners.delete(sessionId);
  }
}
