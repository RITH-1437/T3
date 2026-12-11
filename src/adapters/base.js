import { spawn, spawnSync } from 'node:child_process';
import { detectCommand, safeReadHelp, redactSecrets, short } from '../core/utils.js';

function resolveInvocation(command, resolvedPath, args) {
  const p = (resolvedPath || command).toLowerCase();
  if (process.platform === 'win32') {
    if (p.endsWith('.ps1')) {
      return { cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolvedPath, ...args], shell: false };
    }
    if (p.endsWith('.cmd') || p.endsWith('.bat')) {
      return { cmd: 'cmd.exe', args: ['/d', '/s', '/c', resolvedPath, ...args], shell: false };
    }
  }
  // direct executable
  return { cmd: resolvedPath || command, args, shell: false };
}

export class BaseCLIAdapter {
  constructor(definition) {
    this.definition = definition;
    this.id = definition.id;
    this.name = definition.name;
    this.cliCommand = definition.cliCommand;
  }

  detect() {
    const found = detectCommand(this.cliCommand);
    const help = found.installed ? safeReadHelp(this.cliCommand) : { ok: false, text: 'CLI not found on PATH', status: -1 };
    const version = found.installed ? this.version(found.path) : null;
    return {
      id: this.id,
      installed: found.installed,
      path: found.path,
      version,
      helpOk: help.ok,
      helpPreview: short(help.text, 800),
      authStatus: this.inferAuthStatus(help.text),
    };
  }

  version(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['--version']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 10000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''} ${r.stderr || ''}`.trim();
      return out.split(/\r?\n/).find(Boolean)?.slice(0, 120) || null;
    } catch { return null; }
  }

  inferAuthStatus(helpText) {
    const t = String(helpText || '').toLowerCase();
    if (t.includes('login') && t.includes('logout')) return 'unknown';
    return 'unknown';
  }

  capabilities() { return this.definition.capabilities || []; }

  buildRunArgs(prompt, options = {}) {
    throw new Error('buildRunArgs not implemented');
  }

  async runPrompt(prompt, options = {}) {
    const detection = this.detect();
    if (!detection.installed) {
      return { ok: false, status: 'missing', error: `${this.cliCommand} is not installed or not on PATH.`, detection };
    }
    const { args, stdin } = this.buildRunArgs(prompt, options);
    return await this._spawn(args, { ...options, stdin, detection });
  }

  _spawn(args, options = {}) {
    const timeoutMs = options.timeoutMs ?? 300000;
    const cwd = options.cwd || process.cwd();
    const startedAt = new Date().toISOString();
    const detection = options.detection || {};
    const inv = resolveInvocation(this.cliCommand, detection.path, args);
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      const child = spawn(inv.cmd, inv.args, {
        cwd,
        env: { ...process.env, ...(options.env || {}) },
        shell: inv.shell,
        windowsHide: true,
      });
      if (typeof options.onSpawn === 'function') options.onSpawn(child);

      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000).unref?.();
      }, timeoutMs);

      child.stdout.on('data', (d) => { stdout += d.toString(); if (stdout.length > 200000) stdout = stdout.slice(0, 200000) + '\n...[truncated]'; options.onStdout?.(d.toString()); });
      child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 100000) stderr = stderr.slice(0, 100000) + '\n...[truncated]'; options.onStderr?.(d.toString()); });
      child.on('error', (err) => {
        if (settled) return; settled = true; clearTimeout(timer);
        resolve({ ok: false, status: 'spawn_error', error: redactSecrets(err.message), stdout: redactSecrets(stdout), stderr: redactSecrets(stderr), exitCode: null, startedAt, finishedAt: new Date().toISOString(), args });
      });
      child.on('close', (code) => {
        if (settled) return; settled = true; clearTimeout(timer);
        const out = redactSecrets(stdout.trim());
        const err = redactSecrets(stderr.trim());
        resolve({
          ok: code === 0 && !timedOut,
          status: timedOut ? 'timeout' : (code === 0 ? 'completed' : 'failed'),
          output: out,
          error: timedOut ? `Timed out after ${timeoutMs}ms` : (code === 0 ? null : (err || out || `Exit code ${code}`)),
          stdout: out,
          stderr: err,
          exitCode: code,
          startedAt,
          finishedAt: new Date().toISOString(),
          args,
          detection,
        });
      });

      if (options.stdin) {
        try { child.stdin.write(options.stdin); child.stdin.end(); } catch {}
      } else {
        try { child.stdin.end(); } catch {}
      }
    });
  }
}
