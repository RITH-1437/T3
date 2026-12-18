import { spawn } from 'node:child_process';
import { detectCommand, killProcessTree, redactSecrets, short } from './utils.js';
import { resolveInvocation } from '../adapters/base.js';

const PROTOCOL_VERSION = '2024-11-05';

function slugify(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/**
 * Send JSON-RPC 2.0 messages to a local stdio MCP server (`initialize` -> `notifications/initialized` -> `method`).
 */
async function rpcStdio(serverCfg, method, params = {}, timeoutMs = 15_000) {
  const command = String(serverCfg.command || '').trim();
  if (!command) throw new Error('MCP stdio command is required');
  const args = Array.isArray(serverCfg.args)
    ? serverCfg.args.map(String)
    : String(serverCfg.args || '').trim().split(/\s+/).filter(Boolean);

  const det = detectCommand(command);
  const inv = resolveInvocation(command, det.path || command, args);

  return await new Promise((resolve, reject) => {
    let buf = '';
    let stderr = '';
    let settled = false;
    let initDone = false;

    const child = spawn(inv.cmd, inv.args, {
      env: { ...process.env, ...(serverCfg.env || {}) },
      shell: inv.shell,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessTree(child);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      finish(new Error(`MCP stdio timeout after ${timeoutMs}ms${stderr ? `: ${short(redactSecrets(stderr), 200)}` : ''}`));
    }, timeoutMs);

    const send = (obj) => {
      try { child.stdin.write(JSON.stringify(obj) + '\n'); } catch {}
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { continue; }
        if (msg.id === 1 && !initDone) {
          if (msg.error) return finish(new Error(msg.error.message || 'MCP initialize failed'));
          initDone = true;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method, params });
        } else if (msg.id === 2) {
          if (msg.error) return finish(new Error(msg.error.message || `MCP ${method} failed`));
          return finish(null, msg.result || {});
        }
      }
    });

    child.stderr.on('data', (d) => {
      stderr += d.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (!settled) {
        finish(new Error(`MCP process exited (${code})${stderr ? `: ${short(redactSecrets(stderr), 200)}` : ''}`));
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'T3-Command-Center', version: '0.3.0' },
      },
    });
  });
}

const MASKED_HEADER = '***';

/**
 * Merge a header patch from the UI/API with the stored headers.
 * `list()` returns header values as `***`, so an edit form that round-trips the
 * public object must not overwrite the real credentials with the mask. An empty
 * string removes a header; omitted headers are preserved.
 */
function mergeHeaders(rawHeaders, existingHeaders = {}) {
  const existing = existingHeaders && typeof existingHeaders === 'object' && !Array.isArray(existingHeaders)
    ? existingHeaders
    : {};
  if (rawHeaders === undefined || rawHeaders === null || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return Object.keys(existing).length ? existing : undefined;
  }
  const out = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    const text = String(value ?? '');
    if (text === MASKED_HEADER) {
      if (existing[key] !== undefined) out[key] = existing[key];
    } else if (text.trim()) {
      out[key] = text;
    }
  }
  for (const [key, value] of Object.entries(existing)) {
    if (!(key in rawHeaders) && !(key in out)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Resolve `${ENV_VAR}` placeholders in HTTP header values from `process.env` at request time. */
function resolveHeaderTemplates(rawHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const str = String(v ?? '');
    const missing = [];
    const resolved = str.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => {
      const val = process.env[name];
      if (!val) { missing.push(name); return ''; }
      return val;
    });
    if (missing.length) {
      throw new Error(`Missing environment variable(s) for MCP header "${k}": ${missing.join(', ')}. Add it to t3/.env or your system environment.`);
    }
    out[k] = resolved;
  }
  return out;
}

/**
 * Send JSON-RPC 2.0 messages to an HTTP / Streamable-HTTP MCP server.
 */
async function rpcHttp(serverCfg, method, params = {}, timeoutMs = 15_000) {
  const url = String(serverCfg.url || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('MCP HTTP url must start with http:// or https://');

  const baseHeaders = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/event-stream',
    ...resolveHeaderTemplates(serverCfg.headers || {}),
  };

  async function postRpc(payload, sessionId) {
    const headers = { ...baseHeaders };
    if (sessionId) headers['mcp-session-id'] = sessionId;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const nextSession = res.headers.get('mcp-session-id') || sessionId;
    const text = await res.text();
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${short(redactSecrets(text), 200)}`);
    let parsed = null;
    if (text.trim().startsWith('{')) {
      parsed = JSON.parse(text);
    } else {
      // Handle SSE-wrapped JSON-RPC response (`data: {...}`)
      const dataLines = text.split(/\r?\n/).filter(l => l.startsWith('data:'));
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try { parsed = JSON.parse(dataLines[i].slice(5).trim()); break; } catch {}
      }
    }
    if (parsed?.error) throw new Error(parsed.error.message || 'MCP JSON-RPC error');
    return { result: parsed?.result || {}, sessionId: nextSession };
  }

  const init = await postRpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'T3-Command-Center', version: '0.3.0' },
    },
  });
  // Fire-and-forget initialized notification
  postRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.sessionId).catch(() => {});

  const out = await postRpc({ jsonrpc: '2.0', id: 2, method, params }, init.sessionId);
  return out.result;
}

export class MCPManager {
  constructor(store) {
    this.store = store;
  }

  _loadAll() {
    const raw = this.store.getSetting('mcpServers', []);
    return Array.isArray(raw) ? raw : [];
  }

  _saveAll(list) {
    this.store.setSetting('mcpServers', list);
  }

  _publicView(s) {
    return {
      ...s,
      headers: s.headers ? Object.fromEntries(Object.keys(s.headers).map(k => [k, '***'])) : undefined,
      hasHeaders: !!(s.headers && Object.keys(s.headers).length),
    };
  }

  list() {
    return this._loadAll().map(s => this._publicView(s));
  }

  get(id) {
    return this._loadAll().find(s => s.id === id) || null;
  }

  save(input = {}) {
    const id = slugify(input.id || input.name);
    if (!id) throw new Error('MCP server name is required');
    const transport = input.transport === 'http' ? 'http' : 'stdio';
    if (transport === 'http' && !/^https?:\/\//i.test(String(input.url || '').trim())) {
      throw new Error('HTTP MCP server requires a valid http:// or https:// URL');
    }
    if (transport === 'stdio' && !String(input.command || '').trim()) {
      throw new Error('stdio MCP server requires a command (e.g. npx, node, python)');
    }

    const list = this._loadAll();
    const existing = list.find(s => s.id === id);
    const args = Array.isArray(input.args)
      ? input.args.map(String)
      : String(input.args || '').trim().split(/\s+/).filter(Boolean);

    const next = {
      id,
      name: String(input.name || id).trim(),
      transport,
      command: transport === 'stdio' ? String(input.command || '').trim() : '',
      args: transport === 'stdio' ? args : [],
      url: transport === 'http' ? String(input.url || '').trim() : '',
      headers: mergeHeaders(input.headers, existing?.headers),
      enabled: input.enabled !== false,
      status: existing?.status || 'configured',
      tools: existing?.tools || [],
      lastError: existing?.lastError || null,
      lastConnectedAt: existing?.lastConnectedAt || null,
    };

    const idx = list.findIndex(s => s.id === id);
    if (idx >= 0) list[idx] = next;
    else list.push(next);
    this._saveAll(list);
    return this._publicView(next);
  }

  remove(id) {
    const list = this._loadAll();
    const next = list.filter(s => s.id !== id);
    if (next.length === list.length) throw new Error(`MCP server not found: ${id}`);
    this._saveAll(next);
    return { removed: id };
  }

  async connect(id, { timeoutMs = 15_000 } = {}) {
    const list = this._loadAll();
    const idx = list.findIndex(s => s.id === id);
    if (idx < 0) throw new Error(`MCP server not found: ${id}`);
    const cfg = list[idx];
    const t0 = Date.now();
    try {
      const res = cfg.transport === 'http'
        ? await rpcHttp(cfg, 'tools/list', {}, timeoutMs)
        : await rpcStdio(cfg, 'tools/list', {}, timeoutMs);
      const tools = Array.isArray(res?.tools)
        ? res.tools.map(t => ({ name: t.name, description: short(t.description || '', 140) }))
        : [];
      const latencyMs = Date.now() - t0;
      list[idx] = {
        ...cfg,
        status: 'connected',
        tools,
        lastError: null,
        lastLatencyMs: latencyMs,
        lastConnectedAt: new Date().toISOString(),
      };
      this._saveAll(list);
      return { ok: true, server: this._publicView(list[idx]), tools, latencyMs };
    } catch (err) {
      const latencyMs = Date.now() - t0;
      const errMsg = redactSecrets(err?.message || String(err));
      list[idx] = {
        ...cfg,
        status: 'error',
        lastError: short(errMsg, 300),
        lastLatencyMs: latencyMs,
      };
      this._saveAll(list);
      return { ok: false, server: this._publicView(list[idx]), tools: [], latencyMs, error: errMsg };
    }
  }

  async callTool(id, toolName, args = {}, { timeoutMs = 20_000 } = {}) {
    const cfg = this.get(id);
    if (!cfg) throw new Error(`MCP server not found: ${id}`);
    const res = cfg.transport === 'http'
      ? await rpcHttp(cfg, 'tools/call', { name: toolName, arguments: args || {} }, timeoutMs)
      : await rpcStdio(cfg, 'tools/call', { name: toolName, arguments: args || {} }, timeoutMs);
    return { ok: true, serverId: id, tool: toolName, result: res };
  }

  formatForPrompt() {
    const connected = this._loadAll().filter(s => s.enabled && s.status === 'connected' && (s.tools || []).length);
    if (!connected.length) return '';
    const lines = ['Connected MCP Servers & Tools:'];
    for (const s of connected.slice(0, 6)) {
      const toolNames = s.tools.slice(0, 8).map(t => t.name).join(', ');
      lines.push(`- ${s.name} (${s.transport}): ${toolNames}${s.tools.length > 8 ? ` (+${s.tools.length - 8} more)` : ''}`);
    }
    return lines.join('\n');
  }
}
