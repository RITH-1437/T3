import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';

export class ClixadAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['login'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      const mjs = resolvedPath && process.platform === 'win32'
        ? path.join(path.dirname(resolvedPath), 'node_modules', 'clixad', 'dist', 'clixad.mjs')
        : null;
      const inv = mjs && fs.existsSync(mjs)
        ? { cmd: process.execPath, args: [mjs, 'whoami'], shell: false }
        : resolveInvocation(this.cliCommand, resolvedPath, ['whoami']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      if (/@/.test(out) && !/not logged in/i.test(out)) return 'authenticated';
      if (/not logged in|please login|sign in/i.test(out)) return 'unauthenticated';
    } catch {}
    return 'unknown';
  }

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
