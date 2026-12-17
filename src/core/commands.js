import { short } from './utils.js';

export const CONTROL_COMMANDS = [
  { name: 'help', usage: '/help', description: 'List all available control commands' },
  { name: 'status', usage: '/status', description: 'Show session progress, agents, and context token usage' },
  { name: 'agents', usage: '/agents', description: 'List agents, clones, status, auth, and model' },
  { name: 'pause', usage: '/pause', description: 'Pause the active session' },
  { name: 'resume', usage: '/resume', description: 'Resume a paused session' },
  { name: 'stop', usage: '/stop [@agent | reason]', description: 'Stop active session or a specific @agent' },
  { name: 'approve', usage: '/approve', description: 'Approve and run a session awaiting approval' },
  { name: 'redirect', usage: '/redirect [@agent] <instruction>', description: 'Redirect CEO T3 or a specific agent live' },
  { name: 'clone', usage: '/clone [codex|claude|agy]', description: 'Spawn a shadow clone worker' },
  { name: 'compact', usage: '/compact', description: 'Archive context to Archive Port (7434) and clear live chat' },
  { name: 'clear', usage: '/clear', description: 'Alias for /compact (archive & clear live context)' },
  { name: 'remember', usage: '/remember <title> :: <content>', description: 'Save a fact or rule to Shared Second Brain' },
  { name: 'test', usage: '/test [codex|claude|agy]', description: 'Ping real agent CLI(s) to verify connectivity & auth' },
  { name: 'model', usage: '/model <agent> <model|default>', description: 'Set or reset a CLI model override for an agent' },
  { name: 'skills', usage: '/skills [codex|claude|agy]', description: 'List active skills assigned to main agents' },
  { name: 'skill', usage: '/skill <name> :: <instructions>', description: 'Create a new skill for all main agents (Codex, Claude, Antigravity)' },
];

export function parseControlCommand(rawText) {
  const text = String(rawText || '').trim();
  if (!text.startsWith('/')) return null;
  const m = text.match(/^\/([a-zA-Z][a-zA-Z0-9_-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return {
    name: m[1].toLowerCase(),
    argsText: (m[2] || '').trim(),
    raw: text,
  };
}

function resolveAgentId(token, agents) {
  if (!token) return null;
  const clean = String(token).replace(/^@/, '').toLowerCase();
  const exact = agents.find(a => a.id.toLowerCase() === clean || a.name.toLowerCase().replace(/\s+/g, '') === clean);
  if (exact) return exact.id;
  const prefix = agents.find(a => a.id.toLowerCase().startsWith(clean) || a.name.toLowerCase().startsWith(clean));
  return prefix ? prefix.id : null;
}

/**
 * Execute a slash control command against the T3 Orchestrator / Registry / Store.
 * Returns `{ handled: true, ok, command, message, data }`.
 */
export async function executeControlCommand(orchestrator, rawText, { sessionId = null } = {}) {
  const parsed = parseControlCommand(rawText);
  if (!parsed) return { handled: false };

  const { name, argsText } = parsed;
  const agents = orchestrator.listAgents();

  const reply = (ok, message, data = {}) => ({
    handled: true,
    ok,
    command: name,
    message,
    data,
  });

  if (name === 'help' || name === '?') {
    const lines = ['**T3 Control Commands**'];
    for (const c of CONTROL_COMMANDS) {
      lines.push(`- \`${c.usage}\` — ${c.description}`);
    }
    return reply(true, lines.join('\n'), { commands: CONTROL_COMMANDS });
  }

  if (name === 'agents') {
    const lines = ['**Agent Fleet Status**'];
    for (const a of agents) {
      const model = a.model ? ` · model: \`${a.model}\`` : '';
      const role = a.type === 'clone' ? ' (clone)' : '';
      lines.push(`- **${a.name}** (\`@${a.id}\`${role}): \`${a.status}\` · auth: \`${a.auth_status || 'unknown'}\`${model}`);
    }
    return reply(true, lines.join('\n'), { agents });
  }

  if (name === 'status') {
    const busy = agents.filter(a => a.status === 'busy').map(a => a.name);
    const lines = ['**T3 Live Status**'];
    if (sessionId) {
      const s = orchestrator.store.getSession(sessionId);
      const usage = orchestrator.getSessionContextUsage(sessionId);
      const steps = Array.isArray(s?.plan?.steps) ? s.plan.steps : [];
      const done = steps.filter(st => ['completed', 'failed', 'cancelled', 'skipped'].includes(st.status)).length;
      lines.push(`- Session: \`${sessionId}\` (\`${s?.status || 'unknown'}\`)`);
      lines.push(`- Progress: ${done}/${steps.length} steps`);
      lines.push(`- Context: **${usage.tokens.toLocaleString()} / ${usage.limit.toLocaleString()} tokens** (${usage.percent}%)`);
    } else {
      lines.push('- Session: none selected');
    }
    lines.push(`- Active agents: ${busy.length ? busy.join(', ') : 'none (all idle)'}`);
    lines.push(`- Archive Port: \`${orchestrator.archiveBaseUrl || 'local fallback'}\``);
    return reply(true, lines.join('\n'), { sessionId });
  }

  if (name === 'pause') {
    if (!sessionId) return reply(false, 'No active session to pause.');
    const res = orchestrator.pauseSession(sessionId);
    return reply(true, `Session \`${sessionId}\` paused.`, res);
  }

  if (name === 'resume') {
    if (!sessionId) return reply(false, 'No active session to resume.');
    const res = orchestrator.resumeSession(sessionId);
    return reply(true, `Session \`${sessionId}\` resumed.`, res);
  }

  if (name === 'approve') {
    if (!sessionId) return reply(false, 'No active session to approve.');
    const res = orchestrator.approveSession(sessionId, { wait: false });
    return reply(true, `Session \`${sessionId}\` approved and running.`, res);
  }

  if (name === 'stop') {
    if (argsText.startsWith('@')) {
      const targetToken = argsText.split(/\s+/)[0];
      const targetId = resolveAgentId(targetToken, agents);
      if (!targetId) return reply(false, `Agent not found: \`${targetToken}\`.`);
      const res = orchestrator.stopAgentRun(targetId);
      return reply(true, `Stop signal sent to \`@${targetId}\` (${res.stopped} run(s) cancelled).`, res);
    }
    if (!sessionId) return reply(false, 'No active session to stop. Use `/stop @agent` to stop a specific agent.');
    const res = orchestrator.stopSession(sessionId, argsText || 'Stopped via /stop command');
    return reply(true, `Stopped session \`${sessionId}\`.`, res);
  }

  if (name === 'redirect') {
    if (!sessionId) return reply(false, 'No active session to redirect.');
    if (!argsText) return reply(false, 'Usage: `/redirect [@agent] <instruction>`');
    let targetId = null;
    let instruction = argsText;
    if (argsText.startsWith('@')) {
      const m = argsText.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
      if (m) {
        targetId = resolveAgentId(m[1], agents);
        instruction = m[2].trim();
      }
    }
    const res = await orchestrator.redirectSession(sessionId, instruction, targetId);
    return reply(true, `Redirect applied${targetId ? ` for \`@${targetId}\`` : ' for team'}: "${short(instruction, 120)}"`, res);
  }

  if (name === 'clone') {
    const originals = agents.filter(a => a.type === 'original');
    const requestedId = argsText ? resolveAgentId(argsText.split(/\s+/)[0], originals) : (originals.find(a => a.status !== 'offline')?.id || originals[0]?.id);
    if (!requestedId) return reply(false, `Unknown parent agent: \`${argsText}\`. Use codex, claude, or agy.`);
    const clone = orchestrator.registry.createClone(requestedId, { maxClonesPerAgent: orchestrator.getSettings().maxClonesPerAgent });
    orchestrator.audit('user', 'clone.created', 'agent', clone.id, { parentId: requestedId, via: '/clone' });
    return reply(true, `Spawned shadow clone **${clone.name}** (\`@${clone.id}\`) from \`${requestedId}\`.`, { clone });
  }

  if (name === 'compact' || name === 'clear') {
    if (!sessionId) return reply(false, 'No active session to compact.');
    const res = await orchestrator.compactSessionContext(sessionId, { reason: `command_${name}`, force: true });
    if (!res.compacted) return reply(false, 'No live messages to compact.');
    return reply(true, `Archived ${res.clearedMessages} message(s) (${res.clearedTokens.toLocaleString()} tok) to Archive Port and refreshed context.`, res);
  }

  if (name === 'remember' || name === 'brain') {
    if (!argsText) return reply(false, 'Usage: `/remember <title> :: <content>`');
    const parts = argsText.split('::');
    const title = parts.length >= 2 ? parts[0].trim() : short(argsText, 64);
    const content = parts.length >= 2 ? parts.slice(1).join('::').trim() : argsText;
    const mem = orchestrator.store.createMemory({
      title,
      content,
      category: 'decisions',
      tags: ['command', ...(sessionId ? [sessionId] : [])],
      source_type: 'user',
      source_id: 'user',
    });
    orchestrator.audit('user', 'memory.created', 'memory', mem.id, { title: mem.title, via: `/${name}` });
    return reply(true, `Saved to Shared Brain: **${mem.title}** (\`${mem.id}\`).`, { memory: mem });
  }

  if (name === 'test') {
    const originals = agents.filter(a => a.type === 'original' && a.status !== 'offline');
    const targets = argsText
      ? [resolveAgentId(argsText.split(/\s+/)[0], originals)].filter(Boolean)
      : originals.map(a => a.id);
    if (!targets.length) return reply(false, argsText ? `Agent not found or offline: \`${argsText}\`.` : 'No installed agents available to test.');
    const results = await Promise.all(
      targets.map(id => orchestrator.registry.testAgent(id, { cwd: orchestrator.getSettings().workspaceRoot }))
    );
    const lines = ['**Live CLI Test Results**'];
    for (const r of results) {
      const icon = r.test.ok ? 'OK' : 'FAIL';
      lines.push(`- **${r.agent.name}**: \`${icon}\` (${(r.test.latencyMs / 1000).toFixed(1)}s · auth: \`${r.test.authStatus}\`)${r.test.error ? ` — ${short(r.test.error, 100)}` : ''}`);
    }
    return reply(results.every(r => r.test.ok), lines.join('\n'), { results });
  }

  if (name === 'model') {
    const parts = argsText.split(/\s+/).filter(Boolean);
    if (parts.length < 2) return reply(false, 'Usage: `/model <codex|claude|agy> <model-name|default>`');
    const targetId = resolveAgentId(parts[0], agents);
    if (!targetId) return reply(false, `Agent not found: \`${parts[0]}\`.`);
    const nextModel = parts[1].toLowerCase() === 'default' || parts[1].toLowerCase() === 'none' ? null : parts[1];
    if (nextModel && !/^[A-Za-z0-9][\w.:/[\]-]{0,80}$/.test(nextModel)) {
      return reply(false, `Invalid model name: \`${nextModel}\`.`);
    }
    const existing = orchestrator.registry.get(targetId);
    orchestrator.store.updateAgentStatus(targetId, existing.status, { model: nextModel });
    orchestrator.audit('user', 'agent.updated', 'agent', targetId, { model: nextModel, via: '/model' });
    return reply(true, `Updated **${existing.name}** model to \`${nextModel || 'CLI default'}\`.`, { agent: orchestrator.registry.get(targetId) });
  }

  if (name === 'skills') {
    const sm = orchestrator.registry.skillManager;
    const targetId = argsText ? resolveAgentId(argsText.split(/\s+/)[0], agents) : null;
    const list = targetId ? sm.forAgent(targetId) : sm.list();
    if (!list.length) return reply(true, 'No skills found.', { skills: [] });
    const lines = [targetId ? `**Skills for \`@${targetId}\`**` : '**All Agent Skills**'];
    for (const s of list) {
      lines.push(`- **${s.name}** (${s.agents.join(', ')}) — ${s.description || short(s.content, 80)}`);
    }
    return reply(true, lines.join('\n'), { skills: list });
  }

  if (name === 'skill') {
    if (!argsText) return reply(false, 'Usage: `/skill <name> :: <instructions>`');
    const parts = argsText.split('::');
    if (parts.length < 2) return reply(false, 'Usage: `/skill <name> :: <instructions>`');
    const skillName = parts[0].trim();
    const content = parts.slice(1).join('::').trim();
    const saved = orchestrator.registry.skillManager.save({
      name: skillName,
      description: short(content, 90),
      agents: ['codex', 'claude', 'agy'],
      enabled: true,
      content,
    });
    orchestrator.audit('user', 'skill.saved', 'skill', saved.id, { agents: saved.agents, via: '/skill' });
    return reply(true, `Created skill **${saved.name}** for all main agents (\`${saved.agents.join(', ')}\`).`, { skill: saved });
  }

  return reply(false, `Unknown command \`/${name}\`. Type \`/help\` to see available control commands.`);
}
