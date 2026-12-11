import { openDb } from '../db/db.js';
import { Store } from '../db/store.js';
import { createDefaultSettings } from '../core/config.js';
import { AgentRegistry } from '../core/registry.js';
import { Orchestrator } from '../core/orchestrator.js';
import { createServer } from './index.js';
import path from 'node:path';
import fs from 'node:fs';

const settings = createDefaultSettings(process.env);
const dbPath = path.resolve(settings.dbPath);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = openDb(dbPath);
const store = new Store(db);
const registry = new AgentRegistry(store);
registry.ensureOriginalAgents();

const orchestrator = new Orchestrator({ store, registry, settings });
const server = createServer({ store, registry, orchestrator, settings });

server.listen(settings.port, settings.host, () => {
  console.log(`[T3] Command Center running at http://${settings.host}:${settings.port}`);
  console.log(`[T3] DB: ${dbPath}`);
  console.log(`[T3] Workspace: ${settings.workspaceRoot}`);
  console.log(`[T3] Agents detected: ${registry.list().filter(a=>a.type==='original').map(a=>`${a.name}=${a.status}`).join(', ')}`);
});

process.on('SIGINT', () => { console.log('\n[T3] Shutting down...'); server.close(() => process.exit(0)); });
process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
