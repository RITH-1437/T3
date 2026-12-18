import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function detectCommand(command) {
  const which = process.platform === 'win32' ? 'where' : 'which';
  const r = spawnSync(which, [command], { encoding: 'utf8', shell: process.platform === 'win32', windowsHide: true });
  const matches = r.status === 0 ? String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  let foundPath = matches[0] || null;
  if (process.platform === 'win32' && matches.length > 1) {
    const priority = ['.exe', '.cmd', '.bat', '.ps1', '.com'];
    for (const ext of priority) {
      const m = matches.find(p => p.toLowerCase().endsWith(ext));
      if (m) { foundPath = m; break; }
    }
  }
  return { command, installed: !!foundPath, path: foundPath };
}

export function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 2000 });
      if (r.error || r.status !== 0) {
        try { child.kill('SIGKILL'); } catch {}
        try { child.kill(); } catch {}
      }
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        try { child.kill('SIGKILL'); } catch {}
      }, 1500).unref?.();
    }
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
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
    /\brm\s+-rf\b/, /\bdel\s+\/[sfq]/, /\bremove-item\b.*\b-recurse\b.*\b-force\b/,
    // "format" alone is far too common ("module format", "format the output"); match formatting a drive.
    /\bformat(\.com)?\s+[a-z]:/, /\bformat-volume\b/, /\bdiskpart\b/,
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

/** One-line label: whitespace collapsed, cut with an ellipsis (no truncation banner). */
export function oneLine(text, n = 60) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '\u2026' : s;
}

export function short(text, n = 4000) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(0, n) + `\n...[truncated ${s.length - n} chars]` : s;
}
