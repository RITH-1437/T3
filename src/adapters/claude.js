import { BaseCLIAdapter } from './base.js';

export class ClaudeAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // claude -p/--print runs non-interactively.
    const args = ['-p', '--output-format', options.outputFormat || 'text'];
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.addDir) args.push('--add-dir', options.addDir);
    // pass prompt as argument
    args.push(prompt);
    return { args };
  }
}
