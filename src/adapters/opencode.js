import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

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
      // Require an actual OAuth provider entry, not API-key-only
      if (/\boauth\b/i.test(out) && !/no credentials|not logged in/i.test(out)) return 'authenticated';
    } catch {}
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
