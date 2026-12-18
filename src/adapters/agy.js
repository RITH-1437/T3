import { BaseCLIAdapter } from './base.js';

export class AgyAdapter extends BaseCLIAdapter {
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
