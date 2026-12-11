import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function detectCommand(command) {
  const which = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(which, [command], { encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true });
  const foundPath = r.status === 0 ? String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) : null;
  return { command, installed: !!foundPath, path: foundPath };
}

export function safeReadHelp(command) {
  try {
    // On windows, command may be a .ps1/.cmd shim; use shell for help probe only.
    const r = spawnSync(command, ['--help'], { encoding: 'utf8', timeout: 10000, shell: process.platform === 'win32', windowsHide: true });
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
    return { ok: r.status === 0 || text.length > 0, text: text.slice(0, 4000), status: r.status };
  } catch (e) {
    return { ok: false, text: String(e.message || e), status: -1 };
  }
}

export function redactSecrets(text) {
  if (!text) return text;
  return String(text)
    .replace(/(sk-[A-Za-z0-9]{8})[A-Za-z0-9]+/g, '$1***REDACTED***')
    .replace(/(ghp_[A-Za-z0-9]{8})[A-Za-z0-9]+/g, '$1***REDACTED***')
    .replace(/(AKIA[0-9A-Z]{6})[0-9A-Z]+/g, '$1***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1***REDACTED***');
}

export function isDangerousCommand(command) {
  const s = String(command || '').toLowerCase();
  const patterns = [
    /\brm\s+-rf\b/, /\bdel\s+\/[sfq]/, /\bremove-item\b.*\b-recurse\b.*\b-force\b/, /\bformat\b/,
    /\bshutdown\b/, /\breboot\b/, /\breg\s+delete\b/, /\bmkfs\b/, /\bdd\s+if=/,
    /\bgit\s+reset\s+--hard\b/, /\bgit\s+clean\s+-fd/,
    /\binvoke-webrequest\b.*\|\s*iex/, /curl[^\n|]*\|\s*(sh|bash|powershell)/,
  ];
  return patterns.some(p => p.test(s));
}

export function withinWorkspace(targetPath, workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(targetPath);
  return target === root || target.startsWith(root + path.sep);
}

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }

export function short(text, n = 4000) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s;
}
