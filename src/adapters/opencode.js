import { BaseCLIAdapter } from './base.js';

export class OpenCodeAdapter extends BaseCLIAdapter {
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
