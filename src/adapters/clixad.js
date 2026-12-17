import fs from 'node:fs';
import path from 'node:path';
import { BaseCLIAdapter } from './base.js';

export class ClixadAdapter extends BaseCLIAdapter {
  _detectUncached() {
    const det = super._detectUncached();
    // On Windows, npm installs clixad as a .cmd shim pointing to node_modules/clixad/dist/clixad.mjs.
    // Resolving the underlying .mjs lets us run it directly via Node (shell: false) so multiline
    // prompts and quotes work safely without cmd.exe metacharacter issues.
    if (det.installed && det.path && process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(det.path)) {
      const mjs = path.join(path.dirname(det.path), 'node_modules', 'clixad', 'dist', 'clixad.mjs');
      if (fs.existsSync(mjs)) {
        return { ...det, nodeEntry: mjs };
      }
    }
    return det;
  }

  buildRunArgs(prompt, options = {}) {
    // clixad -p "<task>" runs headless agent mode (read-only tools);
    // clixad ask "<prompt>" runs a fast one-shot answer with no tools.
    const text = String(prompt || '');
    const args = options.oneShot ? ['ask', text] : ['-p', text];
    return { args };
  }

  async runPrompt(prompt, options = {}) {
    let detection = this.detect();
    if (!detection.installed) detection = this.detect({ force: true });
    if (!detection.installed) {
      return { ok: false, status: 'missing', error: `${this.cliCommand} is not installed or not on PATH.`, detection };
    }
    const { args } = this.buildRunArgs(prompt, options);
    if (detection.nodeEntry) {
      // Spawn directly via Node executable to avoid cmd.exe shim quoting limits
      return await this._spawn([detection.nodeEntry, ...args], {
        ...options,
        detection: { ...detection, path: process.execPath },
      });
    }
    return await this._spawn(args, { ...options, detection });
  }
}
