import { BaseCLIAdapter } from './base.js';

export class ClaudeAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // claude -p/--print runs non-interactively and reads the prompt from stdin when none is given.
    // stdin avoids Windows command-line length limits, cmd.exe shim re-parsing, and prompts that
    // start with "-" being read as flags.
    const args = ['-p', '--output-format', options.outputFormat || 'text'];
    // full: every tool runs without asking (print mode cannot show prompts).
    // write: may edit files in the workspace. read: default print-mode behaviour, where tools that
    // need permission are denied.
    if (options.permission === 'full') args.push('--permission-mode', 'bypassPermissions');
    else if (options.permission === 'write') args.push('--permission-mode', 'acceptEdits');
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.addDir) args.push('--add-dir', options.addDir);
    return { args, stdin: String(prompt || '') };
  }
}
