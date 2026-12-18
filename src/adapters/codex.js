import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

export class CodexAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['login', '--device-auth'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['login', 'status']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      // Require OAuth login (ChatGPT), not API-key-only
      if (/logged in/i.test(out) && !/not logged in|api[_\s-]?key/i.test(out)) return 'authenticated';
    } catch {}
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // codex exec reads instructions from stdin ("-"), avoiding cmd.exe escaping & length limits on Windows.
    // --skip-git-repo-check: T3 workspaces are not always git repos (codex refuses otherwise).
    // --color never: keep ANSI escapes out of captured output.
    const args = ['exec', '--skip-git-repo-check', '--color', 'never'];
    // full: no sandbox. write: may write inside the workspace only. read: read-only sandbox.
    const sandbox = { full: 'danger-full-access', write: 'workspace-write' }[options.permission] || 'read-only';
    args.push('--sandbox', sandbox);
    if (options.model) args.push('--model', options.model);
    if (options.json) args.push('--json');
    args.push('-');
    return { args, stdin: String(prompt || '') };
  }
}
