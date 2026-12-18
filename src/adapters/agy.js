import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

export class AgyAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['login', '--no-browser'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      // Official agy auth check: exits 0 if signed in (OAuth or configured provider), 1 otherwise.
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['login', '--status']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      if (r.status === 0) return 'authenticated';
    } catch {}
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // agy --print=<prompt> runs a single prompt non-interactively. Attaching the prompt with "="
    // avoids agy consuming the next flag (e.g. --output-format) as the prompt value, and prevents
    // prompts starting with "-" from being parsed as flags.
    const canWrite = options.permission === 'write' || options.permission === 'full';
    const args = [
      '--mode', canWrite ? 'accept-edits' : 'plan',
      '--output-format', options.outputFormat || 'text',
      '--disable-slash-commands',
    ];
    // Headless agy cannot show interactive tool-permission prompts; auto-approve tools for write/full steps.
    if (canWrite) args.push('--dangerously-skip-permissions');
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.project) args.push('--project', options.project);
    if (options.addDir) args.push('--add-dir', options.addDir);
    args.push(`--print=${String(prompt || '')}`);
    return { args };
  }
}
