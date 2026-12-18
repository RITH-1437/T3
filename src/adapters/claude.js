import { spawnSync } from 'node:child_process';
import { BaseCLIAdapter, resolveInvocation } from './base.js';
import { redactSecrets } from '../core/utils.js';

/** Short one-line summary of a tool call, e.g. "Bash: npm test" or "Edit: src/app.js". */
export function describeToolUse(block) {
  const input = block?.input || {};
  const detail = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? '';
  const oneLine = String(detail).replace(/\s+/g, ' ').trim();
  return `${block?.name || 'tool'}${oneLine ? `: ${oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine}` : ''}`;
}

/**
 * Turns Claude's `--output-format stream-json` lines into readable text as it arrives.
 * push(chunk) returns text to show live (reply words, "▸ Bash: npm test" lines); finish() returns
 * the final reply, the same text `--output-format text` prints, plus the result event.
 */
export class ClaudeStreamParser {
  constructor() {
    this.buffer = '';
    this.texts = []; // completed assistant text blocks, in case no result event arrives
    this.result = null;
    this.sawDeltas = false;
    this.plain = []; // non-JSON lines (older CLIs, wrappers): used as the reply if nothing else is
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
    const fallback = this.texts.join('\n\n').trim() || this.plain.join('\n').trim();
    const output = typeof this.result?.result === 'string' && this.result.result.trim() ? this.result.result.trim() : fallback;
    // Deltas can split a secret across events; redact the assembled reply once more.
    return { output: redactSecrets(output), result: this.result, tail };
  }

  _line(rawLine) {
    // Redact the whole reassembled line: a secret split across stdout chunks escapes per-chunk redaction.
    // The replacements add no quotes or backslashes, so JSON lines stay parseable.
    const line = redactSecrets(rawLine);
    const trimmed = line.trim();
    if (!trimmed) return '';
    let evt;
    try { evt = JSON.parse(trimmed); } catch { evt = null; }
    if (!evt || typeof evt !== 'object') { // not a stream event: pass it through as is
      this.plain.push(line.replace(/\r$/, ''));
      return `${line}\n`;
    }
    switch (evt.type) {
      case 'stream_event': {
        const e = evt.event || {};
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          this.sawDeltas = true;
          return e.delta.text || '';
        }
        if (e.type === 'message_stop' && this.sawDeltas) return '\n';
        return '';
      }
      case 'assistant': {
        let out = '';
        for (const block of evt.message?.content || []) {
          if (block.type === 'text' && block.text) {
            this.texts.push(block.text);
            if (!this.sawDeltas) out += `${block.text}\n`; // CLIs without partial messages
          } else if (block.type === 'tool_use') {
            out += `\n▸ ${describeToolUse(block)}\n`;
          }
        }
        return out;
      }
      case 'result':
        this.result = evt;
        return '';
      default:
        return ''; // system/init, status, rate limit and tool result events stay out of the live view
    }
  }
}

export class ClaudeAdapter extends BaseCLIAdapter {
  getLoginArgs() {
    return ['auth', 'login'];
  }

  getLogoutArgs() {
    return ['auth', 'logout'];
  }

  checkAuthStatus(resolvedPath) {
    try {
      const inv = resolveInvocation(this.cliCommand, resolvedPath, ['auth', 'status']);
      const r = spawnSync(inv.cmd, inv.args, { encoding: 'utf8', timeout: 8000, shell: inv.shell, windowsHide: true });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      // Require real OAuth login (claude.ai), not bare API key
      if (/"loggedIn"\s*:\s*true/i.test(out) && !/"authMethod"\s*:\s*"api_?key"/i.test(out)) return 'authenticated';
    } catch {}
    return 'unauthorized';
  }

  buildRunArgs(prompt, options = {}) {
    // claude -p/--print runs non-interactively and reads the prompt from stdin when none is given.
    // stdin avoids Windows command-line length limits, cmd.exe shim re-parsing, and prompts that
    // start with "-" being read as flags.
    const format = options.outputFormat || 'stream-json';
    const args = ['-p', '--output-format', format];
    // stream-json in print mode needs --verbose; partial messages stream the reply word by word.
    if (format === 'stream-json') args.push('--verbose', '--include-partial-messages');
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

  async runPrompt(prompt, options = {}) {
    if (options.outputFormat && options.outputFormat !== 'stream-json') return super.runPrompt(prompt, options);
    const parser = new ClaudeStreamParser();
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
    if (result?.is_error && out.ok) {
      out.ok = false;
      out.status = 'failed';
    }
    if (!out.ok && !['cancelled', 'timeout'].includes(out.status)) {
      const why = result?.is_error ? (output || result.subtype || 'Claude reported an error') : null;
      out.error = why || res.stderr || output || res.error;
    }
    if (result) {
      out.usage = result.usage || null;
      out.costUsd = result.total_cost_usd ?? null;
      out.numTurns = result.num_turns ?? null;
    }
    return out;
  }
}
