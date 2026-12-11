import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bus } from '../core/events.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../../public');

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody(req) {
  return await new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', chunk => { buf += chunk; if (buf.length > 2_000_000) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let p = url.pathname === '/' ? '/index.html' : url.pathname;
  // prevent traversal
  const filePath = path.resolve(PUBLIC_DIR, '.' + p);
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('Forbidden'); return; }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback
    const index = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(index)) { const html = fs.readFileSync(index); res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); res.end(html); return; }
    res.writeHead(404); res.end('Not found'); return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const types = { '.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.ico':'image/x-icon' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' ? 'no-store' : 'no-cache' });
  res.end(fs.readFileSync(filePath));
}

export function createServer({ store, registry, orchestrator, settings }) {
  const sseClients = new Set();

  function broadcast(event) {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) { try { res.write(data); } catch {} }
  }
  bus.on('event', broadcast);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const method = req.method || 'GET';
    const pathname = url.pathname;

    try {
      // SSE
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`data: ${JSON.stringify({ event: 'hello', payload: { ok: true, ts: new Date().toISOString() } })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // Health / stats
      if (method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, name: 'T3', version: '0.1.0', ts: new Date().toISOString() });
      if (method === 'GET' && pathname === '/api/stats') return json(res, 200, { ...store.stats(), settings: { ...orchestrator.getSettings(), dbPath: undefined } });

      // Settings
      if (method === 'GET' && pathname === '/api/settings') {
        const merged = { ...orchestrator.getSettings(), ...store.allSettings() };
        // never leak secrets; we don't store any but be explicit
        return json(res, 200, merged);
      }
      if (method === 'PUT' && pathname === '/api/settings') {
        const body = await readBody(req);
        const allowed = ['workspaceRoot','requireCommandApproval','maxClonesPerAgent','maxParallelTasks','taskTimeoutMs','logLevel'];
        for (const k of allowed) if (body[k] !== undefined) store.setSetting(k, body[k]);
        orchestrator.audit('user', 'settings.updated', 'settings', null, { keys: Object.keys(body).filter(k=>allowed.includes(k)) });
        return json(res, 200, { ...orchestrator.getSettings(), ...store.allSettings() });
      }

      // Agents
      if (method === 'GET' && pathname === '/api/agents') return json(res, 200, registry.list());
      if (method === 'POST' && pathname === '/api/agents/refresh') {
        const list = registry.refresh();
        orchestrator.audit('user', 'agents.refreshed', 'agent', null, {});
        return json(res, 200, list);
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
        const patch = {};
        if (body.status) patch.status = body.status;
        if (body.model !== undefined) patch.model = body.model;
        if (body.config !== undefined) patch.config = body.config;
        const existing = registry.get(id);
        if (!existing) return json(res, 404, { error: 'Agent not found' });
        if (patch.config) store.updateAgentStatus(id, existing.status, { config: { ...(existing.config||{}), ...patch.config } });
        if (patch.model !== undefined || patch.status) store.updateAgentStatus(id, patch.status || existing.status, { model: patch.model });
        orchestrator.audit('user', 'agent.updated', 'agent', id, { patch: { ...patch, config: patch.config ? '[set]' : undefined } });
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
        return json(res, 201, clone);
      }
      const cloneMatch = pathname.match(/^\/api\/clones\/([^/]+)$/);
      if (cloneMatch && method === 'DELETE') {
        const id = decodeURIComponent(cloneMatch[1]);
        const result = registry.removeClone(id);
        orchestrator.audit('user', 'clone.removed', 'agent', id, {});
        return json(res, 200, result);
      }

      // Tasks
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
      const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (taskMatch && method === 'GET') {
        const task = store.getTask(decodeURIComponent(taskMatch[1]));
        if (!task) return json(res, 404, { error: 'Task not found' });
        const runs = store.listRunsForTask(task.id);
        const messages = store.listMessages({ task_id: task.id, limit: 500 });
        return json(res, 200, { ...task, runs, messages });
      }
      const approveMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/approve$/);
      if (approveMatch && method === 'POST') {
        const task = await orchestrator.approveTask(decodeURIComponent(approveMatch[1]));
        return json(res, 200, task);
      }
      const cancelMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
      if (cancelMatch && method === 'POST') {
        const id = decodeURIComponent(cancelMatch[1]);
        const task = store.getTask(id);
        if (!task) return json(res, 404, { error: 'Task not found' });
        store.updateTask(id, { status: 'cancelled', finished_at: new Date().toISOString() });
        orchestrator.audit('user', 'task.cancelled', 'task', id, {});
        orchestrator.postMessage({ from_agent_id: 'user', to_agent_id: 't3', task_id: id, kind: 'system', content: 'Task cancelled by user.' });
        return json(res, 200, store.getTask(id));
      }

      // Memory
      if (method === 'GET' && pathname === '/api/memories') {
        const q = url.searchParams.get('q') || undefined;
        const category = url.searchParams.get('category') || undefined;
        const project = url.searchParams.get('project') || undefined;
        const list = q ? store.searchMemories(q, 100) : store.listMemories({ category, project, limit: 200 });
        return json(res, 200, list);
      }
      if (method === 'POST' && pathname === '/api/memories') {
        const body = await readBody(req);
        const mem = store.createMemory({ ...body, source_type: body.source_type || 'user', source_id: body.source_id || 'user' });
        orchestrator.audit('user', 'memory.created', 'memory', mem.id, { title: mem.title });
        return json(res, 201, mem);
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
      if (method === 'GET' && pathname === '/api/memories/export/all') {
        return json(res, 200, { exported_at: new Date().toISOString(), memories: store.listMemories({ limit: 5000 }) });
      }
      if (method === 'POST' && pathname === '/api/memories/import') {
        const body = await readBody(req);
        const items = Array.isArray(body.memories) ? body.memories : [];
        let imported = 0; let deduped = 0; const errors = [];
        for (const item of items) {
          try {
            const r = store.createMemory({ ...item, source_type: item.source_type || 'user', source_id: item.source_id || 'import' });
            if (r.deduped) deduped++; else imported++;
          } catch (e) { errors.push({ title: item?.title, error: e.message }); }
        }
        orchestrator.audit('user', 'memory.imported', 'memory', null, { imported, deduped, errors: errors.length });
        return json(res, 200, { imported, deduped, errors });
      }

      // Messages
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

      // Static
      if (method === 'GET') return serveStatic(req, res);
      return json(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('[T3] API error', err);
      return json(res, 400, { error: err.message || String(err) });
    }
  });

  return server;
}
