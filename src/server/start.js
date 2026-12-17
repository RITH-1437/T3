import { openDb } from '../db/db.js';
import { Store } from '../db/store.js';
import { createDefaultSettings } from '../core/config.js';
import { AgentRegistry } from '../core/registry.js';
import { Orchestrator } from '../core/orchestrator.js';
import { createServer, T3_VERSION } from './index.js';
import { ContextArchiveStore, createContextArchiveServer } from './archive_port.js';
import { isLoopbackHost } from './security.js';
import path from 'node:path';
import fs from 'node:fs';

// Load local .env automatically if present (for ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, T3_* settings)
const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try { process.loadEnvFile(envFile); } catch {}
}

const settings = createDefaultSettings(process.env);

// T3 launches agents that edit files and run commands: never expose it to a network unauthenticated.
if (!isLoopbackHost(settings.host) && !settings.authToken) {
  console.error(`[T3] Refusing to listen on non-loopback host "${settings.host}" without T3_AUTH_TOKEN.`);
  console.error('[T3] Set T3_AUTH_TOKEN to a long random value, or use T3_HOST=127.0.0.1.');
  process.exit(1);
}

const dbPath = path.resolve(settings.dbPath);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = openDb(dbPath);
const store = new Store(db);
const recovered = store.recoverInterruptedWork();
const pruned = store.pruneRunLogs(settings.logRetentionDays);
const registry = new AgentRegistry(store);
registry.ensureOriginalAgents();

// Dedicated Context Archive Port (default port+1, e.g. 7434) for 100k-token context rollover
const archiveDbPath = path.resolve(settings.archiveDbPath || './data/t3-context-archive.db');
const archiveStore = new ContextArchiveStore(archiveDbPath);
const archiveHost = settings.host;
const archiveHostLabel = archiveHost.includes(':') ? `[${archiveHost}]` : archiveHost;
const archiveBaseUrl = `http://${archiveHostLabel}:${settings.archivePort}`;
const archiveServer = createContextArchiveServer({
  archiveStore,
  host: archiveHost,
  authToken: settings.authToken,
  allowedHosts: settings.allowedHosts,
});

const orchestrator = new Orchestrator({ store, registry, settings, archiveStore, archiveBaseUrl });
const server = createServer({ store, registry, orchestrator, settings });

archiveServer.listen(settings.archivePort, archiveHost, () => {
  console.log(`[T3] Context Archive Port running at ${archiveBaseUrl} (auto-rollover at ${settings.contextTokenLimit.toLocaleString()} tokens)`);
});
archiveServer.on('error', (err) => {
  console.warn(`[T3] Context Archive Port (${settings.archivePort}) warning: ${err.message} — using direct archive DB fallback.`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[T3] Port ${settings.port} on ${settings.host} is already in use. Stop the other T3 process or set T3_PORT=<other_port>.`);
  } else {
    console.error(`[T3] Server error: ${err.message}`);
  }
  try { archiveServer.shutdown(); } catch {}
  try { archiveStore.close(); } catch {}
  try { db.close(); } catch {}
  process.exit(1);
});

server.listen(settings.port, settings.host, () => {
  const base = `http://${settings.host.includes(':') ? `[${settings.host}]` : settings.host}:${settings.port}`;
  console.log(`[T3] Command Center v${T3_VERSION} running at ${base}`);
  if (settings.authToken) console.log(`[T3] Auth token required. Sign in once at ${base}/?token=<T3_AUTH_TOKEN>`);
  console.log(`[T3] WebSocket stream: ${base.replace('http', 'ws')}/ws (SSE fallback: /api/events)`);
  console.log(`[T3] DB: ${dbPath}`);
  console.log(`[T3] Workspace: ${orchestrator.getSettings().workspaceRoot}`);
  if (recovered.tasks || recovered.runs || recovered.sessions) {
    console.log(`[T3] Recovered interrupted state: ${JSON.stringify(recovered)}`);
  }
  if (pruned) console.log(`[T3] Pruned ${pruned} run-log line(s) older than ${settings.logRetentionDays} day(s).`);
  console.log(`[T3] Agents detected: ${registry.list().filter(a => a.type === 'original').map(a => `${a.name}=${a.status}`).join(', ')}`);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) { process.exit(1); } // second Ctrl+C forces exit
  shuttingDown = true;
  console.log(`\n[T3] ${signal}: stopping agent processes and shutting down...`);
  const force = setTimeout(() => process.exit(1), 5000);
  force.unref();
  try { await server.shutdown(`Server ${signal}`); } catch {}
  try { await archiveServer.shutdown(); } catch {}
  try { archiveStore.close(); } catch {}
  try { db.close(); } catch {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
