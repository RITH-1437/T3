import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';
import { redactSecrets } from '../core/utils.js';

/** "run_command" -> "Run command"; tool steps arrive with snake_case or SCREAMING_CASE names. */
function humanizeStep(name) {
  const s = String(name || '').replace(/^(?:CORTEX_STEP_TYPE_|STEP_TYPE_)/i, '').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return s ? s[0].toUpperCase() + s.slice(1) : 'Tool';
}

/** Short detail for a tool step, from whichever field agy filled in. */
function stepDetail(u) {
  const input = u.tool_input || u.input || u.args || {};
  const raw = u.command ?? u.file_path ?? u.path ?? input.command ?? input.CommandLine ?? input.file_path ?? input.AbsolutePath
    ?? input.path ?? input.query ?? input.Query ?? input.url ?? u.summary ?? u.description ?? '';
  const one = String(raw).replace(/\s+/g, ' ').trim();
  return one.length > 120 ? `${one.slice(0, 117)}...` : one;
}

/**
 * Turns agy's `--output-format stream-json` NDJSON into readable text as it arrives.
 *   {"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"..."}}
 *   {"event":"result","result":{"status":"SUCCESS","response":"...","usage":{...}}}
 * push(chunk) returns text to show live (reply words, "▸ Run command: npm test" lines); finish()
 * returns the final reply plus the result event.
 */
export class AgyStreamParser {
  constructor() {
    this.buffer = '';
    this.deltas = [];
    this.result = null;
    this.announcedSteps = new Set();
    this.plain = []; // non-JSON lines (older agy builds): used as the reply if nothing else is
  }

  push(chunk) {
    this.buffer += chunk;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop();
    return lines.map(line => this._line(line)).join('');
  }

  finish() {
    const tail = this.buffer.trim() ? this._line(this.buffer) : '';
    this.buffer = '';
    const fallback = this.deltas.join('').trim() || this.plain.join('\n').trim();
    const response = typeof this.result?.response === 'string' ? this.result.response.trim() : '';
    return { output: redactSecrets(response || fallback), result: this.result, tail };
  }

  _line(rawLine) {
    const line = redactSecrets(rawLine);
    const trimmed = line.trim();
    if (!trimmed) return '';
    let evt;
    try { evt = JSON.parse(trimmed); } catch { evt = null; }
    if (!evt || typeof evt !== 'object') {
      this.plain.push(line.replace(/\r$/, ''));
      return `${line}\n`;
    }
    if (evt.event === 'result') {
      this.result = evt.result || {};
      return '';
    }
    if (evt.event !== 'step_update') return ''; // init and other events stay out of the live view
    const u = evt.step_update || {};
    const type = String(u.step_type || '');
    if (type === 'agent_response' || type === 'planner_response') {
      if (typeof u.text_delta === 'string' && u.text_delta) {
        this.deltas.push(u.text_delta);
        return u.text_delta;
      }
      return '';
    }
    if (!type || type === 'user_input') return '';
    // A tool or other step: announce it once, when it first appears.
    const key = `${u.step_index ?? ''}:${type}`;
    if (this.announcedSteps.has(key)) return '';
    this.announcedSteps.add(key);
    const detail = stepDetail(u);
    return `\n▸ ${humanizeStep(u.tool_name || u.name || type)}${detail ? `: ${detail}` : ''}\n`;
  }
}

export class AgyAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['login'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      // Official agy auth check: exits 0 if signed in (OAuth or configured provider), 1 otherwise.
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['login', '--status']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      if (r.status === 0) return 'authenticated';
    } catch {}
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // agy --print=<prompt> runs a single prompt non-interactively. Attaching the prompt with "="
    // avoids agy consuming the next flag (e.g. --output-format) as the prompt value, and prevents
    // prompts starting with "-" from being parsed as flags.
    // stream-json streams the reply as it is written instead of printing it all at the end.
    const canWrite = options.permission === 'write' || options.permission === 'full';
    const args = [
      '--mode', canWrite ? 'accept-edits' : 'plan',
      '--output-format', options.outputFormat || 'stream-json',
      '--disable-slash-commands',
    ];
    // Headless agy cannot show interactive tool-permission prompts; auto-approve tools for write/full steps.
    if (canWrite) args.push('--dangerously-skip-permissions');
    if (options.model) args.push('--model', options.model);
    if (options.agent) args.push('--agent', options.agent);
    if (options.project) args.push('--project', options.project);
    if (options.addDir) args.push('--add-dir', options.addDir);
    args.push(`--print=${String(prompt || '')}`);
    return { args };
  }

  async runPrompt(prompt, options = {}) {
    if (options.outputFormat && options.outputFormat !== 'stream-json') return super.runPrompt(prompt, options);
    const parser = new AgyStreamParser();
    const onStdout = options.onStdout;
    const res = await super.runPrompt(prompt, {
      ...options,
      onStdout: (chunk) => {
        const text = parser.push(chunk);
        if (text) onStdout?.(text);
      },
    });
    if (res.status === 'missing' || res.status === 'invalid_config') return res;
    const { output, result, tail } = parser.finish();
    if (tail) onStdout?.(tail);
    const out = { ...res, output, stdout: output, rawStdout: res.stdout };
    const failed = result && result.status && String(result.status).toUpperCase() !== 'SUCCESS';
    if (failed && out.ok) {
      out.ok = false;
      out.status = 'failed';
    }
    if (!out.ok && !['cancelled', 'timeout'].includes(out.status)) {
      const why = failed ? (result.error || result.message || output || `agy reported ${result.status}`) : null;
      out.error = why || res.stderr || output || res.error;
    }
    if (result) {
      out.usage = result.usage || null;
      out.numTurns = result.num_turns ?? null;
      out.agyDurationSeconds = result.duration_seconds ?? null;
    }
    return out;
  }
}
