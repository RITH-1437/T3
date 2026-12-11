import { BaseCLIAdapter } from './base.js';

export class CodexAdapter extends BaseCLIAdapter {
  buildRunArgs(prompt, options = {}) {
    // codex exec reads instructions from stdin ("-"), avoiding cmd.exe escaping & length limits on Windows.
    // --skip-git-repo-check: T3 workspaces are not always git repos (codex refuses otherwise).
    // --color never: keep ANSI escapes out of captured output.
    const args = ['exec', '--skip-git-repo-check', '--color', 'never'];
    // Write-capable steps get a sandbox that can write inside the workspace only.
    args.push('--sandbox', options.permission === 'write' ? 'workspace-write' : 'read-only');
    if (options.model) args.push('--model', options.model);
    if (options.json) args.push('--json');
    args.push('-');
    return { args, stdin: String(prompt || '') };
  }
}
