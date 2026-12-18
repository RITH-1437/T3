import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

/** Candidate OpenCode credential stores (auth.json) across platforms. */
export function openCodeAuthFiles() {
  const home = os.homedir();
  const files = [];
  if (process.env.XDG_DATA_HOME) files.push(path.join(process.env.XDG_DATA_HOME, 'opencode', 'auth.json'));
  files.push(path.join(home, '.local', 'share', 'opencode', 'auth.json'));
  files.push(path.join(home, '.config', 'opencode', 'auth.json'));
  if (process.env.LOCALAPPDATA) files.push(path.join(process.env.LOCALAPPDATA, 'opencode', 'auth.json'));
  if (process.env.APPDATA) files.push(path.join(process.env.APPDATA, 'opencode', 'auth.json'));
  return [...new Set(files)];
}

/** True when OpenCode's credential store contains at least one provider entry. */
export function openCodeHasStoredCredentials(files = openCodeAuthFiles()) {
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length > 0) return true;
    } catch {}
  }
  return false;
}

export class OpenCodeAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['auth', 'login'];
  }

  needsInteractiveTerminal() {
    return true;
  }

  getLogoutArgs() {
    return ['auth', 'logout'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['auth', 'list']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      if (/no credentials|not logged in/i.test(out)) return 'unauthorized';
      if (/\boauth\b/i.test(out)) return 'authenticated';
    } catch {}
    // `auth list` is a TUI and prints nothing when stdout is a pipe (systemd), so
    // read the credential store directly before declaring the agent unauthorized.
    if (openCodeHasStoredCredentials()) return 'authenticated';
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // opencode run reads the prompt from stdin when no positional message is given,
    // avoiding Windows .cmd shim metacharacter and command-line length issues.
    const args = ['run', '--archived', '--format', options.json ? 'json' : 'default'];
    if (options.permission === 'full' || options.permission === 'write') {
      args.push('--auto');
    }
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    return { args, stdin: String(prompt || '') };
  }
}
