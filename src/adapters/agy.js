import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
 * agy's --mode plan does not stop file edits in print mode, so read-only steps are enforced with an
 * agy PreToolUse hook (scripts/agy-readonly-hook.mjs) that denies write and command tools while
 * T3_AGY_READONLY=1. agy only loads hooks from a customization root; the global one is
 * ~/.gemini/config/hooks.json. The entry is gated in the shell, so agy runs outside T3 skip Node
 * and are allowed straight away.
 */
export const AGY_READONLY_HOOK_NAME = 't3-readonly';
export const AGY_MAX_DENIED_TOOLS = 4;
export const AGY_READONLY_HOOK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/agy-readonly-hook.mjs');
export const AGY_GUARDED_TOOLS = [
  'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file',
  'notebook_edit', 'notebook_execution', 'generate_image', 'run_command', 'send_command_input',
  'execute_browser_javascript', 'browser_input', 'browser_click_element', 'click_browser_pixel',
  'run_workflow', 'schedule', 'invoke_subagent', 'browser_subagent', 'manage_task',
];

export function agyReadonlyHookEntry({ platform = process.platform, nodePath = process.execPath, script = AGY_READONLY_HOOK_SCRIPT } = {}) {
  const command = platform === 'win32'
    ? `if "%T3_AGY_READONLY%"=="1" ("${nodePath}" "${script}") else (echo {})`
    : `if [ "$T3_AGY_READONLY" = "1" ]; then exec '${nodePath.replace(/'/g, `'\\''`)}' '${script.replace(/'/g, `'\\''`)}'; else echo '{}'; fi`;
  return {
    PreToolUse: [{ matcher: `^(${AGY_GUARDED_TOOLS.join('|')})$`, hooks: [{ type: 'command', command, timeout: 30 }] }],
  };
}

/** Add or refresh T3's entry in agy's global hooks.json, keeping every other hook. Returns the path. */
export function ensureAgyReadonlyHook({ configDir = path.join(os.homedir(), '.gemini', 'config'), ...entryOpts } = {}) {
  const file = path.join(configDir, 'hooks.json');
  let current = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, 'utf8');
    try { current = raw.trim() ? JSON.parse(raw) : {}; } catch { throw new Error(`${file} is not valid JSON; not changing it`); }
    if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error(`${file} is not a JSON object; not changing it`);
  }
  const entry = agyReadonlyHookEntry(entryOpts);
  if (JSON.stringify(current[AGY_READONLY_HOOK_NAME]) === JSON.stringify(entry)) return file;
  fs.mkdirSync(configDir, { recursive: true });
  const tmp = `${file}.t3-${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...current, [AGY_READONLY_HOOK_NAME]: entry }, null, 2) + '\n');
  fs.renameSync(tmp, file);
  return file;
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
    this.deniedSteps = new Set(); // tool steps the read-only hook blocked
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
    if (u.state === 'ERROR' && /denied by pre-tool hook/i.test(String(u.tool_info?.error?.message || ''))) {
      this.deniedSteps.add(u.step_index ?? this.deniedSteps.size);
    }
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
    // Read-only steps get no --mode: agy ignores `plan` when slash commands are disabled (it only
    // warns), so the read-only hook is what blocks edits. See ensureAgyReadonlyHook.
    const args = [
      ...(canWrite ? ['--mode', 'accept-edits'] : []),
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

  /** Install the read-only hook once per process; returns null if it is in place, else the reason. */
  _readonlyGuard() {
    if (this._guardChecked !== undefined) return this._guardChecked;
    try { ensureAgyReadonlyHook(this.hookOptions || {}); this._guardChecked = null; }
    catch (err) { this._guardChecked = String(err.message || err); }
    return this._guardChecked;
  }

  async runPrompt(prompt, options = {}) {
    const canWrite = options.permission === 'write' || options.permission === 'full';
    if (!canWrite) {
      const problem = this._readonlyGuard();
      options = { ...options, env: { ...(options.env || {}), T3_AGY_READONLY: '1' } };
      if (problem) options.onStderr?.(`[t3] agy read-only guard not installed (${problem}); this step is not write-protected.\n`);
    }
    if (options.outputFormat && options.outputFormat !== 'stream-json') return super.runPrompt(prompt, options);
    const parser = new AgyStreamParser();
    const onStdout = options.onStdout;
    // agy retries blocked tools until its time runs out; stop it after a few blocked attempts.
    const stopper = new AbortController();
    const relay = () => stopper.abort(options.signal.reason);
    if (options.signal?.aborted) stopper.abort(options.signal.reason);
    else options.signal?.addEventListener('abort', relay, { once: true });
    let stoppedForDenials = false;
    const res = await super.runPrompt(prompt, {
      ...options,
      signal: stopper.signal,
      onStdout: (chunk) => {
        const text = parser.push(chunk);
        if (text) onStdout?.(text);
        if (!stoppedForDenials && parser.deniedSteps.size >= AGY_MAX_DENIED_TOOLS) {
          stoppedForDenials = true;
          stopper.abort(new Error('agy kept trying to change files in a read-only step'));
        }
      },
    }).finally(() => options.signal?.removeEventListener('abort', relay));
    if (res.status === 'missing' || res.status === 'invalid_config') return res;
    const { output, result, tail } = parser.finish();
    if (tail) onStdout?.(tail);
    if (stoppedForDenials && !options.signal?.aborted) {
      const note = `Stopped agy: this step is read-only, and it tried to edit files or run commands ${parser.deniedSteps.size} times. Nothing was changed. Ask again as an implementation task if you want changes made.`;
      const reply = [output, note].filter(Boolean).join('\n\n');
      return { ...res, ok: true, status: 'completed', error: null, output: reply, stdout: reply, rawStdout: res.stdout, deniedTools: parser.deniedSteps.size };
    }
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
