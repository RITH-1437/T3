import { BaseCLIAdapter } from './base.js';

export class CodexAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // codex exec is the non-interactive mode per `codex --help`.
    const args = ['exec'];
    if (options.model) args.push('--model', options.model);
    // Keep it safe/non-interactive; user can configure further in real usage.
    if (options.json) args.push('--json');
    args.push(prompt);
    return { args };
  }
}
