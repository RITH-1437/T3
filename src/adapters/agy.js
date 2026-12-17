import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

export class AgyAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['login'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['usage']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      // Require actual OAuth sign-in (agy usage succeeds with exit 0); API-key-only mode returns exit != 0.
      if (r.status === 0 && !/not logged in|please login|sign in|unauthori[sz]ed|api key/i.test(out)) return 'authenticated';
    } catch {}
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // agy --print=<prompt> runs a single prompt non-interactively. Attaching the prompt with "="
    // avoids agy consuming the next flag (e.g. --output-format) as the prompt value, and prevents
    // prompts starting with "-" from being parsed as flags.
    const args = [
      // agy has no bypass mode; full access maps to its most permissive mode, accept-edits.
      '--mode', options.permission === 'write' || options.permission === 'full' ? 'accept-edits' : 'plan',
      '--output-format', options.outputFormat || 'text',
      '--disable-slash-commands',
    ];
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.project) args.push('--project', options.project);
    if (options.addDir) args.push('--add-dir', options.addDir);
    args.push(`--print=${String(prompt || '')}`);
    return { args };
  }
}
