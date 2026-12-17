import { BaseCLIAdapter } from './base.js';
import { redactSecrets } from '../core/utils.js';

const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export class GeminiAdapter extends BaseCLIAdapter {
  _apiKey() {
    return String(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim();
  }

  _detectUncached() {
    const cli = super._detectUncached();
    const hasKey = !!this._apiKey();
    if (cli.installed) {
      return { ...cli, apiConfigured: hasKey };
    }
    if (hasKey) {
      return {
        id: this.id,
        installed: true,
        path: 'Gemini API (GEMINI_API_KEY)',
        version: `API · ${process.env.T3_GEMINI_MODEL || DEFAULT_GEMINI_MODEL}`,
        helpOk: true,
        helpPreview: 'Connected via Google Gemini REST API (GEMINI_API_KEY). Install @google/gemini-cli for local CLI mode.',
        authStatus: 'authenticated',
        apiConfigured: true,
        mode: 'api',
      };
    }
    return { ...cli, apiConfigured: false };
  }

  buildRunArgs(prompt, options = {}) {
    // Official Google Gemini CLI reads prompt via stdin with -p / --prompt=""
    const args = ['--output-format', options.outputFormat || 'text'];
    if (options.permission === 'full' || options.permission === 'write') {
      args.push('--yolo');
    }
    if (options.model) args.push('--model', options.model);
    return { args, stdin: String(prompt || '') };
  }

  async runPrompt(prompt, options = {}) {
    const cli = super._detectUncached();
    if (cli.installed) {
      return await super.runPrompt(prompt, options);
    }
    const apiKey = this._apiKey();
    if (!apiKey) {
      return {
        ok: false,
        status: 'missing',
        error: 'Gemini CLI not found on PATH and GEMINI_API_KEY is not set in .env.',
        detection: this.detect({ force: true }),
      };
    }
    return await this._runViaApi(prompt, { ...options, apiKey });
  }

  async _runViaApi(prompt, { model, apiKey, timeoutMs = 60000, onStdout }) {
    const startedAt = new Date().toISOString();
    const targetModel = model || process.env.T3_GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: String(prompt || '') }] }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = redactSecrets(json?.error?.message || `Gemini API HTTP ${res.status}`);
        return {
          ok: false,
          status: 'failed',
          output: '',
          error: msg,
          stdout: '',
          stderr: msg,
          exitCode: res.status,
          startedAt,
          finishedAt: new Date().toISOString(),
        };
      }
      const text = redactSecrets(
        (json?.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim()
      );
      if (text) onStdout?.(text);
      return {
        ok: true,
        status: 'completed',
        output: text,
        error: null,
        stdout: text,
        stderr: '',
        exitCode: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    } catch (err) {
      const msg = redactSecrets(err?.message || String(err));
      return {
        ok: false,
        status: 'failed',
        output: '',
        error: msg,
        stdout: '',
        stderr: msg,
        exitCode: null,
        startedAt,
        finishedAt: new Date().toISOString(),
      };
    }
  }
}
