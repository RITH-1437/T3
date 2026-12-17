import { spawn, spawnSync } from 'node:child_process';
import { detectCommand, safeReadHelp, redactSecrets, short, killProcessTree } from '../core/utils.js';

const DETECT_TTL_MS = 60_000;
// cmd.exe re-parses the whole command line of a .cmd/.bat shim, so these characters in an
// argument could chain extra commands, and newlines silently truncate it.
const CMD_UNSAFE = /[\r\n"%!^&|<>()]/;

export class UnsafeArgumentError extends Error {}

export function resolveInvocation(command, resolvedPath, args) {
  const p = (resolvedPath || command).toLowerCase();
  if (process.platform === 'win32') {
    if (p.endsWith('.ps1')) {
      return { cmd: 'powershell.exe', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolvedPath, ...args], shell: false };
    }
    if (p.endsWith('.cmd') || p.endsWith('.bat')) {
      const bad = args.find(a => CMD_UNSAFE.test(String(a)));
      if (bad !== undefined) {
        throw new UnsafeArgumentError(`Refusing to pass an argument containing shell metacharacters or newlines to ${resolvedPath}; send the prompt over stdin instead.`);
      }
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
    this._detectCache = null;
  }

  /** Cached detection: spawning `where`, `--help` and `--version` before every run is slow. */
  detect({ force = false } = {}) {
    const c = this._detectCache;
    if (!force && c && Date.now() - c.at < DETECT_TTL_MS) return c.value;
    const value = this._detectUncached();
    this._detectCache = { at: Date.now(), value };
    return value;
  }

  _detectUncached() {
    const found = detectCommand(this.cliCommand);
    const help = found.installed ? safeReadHelp(this.cliCommand) : { ok: false, text: 'CLI not found on PATH', status: -1 };
    const version = found.installed ? this.version(found.path) : null;
    const authStatus = found.installed ? this.checkAuthStatus(found.path, help.text) : 'missing';
    return {
      id: this.id,
      installed: found.installed,
      path: found.path,
      version,
      helpOk: help.ok,
      helpPreview: short(help.text, 800),
      authStatus,
    };
  }

  /** Subclasses override this to probe real OAuth/session status quickly. */
  checkAuthStatus(resolvedPath, helpText) {
    return this.inferAuthStatus(helpText);
  }

  /** Subclasses override this to return CLI args that start the official OAuth browser login. */
  getLoginArgs() {
    return ['login'];
  }

  /** Launch the CLI's official OAuth browser sign-in flow and capture any verification URL. */
  async startOAuthLogin({ cwd = process.cwd(), onComplete } = {}) {
    const det = this.detect({ force: true });
    if (!det.installed) {
      return { ok: false, error: `${this.cliCommand} is not installed or not on PATH.` };
    }
    const loginArgs = this.getLoginArgs();
    const inv = det.nodeEntry
      ? { cmd: process.execPath, args: [det.nodeEntry, ...loginArgs], shell: false }
      : resolveInvocation(this.cliCommand, det.path, loginArgs);

    const child = spawn(inv.cmd, inv.args, {
      cwd,
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
      shell: inv.shell,
      windowsHide: false, // allow OAuth browser/prompt launch cleanly on Windows
    });

    const extractCleanUrl = (raw) => {
      const stripped = String(raw || '')
        .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '') // OSC sequences (hyperlinks)
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');           // CSI color codes
      const m = stripped.match(/https?:\/\/[^\s"'<>`\x00-\x1F\x7F]+/i);
      if (!m) return null;
      return m[0].replace(/[.,;:)\]]+$/, '');
    };

    let output = '';
    let authUrl = null;
    let notifyUrl = null;
    const collect = (d) => {
      output += redactSecrets(d.toString('utf8'));
      if (output.length > 8000) output = output.slice(-8000);
      if (!authUrl) {
        const found = extractCleanUrl(output);
        if (found) {
          authUrl = found;
          notifyUrl?.();
        }
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('close', (code) => {
      onComplete?.({ ok: code === 0, exitCode: code, output });
    });

    // Wait up to 4.5s (resolving immediately once a clean OAuth URL is captured or the CLI exits)
    await new Promise((r) => {
      const done = () => { clearTimeout(t); r(); };
      notifyUrl = done;
      const t = setTimeout(done, 4500);
      child.once('close', done);
      child.once('error', done);
    });

    const cleanOut = output
      .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
      .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
      .trim();
    return {
      ok: true,
      started: true,
      pid: child.pid ?? null,
      command: `${this.cliCommand} ${loginArgs.join(' ')}`,
      authUrl: authUrl || extractCleanUrl(cleanOut),
      output: short(cleanOut, 600),
    };
  }

  version(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['--version']); // safe constant arg
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 10000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''} ${r.stderr || ''}`.trim();
      return out.split(/\r?\n/).find(Boolean)?.slice(0, 120) || null;
    } catch { return null; }
  }

  inferAuthStatus() {
    return 'unauthorized';
  }

  /** Run a minimal read-only ping against the real CLI to verify end-to-end execution and auth. */
  async testConnection(options = {}) {
    const started = Date.now();
    const res = await this.runPrompt('Reply with only the single word: OK', {
      cwd: options.cwd || process.cwd(),
      model: options.model || undefined,
      permission: 'read',
      timeoutMs: options.timeoutMs ?? 45_000,
    });
    const latencyMs = Date.now() - started;
    const combined = `${res.error || ''}\n${res.stderr || ''}\n${res.output || ''}`.toLowerCase();
    let authStatus = 'unauthorized';
    if (res.ok) {
      authStatus = 'authenticated';
    } else if (res.status === 'missing') {
      authStatus = 'missing';
    } else if (/unauthori[sz]ed|not logged in|please login|sign in|api[_\s-]?key|401|403|authentication|credentials/i.test(combined)) {
      authStatus = 'unauthorized';
    } else {
      authStatus = 'error';
    }
    return {
      ok: res.ok,
      status: res.status,
      authStatus,
      latencyMs,
      output: short(res.output || '', 300),
      error: res.error ? short(res.error, 400) : null,
      exitCode: res.exitCode ?? null,
      testedAt: new Date().toISOString(),
    };
  }

  capabilities() { return this.definition.capabilities || []; }

  buildRunArgs(prompt, options = {}) {
    throw new Error('buildRunArgs not implemented');
  }

  async runPrompt(prompt, options = {}) {
    let detection = this.detect();
    if (!detection.installed) detection = this.detect({ force: true }); // maybe installed since last check
    if (!detection.installed) {
      return { ok: false, status: 'missing', error: `${this.cliCommand} is not installed or not on PATH.`, detection };
    }
    if (options.model && !/^[A-Za-z0-9][\w.:/[\]-]{0,80}$/.test(String(options.model))) {
      return { ok: false, status: 'invalid_config', error: `Invalid model name for ${this.cliCommand}: ${options.model}`, detection };
    }
    const { args, stdin } = this.buildRunArgs(prompt, options);
    return await this._spawn(args, { ...options, stdin, detection });
  }

  _spawn(args, options = {}) {
    const timeoutMs = options.timeoutMs ?? 300000;
    const cwd = options.cwd || process.cwd();
    const startedAt = new Date().toISOString();
    const detection = options.detection || {};
    let inv;
    try {
      inv = resolveInvocation(this.cliCommand, detection.path, args);
    } catch (err) {
      return Promise.resolve({
        ok: false, status: 'spawn_error', error: err.message, output: '', stdout: '', stderr: '',
        exitCode: null, startedAt, finishedAt: new Date().toISOString(), args, detection,
      });
    }
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let cancelled = false;

      if (options.signal?.aborted) {
        return resolve({
          ok: false,
          status: 'cancelled',
          output: '',
          error: 'Cancelled before start',
          stdout: '',
          stderr: '',
          exitCode: null,
          startedAt,
          finishedAt: new Date().toISOString(),
          args,
          detection,
        });
      }

      const child = spawn(inv.cmd, inv.args, {
        cwd,
        env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0', ...(options.env || {}) },
        shell: inv.shell,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      if (typeof options.onSpawn === 'function') options.onSpawn(child);

      const onAbort = () => {
        cancelled = true;
        killProcessTree(child);
      };
      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
      };

      // Decode as a stream so a multi-byte character split across chunks is not turned into U+FFFD.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d) => {
        const text = redactSecrets(d.toString());
        stdout += text;
        if (stdout.length > 250000) stdout = stdout.slice(0, 250000) + '\n...[truncated]';
        options.onStdout?.(text);
      });
      child.stderr.on('data', (d) => {
        const text = redactSecrets(d.toString());
        stderr += text;
        if (stderr.length > 120000) stderr = stderr.slice(0, 120000) + '\n...[truncated]';
        options.onStderr?.(text);
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          ok: false,
          status: cancelled ? 'cancelled' : 'spawn_error',
          error: cancelled ? 'Cancelled by user' : redactSecrets(err.message),
          output: redactSecrets(stdout.trim()),
          stdout: redactSecrets(stdout),
          stderr: redactSecrets(stderr),
          exitCode: null,
          pid: child.pid ?? null,
          startedAt,
          finishedAt: new Date().toISOString(),
          args,
          detection,
        });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        const out = redactSecrets(stdout.trim());
        const err = redactSecrets(stderr.trim());
        const status = cancelled ? 'cancelled' : (timedOut ? 'timeout' : (code === 0 ? 'completed' : 'failed'));
        resolve({
          ok: code === 0 && !timedOut && !cancelled,
          status,
          output: out,
          error: cancelled
            ? 'Cancelled by user'
            : (timedOut ? `Timed out after ${timeoutMs}ms` : (code === 0 ? null : (err || out || `Exit code ${code}`))),
          stdout: out,
          stderr: err,
          exitCode: code,
          pid: child.pid ?? null,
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
