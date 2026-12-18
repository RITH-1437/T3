import { short } from './utils.js';
import { buildUsageReport } from './usage.js';

export const CONTROL_COMMANDS = [
  { name: 'help', usage: '/help', description: 'List all available control commands' },
  { name: 'status', usage: '/status', description: 'Show session progress, agents, and context token usage' },
  { name: 'usage', usage: '/usage [session|today|all|cli|@agent]', description: 'Show token, context window, agent run, and local CLI usage stats' },
  { name: 'agents', usage: '/agents', description: 'List agents, clones, status, auth, and model' },
  { name: 'inspect', usage: '/inspect [@agent | session | fleet]', description: 'Inspect the active session, an agent in depth, or the whole fleet' },
  { name: 'pause', usage: '/pause', description: 'Pause the active session' },
  { name: 'resume', usage: '/resume', description: 'Resume a paused session' },
  { name: 'stop', usage: '/stop [@agent | reason]', description: 'Stop active session or a specific @agent' },
  { name: 'approve', usage: '/approve', description: 'Approve and run a session awaiting approval' },
  { name: 'redirect', usage: '/redirect [@agent] <instruction>', description: 'Redirect CEO T3 or a specific agent live' },
  { name: 'clone', usage: '/clone [codex|claude|agy]', description: 'Spawn a shadow clone worker' },
  { name: 'compact', usage: '/compact', description: 'Archive context to Archive Port (7434) and clear live chat' },
  { name: 'clear', usage: '/clear', description: 'Alias for /compact (archive & clear live context)' },
  { name: 'remember', usage: '/remember <title> :: <content>', description: 'Save a fact or rule to Shared Second Brain' },
  { name: 'test', usage: '/test [codex|claude|agy|opencode|clixad]', description: 'Ping real agent CLI(s) to verify connectivity & auth' },
  { name: 'login', usage: '/login <codex|claude|agy|opencode|clixad>', description: 'Start official OAuth browser sign-in for an agent CLI' },
  { name: 'model', usage: '/model <agent> <model|default>', description: 'Set or reset a CLI model override for an agent' },
  { name: 'skills', usage: '/skills [codex|claude|agy]', description: 'List active skills assigned to main agents' },
  { name: 'skill', usage: '/skill <name> :: <instructions>', description: 'Create a new skill for all main agents (Codex, Claude, Antigravity)' },
  { name: 'theme', usage: '/theme [obsidian|midnight|carbon|light] [diff <github|high-contrast|colorblind|minimal>]', description: 'Switch UI color theme and diff code palette' },
  { name: 'mcp', usage: '/mcp [connect <id>]', description: 'List configured MCP servers or connect one to discover tools' },
];

export const UI_THEMES = ['obsidian', 'midnight', 'carbon', 'light'];
export const DIFF_THEMES = ['github', 'high-contrast', 'colorblind', 'minimal'];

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
  let clean = String(token).replace(/^@/, '').toLowerCase();
  if (clean === 'gemini') clean = 'agy';
  const exact = agents.find(a => a.id.toLowerCase() === clean || a.name.toLowerCase().replace(/\s+/g, '') === clean);
  if (exact) return exact.id;
  const prefix = agents.find(a => a.id.toLowerCase().startsWith(clean) || a.name.toLowerCase().startsWith(clean));
  return prefix ? prefix.id : null;
}

const STEP_DONE = ['completed', 'failed', 'cancelled', 'skipped'];

function countBy(list, key) {
  const out = {};
  for (const item of list) {
    const k = item?.[key] || 'unknown';
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

function formatCounts(counts) {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  return entries.length ? entries.map(([k, n]) => `${k} ${n}`).join(' · ') : 'none';
}

function activeRunsFor(orchestrator, predicate) {
  const runs = [];
  for (const [runId, meta] of orchestrator.activeRuns?.entries?.() || []) {
    if (predicate(meta)) runs.push({ runId, ...meta, controller: undefined, child: undefined });
  }
  return runs;
}

function inspectAgent(orchestrator, agent, sessionId) {
  const agents = orchestrator.listAgents();
  const cfg = agent.config || {};
  const lines = [`**Inspect agent: ${agent.name}** (\`@${agent.id}\`)`];
  lines.push(`- Type: ${agent.type === 'clone' ? `shadow clone of \`@${agent.parent_id}\`` : 'original'}`);
  lines.push(`- Status: \`${agent.status}\` · auth: \`${agent.auth_status || 'unknown'}\` · model: \`${agent.model || 'CLI default'}\``);
  lines.push(`- CLI: \`${agent.cli_command}\`${cfg.version ? ` · version \`${short(String(cfg.version), 40)}\`` : ''}${cfg.detectedPath ? ` · path \`${cfg.detectedPath}\`` : ' · not detected on PATH'}`);
  if (agent.provider) lines.push(`- Provider: ${agent.provider}`);
  if (Array.isArray(agent.capabilities) && agent.capabilities.length) {
    lines.push(`- Capabilities: ${agent.capabilities.join(', ')}`);
  }
  const skills = Array.isArray(agent.skills) ? agent.skills : [];
  lines.push(`- Skills: ${skills.length ? skills.map(sk => sk.name).join(', ') : 'none'}`);
  if (agent.type === 'clone') {
    const parent = agents.find(a => a.id === agent.parent_id);
    if (!parent) {
      lines.push(`- Inherits: parent \`@${agent.parent_id}\` no longer exists`);
    } else {
      const drift = [];
      if ((agent.model ?? null) !== (parent.model ?? null)) drift.push(`model \`${agent.model || 'CLI default'}\` vs parent \`${parent.model || 'CLI default'}\``);
      if (agent.cli_command !== parent.cli_command) drift.push(`CLI \`${agent.cli_command}\` vs parent \`${parent.cli_command}\``);
      if ((agent.auth_status || 'unknown') !== (parent.auth_status || 'unknown')) drift.push(`auth \`${agent.auth_status || 'unknown'}\` vs parent \`${parent.auth_status || 'unknown'}\``);
      lines.push(`- Inherits from \`@${parent.id}\`: CLI, skills (${skills.length}), Shared Brain and team context · ${drift.length ? `drift: ${drift.join('; ')}` : 'in sync with parent'}`);
    }
  }
  if (agent.type === 'original') {
    const clones = agents.filter(a => a.parent_id === agent.id);
    lines.push(`- Clones: ${clones.length ? clones.map(c => `\`@${c.id}\` (${c.status})`).join(', ') : 'none'}`);
  }
  const live = activeRunsFor(orchestrator, meta => meta.agentId === agent.id);
  lines.push(`- Active runs: ${live.length ? live.map(r => `\`${r.runId}\`${r.sessionId ? ` in \`${r.sessionId}\`` : ''}`).join(', ') : 'none'}`);
  if (sessionId) {
    const runs = orchestrator.store.listRunsForSession(sessionId).filter(r => r.agent_id === agent.id);
    lines.push(`- Runs in this session: ${runs.length ? formatCounts(countBy(runs, 'status')) : 'none'}`);
  }
  if (agent.last_seen_at) lines.push(`- Last seen: ${agent.last_seen_at}`);
  return { lines, data: { target: 'agent', agent, activeRuns: live } };
}

function inspectSession(orchestrator, sessionId) {
  const s = orchestrator.store.getSession(sessionId);
  if (!s) return null;
  const steps = Array.isArray(s.plan?.steps) ? s.plan.steps : [];
  const done = steps.filter(st => STEP_DONE.includes(st.status)).length;
  const usage = orchestrator.getSessionContextUsage(sessionId);
  const msgs = orchestrator.store.listCollabMessages({ session_id: sessionId, limit: 5000 });
  const runs = orchestrator.store.listRunsForSession(sessionId);
  const changes = orchestrator.store.listWorkspaceChanges({ session_id: sessionId });
  const live = activeRunsFor(orchestrator, meta => meta.sessionId === sessionId);

  const lines = [`**Inspect session: ${short(s.title || s.objective, 80)}** (\`${s.id}\`)`];
  lines.push(`- Status: \`${s.status}\`${s.paused ? ' (paused)' : ''} · mode: \`${s.mode}\``);
  lines.push(`- Objective: ${short(s.objective, 160)}`);
  lines.push(`- Workspace: \`${s.workspace || orchestrator.getSettings().workspaceRoot || 'default'}\``);
  const participants = Array.isArray(s.participants) ? s.participants : [];
  lines.push(`- Participants: ${participants.length ? participants.map(pt => `\`@${typeof pt === 'string' ? pt : pt.id}\``).join(', ') : 'none'}`);
  lines.push(`- Plan: ${done}/${steps.length} steps done${steps.length ? ` (${formatCounts(countBy(steps, 'status'))})` : ''}`);
  const MAX_STEPS = 12;
  for (const st of steps.slice(0, MAX_STEPS)) {
    const pct = Number.isFinite(st.progress) && st.progress > 0 && st.status !== 'completed' ? ` ${Math.round(st.progress)}%` : '';
    lines.push(`  - \`${st.status}\`${pct} ${short(st.title || st.kind || st.id, 70)}${st.agentId ? ` → \`@${st.agentId}\`` : ''}`);
  }
  if (steps.length > MAX_STEPS) lines.push(`  - …and ${steps.length - MAX_STEPS} more`);
  lines.push(`- Runs: ${runs.length ? formatCounts(countBy(runs, 'status')) : 'none'}${live.length ? ` · ${live.length} running now` : ''}`);
  lines.push(`- Messages: ${msgs.length}${msgs.length ? ` (${formatCounts(countBy(msgs, 'kind'))})` : ''}`);
  lines.push(`- Context: **${usage.tokens.toLocaleString()} / ${usage.limit.toLocaleString()} tokens** (${usage.percent}%)`);
  lines.push(`- File changes: ${changes.length}`);
  if (s.error_text) lines.push(`- Error: ${short(s.error_text, 160)}`);
  lines.push(`- Created ${s.created_at} · updated ${s.updated_at}`);
  return {
    lines,
    data: {
      target: 'session',
      sessionId,
      status: s.status,
      steps: { total: steps.length, done, byStatus: countBy(steps, 'status') },
      runs: { total: runs.length, byStatus: countBy(runs, 'status'), active: live.length },
      messages: { total: msgs.length, byKind: countBy(msgs, 'kind') },
      context: usage,
      fileChanges: changes.length,
    },
  };
}

function inspectFleet(orchestrator) {
  const agents = orchestrator.listAgents();
  const originals = agents.filter(a => a.type === 'original');
  const clones = agents.filter(a => a.type === 'clone');
  const live = activeRunsFor(orchestrator, () => true);
  const lines = ['**Inspect fleet**'];
  lines.push(`- Agents: ${originals.length} original · ${clones.length} clone(s) · status ${formatCounts(countBy(agents, 'status'))}`);
  for (const a of originals) {
    const n = clones.filter(c => c.parent_id === a.id).length;
    lines.push(`  - **${a.name}** (\`@${a.id}\`): \`${a.status}\` · auth \`${a.auth_status || 'unknown'}\`${n ? ` · ${n} clone(s)` : ''}`);
  }
  lines.push(`- Active runs: ${live.length}`);
  lines.push('- Tip: `/inspect @claude` for one agent, `/inspect session` for the open session.');
  return { lines, data: { target: 'fleet', agents: agents.length, activeRuns: live.length } };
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

  if (name === 'inspect') {
    const token = argsText.split(/\s+/)[0] || '';
    const lowered = token.toLowerCase();
    if (lowered === 'fleet' || lowered === 'agents' || (!token && !sessionId)) {
      const out = inspectFleet(orchestrator);
      return reply(true, out.lines.join('\n'), out.data);
    }
    if (!token || lowered === 'session') {
      if (!sessionId) return reply(false, 'No active session to inspect. Try `/inspect @agent` or `/inspect fleet`.');
      const out = inspectSession(orchestrator, sessionId);
      if (!out) return reply(false, `Session not found: \`${sessionId}\`.`);
      return reply(true, out.lines.join('\n'), out.data);
    }
    const targetId = resolveAgentId(token, agents);
    if (!targetId) return reply(false, `Nothing to inspect for \`${token}\`. Use \`@agent\`, \`session\` or \`fleet\`.`);
    const out = inspectAgent(orchestrator, orchestrator.registry.get(targetId), sessionId);
    return reply(true, out.lines.join('\n'), out.data);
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

  if (name === 'usage') {
    const token = argsText.split(/\s+/)[0] || '';
    const lowered = token.toLowerCase();
    let scope = 'overview';
    let targetId = null;

    if (!token) {
      scope = 'overview';
    } else if (['session', 'today', '24h', 'all', 'total', 'cli'].includes(lowered)) {
      scope = lowered === '24h' ? 'today' : lowered === 'total' ? 'all' : lowered;
    } else {
      targetId = resolveAgentId(token, agents);
      if (!targetId) {
        return reply(false, `Unknown \`/usage\` target \`${token}\`. Use \`session\`, \`today\`, \`all\`, \`cli\`, or \`@agent\`.`);
      }
      scope = 'agent';
    }

    const report = await buildUsageReport(orchestrator, { sessionId, scope, agentId: targetId });
    return reply(true, report.message, report.data);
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

  if (name === 'login') {
    if (!argsText) return reply(false, 'Usage: `/login <codex|claude|agy|opencode|clixad>`');
    const originals = agents.filter(a => a.type === 'original');
    const targetId = resolveAgentId(argsText.split(/\s+/)[0], originals);
    if (!targetId) return reply(false, `Agent not found: \`${argsText}\`.`);
    const { agent, login } = await orchestrator.registry.loginAgent(targetId, {
      cwd: orchestrator.getSettings().workspaceRoot,
    });
    if (!login.ok) return reply(false, `Could not start OAuth login for **${agent.name}**: ${login.error}`);
    const urlLine = login.authUrl ? `\nOpen OAuth URL: ${login.authUrl}` : '';
    return reply(true, `Started OAuth login for **${agent.name}** (\`${login.command}\`). Complete sign-in in your browser, then click **Re-detect**.${urlLine}`, { agent, login });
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
    // Shadow clones follow their parent's model unless they were given their own override.
    const followers = existing.type === 'original'
      ? agents.filter(a => a.parent_id === targetId && (a.model ?? null) === (existing.model ?? null))
      : [];
    for (const clone of followers) {
      orchestrator.store.updateAgentStatus(clone.id, clone.status, { model: nextModel });
      orchestrator.audit('user', 'agent.updated', 'agent', clone.id, { model: nextModel, via: '/model', inheritedFrom: targetId });
    }
    const cloneNote = followers.length ? ` (and ${followers.length} clone(s): ${followers.map(c => `\`@${c.id}\``).join(', ')})` : '';
    return reply(true, `Updated **${existing.name}** model to \`${nextModel || 'CLI default'}\`${cloneNote}.`, {
      agent: orchestrator.registry.get(targetId),
      clones: followers.map(c => orchestrator.registry.get(c.id)),
    });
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

  if (name === 'theme') {
    const tokens = argsText.toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) {
      return reply(true, [
        '**Theme & Diff Code Switcher**',
        `- UI themes: ${UI_THEMES.map(t => `\`${t}\``).join(', ')}`,
        `- Diff code styles: ${DIFF_THEMES.map(d => `\`${d}\``).join(', ')}`,
        '- Examples: `/theme light`, `/theme carbon`, `/theme diff colorblind`, `/theme midnight high-contrast`',
      ].join('\n'), { uiThemes: UI_THEMES, diffThemes: DIFF_THEMES });
    }

    let ui = null;
    let diff = null;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === 'diff' && tokens[i + 1]) {
        const next = tokens[++i];
        if (!DIFF_THEMES.includes(next)) {
          return reply(false, `Unknown diff style \`${next}\`. Choose: ${DIFF_THEMES.map(d => `\`${d}\``).join(', ')}.`);
        }
        diff = next;
      } else if (UI_THEMES.includes(t)) {
        ui = t;
      } else if (DIFF_THEMES.includes(t)) {
        diff = t;
      } else {
        return reply(false, `Unknown theme option \`${t}\`. UI: ${UI_THEMES.join(', ')} | Diff: ${DIFF_THEMES.join(', ')}.`);
      }
    }

    const changed = [];
    if (ui) changed.push(`UI theme → \`${ui}\``);
    if (diff) changed.push(`Diff code → \`${diff}\``);
    return reply(true, `Switched ${changed.join(' · ')}.`, { theme: { ui, diff } });
  }

  if (name === 'mcp') {
    const mcp = orchestrator.mcpManager;
    if (!mcp) return reply(false, 'MCP manager is not initialized.');
    const parts = argsText.split(/\s+/).filter(Boolean);
    if (parts[0]?.toLowerCase() === 'connect' && parts[1]) {
      const res = await mcp.connect(parts[1]);
      if (!res.ok) return reply(false, `MCP \`${parts[1]}\` failed: ${res.error}`);
      const toolNames = res.tools.slice(0, 8).map(t => `\`${t.name}\``).join(', ');
      return reply(true, `Connected MCP **${res.server.name}** (${res.tools.length} tool(s), ${res.latencyMs}ms)${toolNames ? `: ${toolNames}` : ''}.`, res);
    }
    const list = mcp.list();
    if (!list.length) return reply(true, 'No MCP servers configured yet. Add one in **Settings → MCP Servers**.', { servers: [] });
    const lines = ['**MCP Servers**'];
    for (const s of list) {
      lines.push(`- **${s.name}** (\`${s.id}\`, ${s.transport}): \`${s.status}\` · ${(s.tools || []).length} tool(s)`);
    }
    lines.push('- Run `/mcp connect <id>` to probe and refresh tools.');
    return reply(true, lines.join('\n'), { servers: list });
  }

  return reply(false, `Unknown command \`/${name}\`. Type \`/help\` to see available control commands.`);
}
