import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { uid, now } from '../db/db.js';
import { createRequestGuard, SECURITY_HEADERS } from './security.js';

const MAX_ARCHIVE_BODY_BYTES = 20 * 1024 * 1024; // up to 20 MB per 100k+ token rollover

export class ContextArchiveStore {
  constructor(dbPath) {
    const resolved = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.dbPath = resolved;
    this.db = new DatabaseSync(resolved);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS context_archives (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        task_id TEXT,
        objective TEXT,
        workspace TEXT,
        reason TEXT,
        token_count INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        continuity_summary TEXT NOT NULL,
        messages_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ctx_arch_session ON context_archives(session_id, created_at DESC);
    `);
  }

  importContext(payload = {}) {
    const id = payload.id || uid('arch');
    const ts = now();
    const sessionId = String(payload.session_id || payload.sessionId || '').trim();
    if (!sessionId) throw new Error('session_id is required');
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const summary = String(payload.continuity_summary || payload.summary || '').trim();
    const tokenCount = Number(payload.token_count || payload.tokenCount || 0);
    const messageCount = Number(payload.message_count || payload.messageCount || messages.length);

    this.db.prepare(`
      INSERT INTO context_archives(
        id, session_id, task_id, objective, workspace, reason,
        token_count, message_count, continuity_summary, messages_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      sessionId,
      payload.task_id ?? null,
      String(payload.objective || ''),
      String(payload.workspace || ''),
      String(payload.reason || 'token_limit_400k'),
      tokenCount,
      messageCount,
      summary,
      JSON.stringify(messages),
      ts
    );

    return this.get(id, { includeMessages: false });
  }

  get(id, { includeMessages = true } = {}) {
    const r = this.db.prepare('SELECT * FROM context_archives WHERE id = ?').get(id);
    if (!r) return null;
    const out = {
      id: r.id,
      session_id: r.session_id,
      task_id: r.task_id,
      objective: r.objective,
      workspace: r.workspace,
      reason: r.reason,
      token_count: r.token_count,
      message_count: r.message_count,
      continuity_summary: r.continuity_summary,
      created_at: r.created_at,
    };
    if (includeMessages) {
      try { out.messages = JSON.parse(r.messages_json || '[]'); } catch { out.messages = []; }
    }
    return out;
  }

  listForSession(sessionId, { limit = 20, includeMessages = false } = {}) {
    const rows = this.db.prepare(
      'SELECT * FROM context_archives WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
    ).all(sessionId, limit);
    return rows.reverse().map(r => {
      const item = {
        id: r.id,
        session_id: r.session_id,
        task_id: r.task_id,
        objective: r.objective,
        workspace: r.workspace,
        reason: r.reason,
        token_count: r.token_count,
        message_count: r.message_count,
        continuity_summary: r.continuity_summary,
        created_at: r.created_at,
      };
      if (includeMessages) {
        try { item.messages = JSON.parse(r.messages_json || '[]'); } catch { item.messages = []; }
      }
      return item;
    });
  }

  /** Remove every archived context of a session. Returns how many were deleted. */
  deleteForSession(sessionId) {
    return Number(this.db.prepare('DELETE FROM context_archives WHERE session_id = ?').run(sessionId).changes || 0);
  }

  search(query, limit = 20) {
    const q = `%${String(query || '').trim()}%`;
    const rows = this.db.prepare(`
      SELECT id, session_id, task_id, objective, workspace, reason, token_count, message_count, continuity_summary, created_at
      FROM context_archives
      WHERE objective LIKE ? OR continuity_summary LIKE ? OR messages_json LIKE ?
      ORDER BY created_at DESC LIMIT ?
    `).all(q, q, q, limit);
    return rows;
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) AS c FROM context_archives').get()?.c || 0;
  }

  close() {
    try { this.db.close(); } catch {}
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_ARCHIVE_BODY_BYTES) {
        reject(new Error('Archive payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

/**
 * Dedicated local HTTP server running on a separate port (default 7434) that receives
 * cleared 100k-token session contexts and serves continuity briefs back to T3 agents.
 */
export function createContextArchiveServer({ archiveStore, host = '127.0.0.1', authToken = '', allowedHosts = [] }) {
  const guard = createRequestGuard({ host, authToken, allowedHosts });

  const server = http.createServer(async (req, res) => {
    try {
      const verdict = guard.check(req, { kind: 'api' });
      if (!verdict.ok) return sendJson(res, verdict.status, { error: verdict.error });

      const url = new URL(req.url, 'http://localhost');
      const method = req.method || 'GET';
      const pathname = url.pathname;

      if (method === 'GET' && pathname === '/archive/health') {
        const addr = server.address();
        return sendJson(res, 200, {
          ok: true,
          service: 't3-context-archive',
          port: typeof addr === 'object' && addr ? addr.port : null,
          totalArchives: archiveStore.count(),
          ts: now(),
        });
      }

      if (method === 'POST' && pathname === '/archive/import') {
        const body = await readJsonBody(req);
        const rec = archiveStore.importContext(body);
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : null;
        return sendJson(res, 201, {
          ok: true,
          ...rec,
          archiveUrl: port ? `http://${host}:${port}/archive/${encodeURIComponent(rec.id)}` : `/archive/${encodeURIComponent(rec.id)}`,
        });
      }

      if (method === 'GET' && pathname === '/archive/search') {
        const q = url.searchParams.get('q') || '';
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit') || 20)));
        return sendJson(res, 200, archiveStore.search(q, limit));
      }

      const sessMatch = pathname.match(/^\/archive\/sessions\/([^/]+)$/);
      if (sessMatch && method === 'GET') {
        const sessionId = decodeURIComponent(sessMatch[1]);
        const includeMessages = url.searchParams.get('includeMessages') === '1';
        return sendJson(res, 200, archiveStore.listForSession(sessionId, { includeMessages }));
      }

      const idMatch = pathname.match(/^\/archive\/([^/]+)$/);
      if (idMatch && method === 'GET') {
        const rec = archiveStore.get(decodeURIComponent(idMatch[1]), { includeMessages: true });
        if (!rec) return sendJson(res, 404, { error: 'Archive not found' });
        return sendJson(res, 200, rec);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message || String(err) });
    }
  });

  server.shutdown = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  return server;
}
