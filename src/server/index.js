import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bus } from '../core/events.js';
import { withinWorkspace } from '../core/utils.js';
import { NativeWebSocketServer } from './ws.js';
import { createRequestGuard, SECURITY_HEADERS, AUTH_COOKIE } from './security.js';
import { MCPManager } from '../core/mcp.js';
import { DebugLogger, normalizeLogLevel } from '../core/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const MAX_BODY_BYTES = 2_000_000;
export const T3_VERSION = (() => {
  try { return JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8')).version; } catch { return 'dev'; }
})();

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

async function readBody(req) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const buf = Buffer.concat(chunks).toString('utf8');
      if (!buf.trim()) return resolve({});
      try {
        const parsed = JSON.parse(buf);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch { reject(new HttpError(400, 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function clampInt(value, min, max, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, `${name} must be a number`);
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Validate and normalise a settings patch from the UI/API. */
function sanitizeSettingsPatch(body) {
  const out = {};
  if (body.workspaceRoot !== undefined) {
    const ws = String(body.workspaceRoot || '').trim();
    if (!ws) throw new HttpError(400, 'workspaceRoot cannot be empty');
    const resolved = path.resolve(ws);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) throw new HttpError(400, `workspaceRoot is not an existing directory: ${resolved}`);
    out.workspaceRoot = resolved;
  }
  if (body.requireCommandApproval !== undefined) out.requireCommandApproval = !!body.requireCommandApproval;
  if (body.agentWriteAccess !== undefined) out.agentWriteAccess = !!body.agentWriteAccess;
  if (body.agentFullAccess !== undefined) out.agentFullAccess = !!body.agentFullAccess;
  if (body.maxClonesPerAgent !== undefined) out.maxClonesPerAgent = clampInt(body.maxClonesPerAgent, 0, 20, 'maxClonesPerAgent');
  if (body.maxParallelTasks !== undefined) out.maxParallelTasks = clampInt(body.maxParallelTasks, 1, 16, 'maxParallelTasks');
  if (body.taskTimeoutMs !== undefined) out.taskTimeoutMs = clampInt(body.taskTimeoutMs, 10_000, 7_200_000, 'taskTimeoutMs');
  if (body.contextTokenLimit !== undefined) out.contextTokenLimit = clampInt(body.contextTokenLimit, 1_000, 2_000_000, 'contextTokenLimit');
  if (body.logLevel !== undefined) {
    const lvl = String(body.logLevel);
    if (!['debug', 'info', 'warn', 'error'].includes(lvl)) throw new HttpError(400, 'logLevel must be debug|info|warn|error');
    out.logLevel = lvl;
  }
  return out;
}

function realpathOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let p;
  try { p = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname); } catch { res.writeHead(400, SECURITY_HEADERS); res.end('Bad request'); return; }
  const filePath = path.resolve(PUBLIC_DIR, '.' + p);
  const rel = path.relative(PUBLIC_DIR, filePath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403, SECURITY_HEADERS); res.end('Forbidden'); return; }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback only for extension-less routes; a missing asset is a real 404.
    const index = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(index) && !path.extname(p)) {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(index));
      return;
    }
    res.writeHead(404, SECURITY_HEADERS);
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache',
  });
  res.end(fs.readFileSync(filePath));
}

export function createServer({ store, registry, orchestrator, settings = {} }) {
  const mcp = orchestrator.mcpManager || new MCPManager(store);
  const sseClients = new Set();
  const logger = new DebugLogger(orchestrator.getSettings().logLevel || settings.logLevel || 'info');
  let wss = null;
  const guard = createRequestGuard({
    host: settings.host,
    authToken: settings.authToken,
    allowedHosts: settings.allowedHosts || [],
  });

  function publicSettings() {
    return { ...orchestrator.getSettings(), authToken: undefined, authRequired: guard.tokenRequired };
  }

  /** Workspaces a preview may read from: the configured root, or a workspace a session/task actually used. */
  function previewWorkspaceFor(url) {
    const sessionId = url.searchParams.get('sessionId');
    const root = orchestrator.getSettings().workspaceRoot;
    if (sessionId) {
      const s = store.getSession(sessionId);
      if (!s) throw new HttpError(404, 'Session not found');
      return s.workspace || root;
    }
    const requested = url.searchParams.get('workspace');
    if (!requested) return root;
    const norm = (w) => path.resolve(w).toLowerCase();
    const known = new Set([root, ...store.listKnownWorkspaces()].filter(Boolean).map(norm));
    if (!known.has(norm(requested))) throw new HttpError(403, 'Workspace is not the configured root or a session workspace');
    return requested;
  }

  function broadcast(event) {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch {}
    }
    if (wss) wss.broadcast(event);
  }
  bus.on('event', broadcast);

  const onBusEvent = (evt) => {
    if (!evt || typeof evt.event !== 'string') return;
    logger.debug(`event:${evt.event}`, DebugLogger.eventMeta(evt.payload));
  };
  bus.on('event', onBusEvent);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const method = req.method || 'GET';
    const pathname = url.pathname;

    // Debug console: log API requests without query strings (which may carry ?token=...).
    if (pathname.startsWith('/api/')) {
      res.once('finish', () => {
        logger.debug('http.request', { method, path: pathname, status: res.statusCode });
        if (res.statusCode === 401 || res.statusCode === 403) logger.warn('http.rejected', { method, path: pathname, status: res.statusCode });
      });
    }

    try {
      const isApi = pathname.startsWith('/api/');

      // One-time token hand-off: /?token=... sets an HttpOnly cookie so the UI, SSE and WebSocket authenticate.
      if (!isApi && method === 'GET' && guard.tokenRequired && url.searchParams.has('token')) {
        const t = url.searchParams.get('token') || '';
        if (!guard.tokenMatches(t)) return json(res, 401, { error: 'Invalid T3 auth token' });
        res.writeHead(303, {
          ...SECURITY_HEADERS,
          'Set-Cookie': `${AUTH_COOKIE}=${encodeURIComponent(t)}; HttpOnly; SameSite=Strict; Path=/`,
          Location: '/',
        });
        return res.end();
      }

      const verdict = guard.check(req, { kind: isApi ? 'api' : 'static' });
      if (!verdict.ok) return json(res, verdict.status, { error: verdict.error });

      // SSE fallback stream
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ event: 'hello', payload: { ok: true, transport: 'sse', ts: new Date().toISOString() } })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Health / stats
      if (method === 'GET' && pathname === '/api/health') {
        return json(res, 200, {
          ok: true,
          name: 'T3',
          version: T3_VERSION,
          authRequired: guard.tokenRequired,
          wsClients: wss ? wss.clients.size : 0,
          sseClients: sseClients.size,
          activeRuns: orchestrator.activeRuns.size,
          ts: new Date().toISOString(),
        });
      }
      if (method === 'GET' && pathname === '/api/stats') {
        return json(res, 200, { ...store.stats(), settings: { ...publicSettings(), dbPath: undefined } });
      }

      // Settings
      if (method === 'GET' && pathname === '/api/settings') {
        return json(res, 200, publicSettings());
      }
      if (method === 'PUT' && pathname === '/api/settings') {
        const patch = sanitizeSettingsPatch(await readBody(req));
        for (const [k, v] of Object.entries(patch)) store.setSetting(k, v);
        if (patch.logLevel !== undefined) logger.setLevel(patch.logLevel);
        logger.info('settings.updated', { keys: Object.keys(patch), logLevel: logger.getLevel() });
        orchestrator.audit('user', 'settings.updated', 'settings', null, { keys: Object.keys(patch) });
        return json(res, 200, publicSettings());
      }

      // Debug console (in-memory, redacted; cleared on restart)
      if (method === 'GET' && pathname === '/api/logs') {
        const level = normalizeLogLevel(url.searchParams.get('level') || 'debug', 'debug');
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 200));
        return json(res, 200, { level: logger.getLevel(), filter: level, entries: logger.list({ level, limit }) });
      }
      if (method === 'DELETE' && pathname === '/api/logs') {
        logger.clear();
        logger.info('logs.cleared', { actor: 'user' });
        return json(res, 200, { cleared: true, level: logger.getLevel() });
      }

      // Agents
      if (method === 'GET' && pathname === '/api/agents') return json(res, 200, registry.list());
      if (method === 'POST' && pathname === '/api/agents/refresh') {
        const list = registry.refresh();
        orchestrator.audit('user', 'agents.refreshed', 'agent', null, {});
        return json(res, 200, list);
      }
      const agentStopMatch = pathname.match(/^\/api\/agents\/([^/]+)\/stop$/);
      if (agentStopMatch && method === 'POST') {
        const id = decodeURIComponent(agentStopMatch[1]);
        return json(res, 200, orchestrator.stopAgentRun(id));
      }
      const agentTestMatch = pathname.match(/^\/api\/agents\/([^/]+)\/test$/);
      if (agentTestMatch && method === 'POST') {
        const id = decodeURIComponent(agentTestMatch[1]);
        const result = await registry.testAgent(id, { cwd: orchestrator.getSettings().workspaceRoot });
        orchestrator.audit('user', 'agent.tested', 'agent', id, { ok: result.test.ok, authStatus: result.test.authStatus, latencyMs: result.test.latencyMs });
        bus.emit('event', { event: 'agent:update', payload: result.agent, ts: new Date().toISOString() });
        return json(res, 200, result);
      }
      const agentLoginCodeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/login\/code$/);
      if (agentLoginCodeMatch && method === 'POST') {
        const id = decodeURIComponent(agentLoginCodeMatch[1]);
        const body = await readBody(req);
        const result = await registry.submitAgentLoginCode(id, body.code, {
          onUpdate: (updated) => bus.emit('event', { event: 'agent:update', payload: updated, ts: new Date().toISOString() }),
        });
        orchestrator.audit('user', 'agent.oauth_code', 'agent', id, { ok: result.result.ok, authStatus: result.agent.auth_status });
        return json(res, 200, result);
      }
      const agentLogoutMatch = pathname.match(/^\/api\/agents\/([^/]+)\/logout$/);
      if (agentLogoutMatch && method === 'POST') {
        const id = decodeURIComponent(agentLogoutMatch[1]);
        const result = registry.logoutAgent(id, { cwd: orchestrator.getSettings().workspaceRoot });
        orchestrator.audit('user', 'agent.oauth_logout', 'agent', id, { ok: result.logout.ok });
        bus.emit('event', { event: 'agent:update', payload: result.agent, ts: new Date().toISOString() });
        return json(res, 200, result);
      }
      const agentLoginMatch = pathname.match(/^\/api\/agents\/([^/]+)\/login$/);
      if (agentLoginMatch && method === 'POST') {
        const id = decodeURIComponent(agentLoginMatch[1]);
        const body = await readBody(req);
        const result = await registry.loginAgent(id, {
          cwd: orchestrator.getSettings().workspaceRoot,
          reauth: !!body.reauth,
          onUpdate: (updated) => bus.emit('event', { event: 'agent:update', payload: updated, ts: new Date().toISOString() }),
        });
        orchestrator.audit('user', 'agent.oauth_login', 'agent', id, { ok: result.login.ok, reauth: !!body.reauth, command: result.login.command });
        return json(res, 200, result);
      }
      const agentMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (agentMatch && method === 'GET') {
        const agent = registry.get(decodeURIComponent(agentMatch[1]));
        if (!agent) return json(res, 404, { error: 'Agent not found' });
        return json(res, 200, agent);
      }
      if (agentMatch && method === 'PATCH') {
        const id = decodeURIComponent(agentMatch[1]);
        const body = await readBody(req);
        const existing = registry.get(id);
        if (!existing) return json(res, 404, { error: 'Agent not found' });
        // The model name is passed to the CLI as an argument: never let it look like a flag.
        if (body.model !== undefined && body.model !== null && body.model !== '' && !/^[A-Za-z0-9][\w.:/[\]-]{0,80}$/.test(String(body.model))) {
          throw new HttpError(400, 'Invalid model name');
        }
        const allowedStatus = ['idle', 'offline', 'stopped', 'error'];
        if (body.status && !allowedStatus.includes(body.status)) throw new HttpError(400, `status must be one of ${allowedStatus.join(', ')}`);
        if (body.config && typeof body.config === 'object') store.updateAgentStatus(id, existing.status, { config: { ...(existing.config || {}), ...body.config } });
        if (body.model !== undefined || body.status) store.updateAgentStatus(id, body.status || existing.status, { model: body.model === '' ? null : body.model });
        orchestrator.audit('user', 'agent.updated', 'agent', id, { patch: { status: body.status, model: body.model } });
        return json(res, 200, registry.get(id));
      }

      // Clones
      if (method === 'GET' && pathname === '/api/clones') {
        return json(res, 200, registry.list().filter(a => a.type === 'clone'));
      }
      if (method === 'POST' && pathname === '/api/clones') {
        const body = await readBody(req);
        const clone = registry.createClone(body.parentId, { maxClonesPerAgent: orchestrator.getSettings().maxClonesPerAgent });
        orchestrator.audit('user', 'clone.created', 'agent', clone.id, { parentId: body.parentId });
        orchestrator.postMessage({ from_agent_id: 't3', to_agent_id: clone.id, kind: 'system', content: `Shadow clone ${clone.name} created from ${body.parentId}.` });
        bus.emit('event', { event: 'agent:update', payload: clone, ts: new Date().toISOString() });
        return json(res, 201, clone);
      }
      const cloneMatch = pathname.match(/^\/api\/clones\/([^/]+)$/);
      if (cloneMatch && method === 'DELETE') {
        const id = decodeURIComponent(cloneMatch[1]);
        const result = registry.removeClone(id);
        orchestrator.audit('user', 'clone.removed', 'agent', id, {});
        bus.emit('event', { event: 'agent:update', payload: { id, removed: true }, ts: new Date().toISOString() });
        return json(res, 200, result);
      }

      // MCP Servers (stdio & HTTP JSON-RPC)
      if (method === 'GET' && pathname === '/api/mcp') {
        return json(res, 200, mcp.list());
      }
      if (method === 'POST' && pathname === '/api/mcp') {
        const body = await readBody(req);
        const saved = mcp.save(body);
        orchestrator.audit('user', 'mcp.saved', 'mcp', saved.id, { transport: saved.transport });
        return json(res, 201, saved);
      }
      const mcpConnectMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/connect$/);
      if (mcpConnectMatch && method === 'POST') {
        const id = decodeURIComponent(mcpConnectMatch[1]);
        const result = await mcp.connect(id);
        orchestrator.audit('user', 'mcp.connected', 'mcp', id, { ok: result.ok, tools: result.tools.length });
        return json(res, 200, result);
      }
      const mcpCallMatch = pathname.match(/^\/api\/mcp\/([^/]+)\/call$/);
      if (mcpCallMatch && method === 'POST') {
        const id = decodeURIComponent(mcpCallMatch[1]);
        const body = await readBody(req);
        if (!body.tool) throw new HttpError(400, 'tool name is required');
        const result = await mcp.callTool(id, body.tool, body.arguments || {});
        orchestrator.audit('user', 'mcp.tool_called', 'mcp', id, { tool: body.tool });
        return json(res, 200, result);
      }
      const mcpDelMatch = pathname.match(/^\/api\/mcp\/([^/]+)$/);
      if (mcpDelMatch && method === 'DELETE') {
        const id = decodeURIComponent(mcpDelMatch[1]);
        const removed = mcp.remove(id);
        orchestrator.audit('user', 'mcp.deleted', 'mcp', id, {});
        return json(res, 200, removed);
      }

      // Skills (assigned across main agents: claude, agy, opencode)
      if (method === 'GET' && pathname === '/api/skills') {
        const agentId = url.searchParams.get('agent') || null;
        return json(res, 200, agentId ? registry.skillManager.forAgent(agentId) : registry.skillManager.list());
      }
      if (method === 'POST' && pathname === '/api/skills') {
        const body = await readBody(req);
        const saved = registry.skillManager.save(body);
        orchestrator.audit('user', 'skill.created', 'skill', saved.id, { agents: saved.agents });
        bus.emit('event', { event: 'agent:update', payload: { skillsUpdated: true }, ts: new Date().toISOString() });
        return json(res, 201, saved);
      }
      const skillMatch = pathname.match(/^\/api\/skills\/([^/]+)$/);
      if (skillMatch && method === 'PUT') {
        const id = decodeURIComponent(skillMatch[1]);
        const body = await readBody(req);
        const saved = registry.skillManager.save({ ...body, id });
        orchestrator.audit('user', 'skill.updated', 'skill', saved.id, { agents: saved.agents });
        bus.emit('event', { event: 'agent:update', payload: { skillsUpdated: true }, ts: new Date().toISOString() });
        return json(res, 200, saved);
      }
      if (skillMatch && method === 'DELETE') {
        const id = decodeURIComponent(skillMatch[1]);
        const removed = registry.skillManager.remove(id);
        orchestrator.audit('user', 'skill.deleted', 'skill', id, {});
        bus.emit('event', { event: 'agent:update', payload: { skillsUpdated: true }, ts: new Date().toISOString() });
        return json(res, 200, removed);
      }

      // Control Commands
      if (method === 'GET' && pathname === '/api/commands') {
        return json(res, 200, orchestrator.listControlCommands());
      }
      if (method === 'GET' && pathname === '/api/usage') {
        const { buildUsageReport } = await import('../core/usage.js');
        const report = await buildUsageReport(orchestrator, {
          sessionId: url.searchParams.get('sessionId') || null,
          scope: url.searchParams.get('scope') || 'overview',
          agentId: url.searchParams.get('agent') || null,
        });
        return json(res, 200, report.data);
      }
      if (method === 'POST' && pathname === '/api/commands') {
        const body = await readBody(req);
        const raw = String(body.command || body.content || '').trim();
        if (!raw) throw new HttpError(400, 'command is required');
        const result = await orchestrator.runControlCommand(raw, {
          sessionId: body.sessionId || null,
          channel: body.channel || 'team',
          postToChat: body.postToChat !== false,
        });
        if (!result.handled) throw new HttpError(400, 'Not a valid slash command (must start with /)');
        return json(res, result.ok ? 200 : 400, result);
      }

      // Collaboration Sessions (Live Multi-Agent Chat)
      if (method === 'GET' && pathname === '/api/sessions') {
        return json(res, 200, store.listSessions(300));
      }
      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readBody(req);
        const out = await orchestrator.startCollabSession({
          objective: body.objective,
          mode: body.mode || 'collaborative',
          agentIds: body.agentIds,
          cloneCount: Number(body.cloneCount || 0),
          requireApproval: !!body.requireApproval,
          workspace: body.workspace,
          autoRun: body.autoRun !== false,
          createdBy: 'user',
        });
        return json(res, 201, out);
      }
      const sessMsgMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (sessMsgMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessMsgMatch[1]);
        const channel = url.searchParams.get('channel') || undefined;
        return json(res, 200, store.listCollabMessages({ session_id: sessionId, channel, limit: 800 }));
      }
      if (sessMsgMatch && method === 'POST') {
        const sessionId = decodeURIComponent(sessMsgMatch[1]);
        const body = await readBody(req);
        const result = await orchestrator.sendChatMessage(sessionId, {
          channel: body.channel || 'team',
          toAgentId: body.toAgentId || null,
          content: body.content,
        });
        return json(res, 201, result);
      }
      const sessCtrlMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(pause|resume|stop|approve|redirect)$/);
      if (sessCtrlMatch && method === 'POST') {
        const sessionId = decodeURIComponent(sessCtrlMatch[1]);
        const action = sessCtrlMatch[2];
        const body = await readBody(req);
        if (action === 'pause') return json(res, 200, orchestrator.pauseSession(sessionId));
        if (action === 'resume') return json(res, 200, orchestrator.resumeSession(sessionId));
        if (action === 'stop') return json(res, 200, orchestrator.stopSession(sessionId, body.reason || 'Stopped by user'));
        // Approval starts the run in the background; progress arrives over WS/SSE.
        if (action === 'approve') return json(res, 202, orchestrator.approveSession(sessionId, { wait: false }));
        if (action === 'redirect') return json(res, 200, await orchestrator.redirectSession(sessionId, body.instruction || body.content, body.targetAgentId || null));
      }
      const sessLogsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/logs$/);
      if (sessLogsMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessLogsMatch[1]);
        const runId = url.searchParams.get('runId') || undefined;
        const agentId = url.searchParams.get('agentId') || undefined;
        return json(res, 200, store.listRunLogs({ session_id: sessionId, run_id: runId, agent_id: agentId, limit: 1500 }));
      }
      const sessChangesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/changes$/);
      if (sessChangesMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessChangesMatch[1]);
        return json(res, 200, store.listWorkspaceChanges({ session_id: sessionId, limit: 300 }));
      }
      const sessCompactMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
      if (sessCompactMatch && method === 'POST') {
        const sessionId = decodeURIComponent(sessCompactMatch[1]);
        const body = await readBody(req);
        const result = await orchestrator.compactSessionContext(sessionId, {
          reason: body.reason || 'manual_compact',
          force: body.force !== false,
        });
        return json(res, 200, result);
      }
      const sessArchivesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/archives$/);
      if (sessArchivesMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessArchivesMatch[1]);
        const list = await orchestrator.listSessionArchives(sessionId);
        return json(res, 200, list);
      }
      if (method === 'DELETE' && pathname === '/api/sessions') {
        // Bulk delete only finished sessions; running ones are always kept.
        if (url.searchParams.get('scope') !== 'finished') throw new HttpError(400, 'Use ?scope=finished to delete finished sessions');
        return json(res, 200, orchestrator.deleteFinishedSessions());
      }
      const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessMatch && (method === 'DELETE' || method === 'PATCH')) {
        const sessionId = decodeURIComponent(sessMatch[1]);
        try {
          if (method === 'DELETE') return json(res, 200, orchestrator.deleteSession(sessionId));
          const body = await readBody(req);
          return json(res, 200, orchestrator.renameSession(sessionId, body.title));
        } catch (err) {
          if (err.status) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      if (sessMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessMatch[1]);
        const session = store.getSession(sessionId);
        if (!session) return json(res, 404, { error: 'Session not found' });
        const task = session.task_id ? store.getTask(session.task_id) : null;
        const runs = store.listRunsForSession(sessionId);
        const messages = store.listCollabMessages({ session_id: sessionId, limit: 800 });
        const logs = store.listRunLogs({ session_id: sessionId, limit: 1200 });
        const changes = store.listWorkspaceChanges({ session_id: sessionId, limit: 300 });
        const memories = (session.memory_ids || []).map(id => store.getMemory(id)).filter(Boolean);
        const contextUsage = orchestrator.getSessionContextUsage(sessionId);
        return json(res, 200, { ...session, task, runs, messages, logs, changes, memories, contextUsage });
      }

      // Safe workspace file preview endpoint
      if (method === 'GET' && pathname === '/api/workspace/file') {
        const rel = url.searchParams.get('path') || '';
        if (!rel) return json(res, 400, { error: 'path is required' });
        const ws = previewWorkspaceFor(url);
        const full = path.resolve(ws, rel);
        if (!withinWorkspace(full, ws)) return json(res, 403, { error: 'Access outside workspace root denied' });
        if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) return json(res, 404, { error: 'File not found' });
        // Resolve symlinks so a link inside the workspace cannot point outside it.
        const realFull = realpathOrNull(full);
        const realWs = realpathOrNull(ws);
        if (!realFull || !realWs || !withinWorkspace(realFull, realWs)) return json(res, 403, { error: 'Access outside workspace root denied' });
        const stat = fs.statSync(realFull);
        if (stat.size > 512 * 1024) return json(res, 413, { error: 'File too large for preview' });
        const content = fs.readFileSync(realFull, 'utf8');
        return json(res, 200, { path: rel, fullPath: full, size: stat.size, ext: path.extname(full).toLowerCase(), content });
      }

      // Tasks (full backward compatibility + real cancellation)
      if (method === 'GET' && pathname === '/api/tasks') return json(res, 200, store.listTasks(200));
      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readBody(req);
        const task = await orchestrator.submitObjective({
          objective: body.objective,
          mode: body.mode,
          agentIds: body.agentIds,
          cloneCount: Number(body.cloneCount || 0),
          requireApproval: !!body.requireApproval,
          workspace: body.workspace,
          autoRun: body.autoRun !== false,
          createdBy: 'user',
        });
        return json(res, 201, task);
      }
      if (method === 'DELETE' && pathname === '/api/tasks') {
        // Bulk delete only finished tasks; active ones are always kept.
        if (url.searchParams.get('scope') !== 'finished') throw new HttpError(400, 'Use ?scope=finished to delete finished tasks');
        return json(res, 200, orchestrator.deleteFinishedTasks());
      }
      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskMatch && method === 'DELETE') {
        try {
          return json(res, 200, orchestrator.deleteTask(decodeURIComponent(taskMatch[1])));
        } catch (err) {
          if (err.status) throw new HttpError(err.status, err.message);
          throw err;
        }
      }
      if (taskMatch && method === 'GET') {
        const task = store.getTask(decodeURIComponent(taskMatch[1]));
        if (!task) return json(res, 404, { error: 'Task not found' });
        const runs = store.listRunsForTask(task.id);
        const messages = store.listMessages({ task_id: task.id, limit: 500 });
        const changes = store.listWorkspaceChanges({ task_id: task.id, limit: 200 });
        return json(res, 200, { ...task, runs, messages, changes });
      }
      const approveMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approve$/);
      if (approveMatch && method === 'POST') {
        const task = orchestrator.approveTask(decodeURIComponent(approveMatch[1]), { wait: false });
        return json(res, 202, task);
      }
      const retryMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/retry$/);
      if (retryMatch && method === 'POST') {
        const out = await orchestrator.retryTask(decodeURIComponent(retryMatch[1]));
        return json(res, 201, out);
      }
      const cancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      if (cancelMatch && method === 'POST') {
        const id = decodeURIComponent(cancelMatch[1]);
        const task = orchestrator.cancelTask(id);
        return json(res, 200, task);
      }

      // Memory
      if (method === 'GET' && pathname === '/api/memories') {
        const q = url.searchParams.get('q') || undefined;
        const category = url.searchParams.get('category') || undefined;
        const project = url.searchParams.get('project') || undefined;
        const list = q ? store.searchMemories(q, 100, { category, project }) : store.listMemories({ category, project, limit: 200 });
        return json(res, 200, list);
      }
      if (method === 'POST' && pathname === '/api/memories') {
        const body = await readBody(req);
        const mem = store.createMemory({ ...body, source_type: body.source_type || 'user', source_id: body.source_id || 'user' });
        orchestrator.audit('user', 'memory.created', 'memory', mem.id, { title: mem.title });
        bus.emit('event', { event: 'memory:created', payload: { memory: mem }, ts: new Date().toISOString() });
        return json(res, 201, mem);
      }
      if (method === 'GET' && pathname === '/api/memories/export/all') {
        return json(res, 200, { exported_at: new Date().toISOString(), memories: store.listMemories({ limit: 5000 }) });
      }
      if (method === 'POST' && pathname === '/api/memories/prune') {
        const all = store.listMemories({ limit: 5000 });
        const greetingRe = /^(?:(?:antigravity|claude code|codex|opencode|clixad|ceo t3|task|session|continuity rollover[^:]*)\s*[:\-–]\s*)*(?:\d+\s*:\s*)?(hi|hello|hey|yo|sup|hola|howdy|how are you|what'?s up|thanks|thank you|thx|ok|okay|cool|nice)(\s+(all|team|everyone|there|t3|ceo|agents|guys))?[!.,?]*$/i;
        let removed = 0;
        const seenRolloverBySession = new Set();
        for (const m of all) {
          const title = String(m.title || '').trim();
          const isGreetingNoise = greetingRe.test(title);
          const isPerStepOutput = m.category === 'agent_discoveries' && /^(Antigravity|Claude Code|Codex|OpenCode|Clixad)\b.*:/i.test(title) && (m.tags || []).some(t => ['audit', 'implement', 'review', 'task-output', 'finding'].includes(t));
          let isDupRollover = false;
          if (/^Continuity Rollover\b/i.test(title)) {
            const sessTag = (m.tags || []).find(t => String(t).startsWith('sess_')) || title;
            if (seenRolloverBySession.has(sessTag)) isDupRollover = true;
            else seenRolloverBySession.add(sessTag);
          }
          if (isGreetingNoise || isPerStepOutput || isDupRollover) {
            store.deleteMemory(m.id);
            removed++;
          }
        }
        orchestrator.audit('user', 'memory.pruned', 'memory', null, { removed });
        return json(res, 200, { ok: true, removed, remaining: all.length - removed });
      }
      if (method === 'POST' && pathname === '/api/memories/import') {
        const body = await readBody(req);
        const items = Array.isArray(body.memories) ? body.memories : [];
        let imported = 0; let deduped = 0; const errors = [];
        for (const item of items) {
          try {
            const r = store.createMemory({ ...item, id: undefined, source_type: item.source_type || 'user', source_id: item.source_id || 'import' });
            if (r.deduped) deduped++; else imported++;
          } catch (e) { errors.push({ title: item?.title, error: e.message }); }
        }
        orchestrator.audit('user', 'memory.imported', 'memory', null, { imported, deduped, errors: errors.length });
        return json(res, 200, { imported, deduped, errors });
      }
      const memMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (memMatch && method === 'GET') {
        const mem = store.getMemory(decodeURIComponent(memMatch[1]));
        if (!mem) return json(res, 404, { error: 'Memory not found' });
        return json(res, 200, mem);
      }
      if (memMatch && method === 'PUT') {
        const id = decodeURIComponent(memMatch[1]);
        const body = await readBody(req);
        const mem = store.updateMemory(id, body);
        if (!mem) return json(res, 404, { error: 'Memory not found' });
        orchestrator.audit('user', 'memory.updated', 'memory', id, { title: mem.title });
        return json(res, 200, mem);
      }
      if (memMatch && method === 'DELETE') {
        const id = decodeURIComponent(memMatch[1]);
        store.deleteMemory(id);
        orchestrator.audit('user', 'memory.deleted', 'memory', id, {});
        return json(res, 200, { deleted: id });
      }

      // Messages (legacy bus)
      if (method === 'GET' && pathname === '/api/messages') {
        const taskId = url.searchParams.get('taskId') || undefined;
        return json(res, 200, store.listMessages({ task_id: taskId, limit: 500 }));
      }
      if (method === 'POST' && pathname === '/api/messages') {
        const body = await readBody(req);
        const msg = orchestrator.postMessage({
          from_agent_id: body.from_agent_id || 'user',
          to_agent_id: body.to_agent_id || 't3',
          task_id: body.task_id || null,
          kind: body.kind || 'message',
          content: body.content || '',
          metadata: body.metadata || {},
        });
        orchestrator.audit('user', 'message.sent', 'message', msg.id, { to: msg.to_agent_id });
        return json(res, 201, msg);
      }

      // Audits
      if (method === 'GET' && pathname === '/api/audits') return json(res, 200, store.listAudits(300));

      if (isApi) return json(res, 404, { error: 'Not found' });
      if (method === 'GET' || method === 'HEAD') return serveStatic(req, res);
      return json(res, 404, { error: 'Not found' });
    } catch (err) {
      let status = err.status || 400;
      if (!err.status && /not found/i.test(String(err.message))) status = 404;
      if (!err.status) {
        console.error('[T3] API error:', err.message || err);
        logger.error('api.error', { method, path: pathname, error: err.message || err });
      }
      if (res.headersSent) { try { res.end(); } catch {} return; }
      return json(res, status, { error: err.message || String(err) });
    }
  });

  // Native WebSocket server on /ws for bidirectional real-time streaming (same guard as the API).
  wss = new NativeWebSocketServer(server, { path: '/ws', verify: (req) => guard.check(req, { kind: 'ws' }) });
  wss.on('connection', (client) => {
    client.send({ event: 'hello', payload: { ok: true, transport: 'ws', clientId: client.id, ts: new Date().toISOString() } });
  });
  wss.on('message', async (client, msg) => {
    try {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ping') { client.send({ event: 'pong', payload: { ts: new Date().toISOString() } }); return; }
      if (msg.type === 'control:pause' && msg.sessionId) {
        orchestrator.pauseSession(msg.sessionId);
      } else if (msg.type === 'control:resume' && msg.sessionId) {
        orchestrator.resumeSession(msg.sessionId);
      } else if (msg.type === 'control:stop' && msg.sessionId) {
        orchestrator.stopSession(msg.sessionId, msg.reason || 'Stopped via live chat');
      } else if (msg.type === 'control:approve' && msg.sessionId) {
        orchestrator.approveSession(msg.sessionId, { wait: false });
      } else if (msg.type === 'control:redirect' && msg.sessionId) {
        await orchestrator.redirectSession(msg.sessionId, msg.instruction || msg.content, msg.targetAgentId || null);
      } else if (msg.type === 'chat:send' && msg.sessionId) {
        await orchestrator.sendChatMessage(msg.sessionId, { channel: msg.channel || 'team', toAgentId: msg.toAgentId || null, content: msg.content });
      }
    } catch (err) {
      client.send({ event: 'error', payload: { message: err.message || String(err) } });
    }
  });

  function closeStreams() {
    for (const res of sseClients) { try { res.end(); } catch {} }
    sseClients.clear();
    if (wss) wss.close();
  }

  server.on('close', () => {
    bus.off('event', broadcast);
    bus.off('event', onBusEvent);
    closeStreams();
  });

  server.logger = logger;

  /**
   * Graceful shutdown: stop agent processes and end long-lived SSE/WS streams
   * (otherwise server.close() waits on them forever), then close the listener.
   */
  server.shutdown = (reason = 'Server shutting down') => new Promise((resolve) => {
    try { orchestrator.shutdown(reason); } catch {}
    closeStreams();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  return server;
}
