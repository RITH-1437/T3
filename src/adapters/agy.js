import { BaseCLIAdapter } from './base.js';

export class AgyAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // agy --print runs non-interactively.
    const args = ['--print', '--output-format', options.outputFormat || 'text'];
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.project) args.push('--project', options.project);
    args.push(prompt);
    return { args };
  }
}
