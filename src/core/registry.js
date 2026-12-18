import { CodexAdapter } from '../adapters/codex.js';
import { ClaudeAdapter } from '../adapters/claude.js';
import { AgyAdapter } from '../adapters/agy.js';
import { OpenCodeAdapter } from '../adapters/opencode.js';
import { ClixadAdapter } from '../adapters/clixad.js';
import { AGENT_DEFINITIONS } from './config.js';
import { SkillManager } from './skills.js';

export class AgentRegistry {
  constructor(store, { skillManager } = {}) {
    this.store = store;
    this.skillManager = skillManager || new SkillManager();
    this.adapters = new Map([
      ['codex', new CodexAdapter(AGENT_DEFINITIONS.find(a => a.id === 'codex'))],
      ['claude', new ClaudeAdapter(AGENT_DEFINITIONS.find(a => a.id === 'claude'))],
      ['agy', new AgyAdapter(AGENT_DEFINITIONS.find(a => a.id === 'agy'))],
      ['opencode', new OpenCodeAdapter(AGENT_DEFINITIONS.find(a => a.id === 'opencode'))],
      ['clixad', new ClixadAdapter(AGENT_DEFINITIONS.find(a => a.id === 'clixad'))],
    ]);
  }

  adapterFor(agentId) {
    const baseId = this.baseAgentId(agentId);
    return this.adapters.get(baseId) || null;
  }

  baseAgentId(agentId) {
    const agent = this.store.getAgent(agentId);
    if (agent?.parent_id) return agent.parent_id;
    return agentId;
  }

  ensureOriginalAgents() {
    // Gemini and Antigravity are unified under `agy`; remove any legacy standalone `gemini` row.
    try { this.store.deleteAgent('gemini'); } catch {}
    for (const def of AGENT_DEFINITIONS) {
      const existing = this.store.getAgent(def.id);
      const adapter = this.adapters.get(def.id);
      const detection = adapter.detect({ force: true });
      const keepAuth = detection.authStatus === 'authenticated' && detection.installed;
      this.store.upsertAgent({
        id: def.id,
        name: def.name,
        type: 'original',
        parent_id: null,
        provider: def.provider,
        cli_command: def.cliCommand,
        model: existing?.model || null,
        status: detection.installed ? 'idle' : 'offline',
        capabilities: def.capabilities,
        config: { ...(existing?.config || {}), color: def.color, detectedPath: detection.path, version: detection.version, helpPreview: detection.helpPreview },
        clone_index: null,
        last_seen_at: new Date().toISOString(),
        auth_status: keepAuth ? 'authenticated' : (detection.installed ? (detection.authStatus || 'unauthorized') : 'missing'),
      });
    }
    return this.list();
  }

  refresh() {
    for (const def of AGENT_DEFINITIONS) {
      const adapter = this.adapters.get(def.id);
      const detection = adapter.detect({ force: true });
      const existing = this.store.getAgent(def.id);
      if (!existing) continue;
      this.store.updateAgentStatus(def.id, detection.installed ? (existing.status === 'busy' ? 'busy' : 'idle') : 'offline', {
        auth_status: detection.installed ? (detection.authStatus || 'unauthorized') : 'missing',
        last_seen_at: new Date().toISOString(),
        config: { ...(existing.config || {}), detectedPath: detection.path, version: detection.version, helpPreview: detection.helpPreview },
      });
    }
    return this.list();
  }

  async testAgent(agentId, options = {}) {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const adapter = this.adapterFor(agentId);
    if (!adapter) throw new Error(`No adapter for agent: ${agentId}`);
    const result = await adapter.testConnection({
      cwd: options.cwd,
      model: agent.model || undefined,
      timeoutMs: options.timeoutMs ?? 45_000,
    });
    const nextStatus = result.status === 'missing'
      ? 'offline'
      : (agent.status === 'busy' ? 'busy' : 'idle');
    this.store.updateAgentStatus(agent.id, nextStatus, {
      auth_status: result.authStatus,
      last_seen_at: new Date().toISOString(),
      config: { ...(agent.config || {}), lastTest: result },
    });
    return { agent: this.store.getAgent(agent.id), test: result };
  }

  async loginAgent(agentId, { cwd, reauth = false, onUpdate } = {}) {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const adapter = this.adapterFor(agentId);
    if (!adapter) throw new Error(`No adapter for agent: ${agentId}`);
    const res = await adapter.startOAuthLogin({
      cwd,
      reauth,
      onComplete: () => {
        try {
          const det = adapter.detect({ force: true });
          const cur = this.store.getAgent(agent.id);
          if (cur) {
            this.store.updateAgentStatus(agent.id, det.installed ? (cur.status === 'busy' ? 'busy' : 'idle') : 'offline', {
              auth_status: det.installed ? (det.authStatus || 'unauthorized') : 'missing',
              last_seen_at: new Date().toISOString(),
            });
            onUpdate?.(this.get(agent.id));
          }
        } catch {}
      },
    });
    return { agent: this.get(agent.id), login: res };
  }

  async submitAgentLoginCode(agentId, code, { onUpdate } = {}) {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const adapter = this.adapterFor(agentId);
    if (!adapter) throw new Error(`No adapter for agent: ${agentId}`);
    const res = await adapter.submitOAuthCode(code);
    const det = adapter.detect({ force: true });
    this.store.updateAgentStatus(agent.id, det.installed ? (agent.status === 'busy' ? 'busy' : 'idle') : 'offline', {
      auth_status: det.installed ? (det.authStatus || 'unauthorized') : 'missing',
      last_seen_at: new Date().toISOString(),
    });
    const updated = this.get(agent.id);
    onUpdate?.(updated);
    return { agent: updated, result: res };
  }

  logoutAgent(agentId, { cwd } = {}) {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const adapter = this.adapterFor(agentId);
    if (!adapter) throw new Error(`No adapter for agent: ${agentId}`);
    const res = adapter.logout({ cwd });
    const det = adapter.detect({ force: true });
    this.store.updateAgentStatus(agent.id, det.installed ? (agent.status === 'busy' ? 'busy' : 'idle') : 'offline', {
      auth_status: det.installed ? (det.authStatus || 'unauthorized') : 'missing',
      last_seen_at: new Date().toISOString(),
    });
    return { agent: this.get(agent.id), logout: res };
  }

  _attachSkills(agent) {
    if (!agent) return null;
    const baseId = agent.parent_id || agent.id;
    const skills = this.skillManager.forAgent(baseId).map(s => ({ id: s.id, name: s.name, description: s.description }));
    return { ...agent, skills };
  }

  list() { return this.store.listAgents().map(a => this._attachSkills(a)); }
  get(id) { return this._attachSkills(this.store.getAgent(id)); }

  createClone(parentId, options = {}) {
    const parent = this.store.getAgent(parentId);
    if (!parent) throw new Error(`Parent agent not found: ${parentId}`);
    if (parent.type !== 'original') throw new Error('Can only clone original agents');
    const siblings = this.store.listAgents().filter(a => a.parent_id === parentId);
    const max = options.maxClonesPerAgent ?? 5;
    if (siblings.length >= max) throw new Error(`Clone limit reached for ${parent.name} (${max})`);
    const index = this._nextCloneIndex(parentId);
    const id = `${parentId}-${index}`;
    const name = `${parent.name}-${index}`;
    return this.store.upsertAgent({
      id,
      name,
      type: 'clone',
      parent_id: parentId,
      provider: parent.provider,
      cli_command: parent.cli_command,
      model: parent.model,
      status: this.store.getAgent(parentId)?.status === 'offline' ? 'offline' : 'idle',
      capabilities: parent.capabilities,
      config: { ...(parent.config || {}), clonedFrom: parentId, cloneIndex: index },
      clone_index: index,
      last_seen_at: new Date().toISOString(),
      auth_status: parent.auth_status || 'unknown',
    });
  }

  _nextCloneIndex(parentId) {
    const siblings = this.store.listAgents().filter(a => a.parent_id === parentId);
    const used = new Set(siblings.map(s => s.clone_index).filter(n => Number.isInteger(n)));
    let i = 1;
    while (used.has(i)) i++;
    return i;
  }

  removeClone(cloneId) {
    const agent = this.store.getAgent(cloneId);
    if (!agent) throw new Error('Clone not found');
    if (agent.type !== 'clone') throw new Error('Only clones can be removed');
    if (agent.status === 'busy') throw new Error('Cannot remove a busy clone; stop it first');
    this.store.deleteAgent(cloneId);
    return { removed: cloneId };
  }

  canAcceptWork(agent) {
    if (!agent) return false;
    if (agent.status === 'offline' || agent.status === 'stopped' || agent.status === 'error') return false;
    if (agent.auth_status === 'unauthorized') return false;
    if (agent.status === 'busy') return false;
    return true;
  }
}
