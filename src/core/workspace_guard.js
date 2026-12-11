import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { short } from './utils.js';

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '.t3-worktrees', 'data']);
const MAX_SNAPSHOT_FILES = 1200;
const MAX_FILE_READ_BYTES = 128 * 1024;

function runGit(cwd, args, timeout = 15000) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', timeout, windowsHide: true });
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
    if (count >= MAX_SNAPSHOT_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (count >= MAX_SNAPSHOT_FILES) return;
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

export function diffSnapshots(beforeMap, afterMap) {
  const changes = [];
  const allPaths = new Set([...beforeMap.keys(), ...afterMap.keys()]);
  for (const rel of allPaths) {
    const b = beforeMap.get(rel);
    const a = afterMap.get(rel);
    if (!b && a) {
      changes.push({
        file_path: rel,
        change_type: 'added',
        diff_text: buildSimpleDiff(rel, null, a.content ?? '[binary or large file]'),
        preview_text: a.content != null ? short(a.content, 6000) : null,
      });
    } else if (b && !a) {
      changes.push({
        file_path: rel,
        change_type: 'deleted',
        diff_text: buildSimpleDiff(rel, b.content ?? '[binary or large file]', null),
        preview_text: null,
      });
    } else if (b && a && b.hash !== a.hash) {
      changes.push({
        file_path: rel,
        change_type: 'modified',
        diff_text: buildSimpleDiff(rel, b.content ?? '[binary or large file]', a.content ?? '[binary or large file]'),
        preview_text: a.content != null ? short(a.content, 6000) : null,
      });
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
  prepareIsolation({ workspace, sessionId, agentId, stepId, isolate = false, track = true }) {
    const resolved = path.resolve(workspace || process.cwd());
    if (!isolate || !isGitRepo(resolved) || !gitHeadExists(resolved)) {
      // Read-only steps skip change tracking: snapshotting is costly, and their "changes" would
      // really be concurrent writers' edits.
      return { cwd: resolved, isolated: false, worktreePath: null, snapshot: track ? snapshotDirectory(resolved) : null };
    }
    const baseTmp = path.join(os.tmpdir(), 't3-worktrees', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_'));
    fs.mkdirSync(baseTmp, { recursive: true });
    const safeAgent = `${agentId}_${stepId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    const worktreePath = path.join(baseTmp, safeAgent);
    if (fs.existsSync(worktreePath)) {
      this.cleanupWorktree(worktreePath);
    }
    const r = runGit(resolved, ['worktree', 'add', '--detach', worktreePath, 'HEAD']);
    if (r.status !== 0) {
      return { cwd: resolved, isolated: false, worktreePath: null, snapshot: track ? snapshotDirectory(resolved) : null, note: r.stderr || 'Worktree fallback to shared workspace' };
    }
    this.worktrees.set(worktreePath, { repoDir: resolved, worktreePath, sessionId, agentId });
    return { cwd: worktreePath, isolated: true, worktreePath, snapshot: snapshotDirectory(worktreePath) };
  }

  /**
   * Capture changes after a step finishes, and if isolated in a worktree, safely apply non-conflicting
   * file changes back into the primary workspace (or flag conflicts for CEO T3).
   */
  async finalizeIsolation({ workspace, isolation, sessionId, agentId, applyChanges = true }) {
    const resolved = path.resolve(workspace || process.cwd());
    const targetCwd = isolation.cwd || resolved;
    const changes = isolation.snapshot ? diffSnapshots(isolation.snapshot, snapshotDirectory(targetCwd)) : [];
    const conflicts = [];

    if (!this.fileOwners.has(sessionId)) this.fileOwners.set(sessionId, new Map());
    const owners = this.fileOwners.get(sessionId);

    if (isolation.isolated && isolation.worktreePath && changes.length > 0 && applyChanges) {
      await this.withWriteLock(resolved, async () => {
        for (const ch of changes) {
          const prevAgents = owners.get(ch.file_path);
          if (prevAgents && [...prevAgents].some(a => a !== agentId)) {
            conflicts.push({
              file_path: ch.file_path,
              agents: [...prevAgents, agentId],
              reason: `Concurrent modification detected on ${ch.file_path} between ${[...prevAgents].join(', ')} and ${agentId}.`,
              diff_text: ch.diff_text,
            });
            continue;
          }
          const srcFile = path.join(isolation.worktreePath, ch.file_path);
          const dstFile = path.join(resolved, ch.file_path);
          if (ch.change_type === 'deleted') {
            if (fs.existsSync(dstFile)) fs.unlinkSync(dstFile);
          } else if (fs.existsSync(srcFile)) {
            fs.mkdirSync(path.dirname(dstFile), { recursive: true });
            fs.copyFileSync(srcFile, dstFile);
          }
          if (!owners.has(ch.file_path)) owners.set(ch.file_path, new Set());
          owners.get(ch.file_path).add(agentId);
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
