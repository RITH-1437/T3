import { BaseCLIAdapter } from './base.js';

export class AgyAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // agy --print runs non-interactively. agy ships as a native .exe, so the prompt can be an
    // argument; if it is ever installed as a .cmd shim, the base adapter refuses unsafe arguments.
    const args = [];
    if (options.permission === 'write') args.push('--mode', 'accept-edits');
    args.push('--print', '--output-format', options.outputFormat || 'text');
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.project) args.push('--project', options.project);
    args.push(prompt);
    return { args };
  }
}
