import { short } from './utils.js';

/**
 * Parse lightweight collaboration directives from real CLI agent output.
 * Supported tags (case-insensitive, one per line):
 *   [FINDING] text  or  [FINDING: security] text
 *   [QUESTION @claude] text
 *   [DELEGATE @codex] text
 *   [DECISION] text
 *   [MEMORY] title :: content  or  [MEMORY: codebase_understanding] title :: content
 *   [TEST: PASS] summary  or  [TEST: FAIL] summary
 */
export function parseAgentDirectives(outputText) {
  const lines = String(outputText || '').split(/\r?\n/);
  const findings = [];
  const questions = [];
  const delegations = [];
  const decisions = [];
  const memories = [];
  const testResults = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    let m;
    if ((m = line.match(/^\[FINDING(?:\s*:\s*([a-zA-Z0-9_-]+))?\]\s*(.+)$/i))) {
      findings.push({ category: (m[1] || 'discovery').toLowerCase(), content: m[2].trim() });
    } else if ((m = line.match(/^\[QUESTION\s+@([a-zA-Z0-9_-]+)\]\s*(.+)$/i))) {
      questions.push({ target: m[1].toLowerCase(), question: m[2].trim() });
    } else if ((m = line.match(/^\[DELEGATE\s+@([a-zA-Z0-9_-]+)\]\s*(.+)$/i))) {
      delegations.push({ target: m[1].toLowerCase(), subtask: m[2].trim() });
    } else if ((m = line.match(/^\[DECISION\]\s*(.+)$/i))) {
      decisions.push({ content: m[1].trim() });
    } else if ((m = line.match(/^\[MEMORY(?:\s*:\s*([a-zA-Z0-9_-]+))?\]\s*(.+)$/i))) {
      const cat = (m[1] || 'codebase_understanding').toLowerCase();
      const body = m[2].trim();
      const parts = body.split('::');
      if (parts.length >= 2) {
        memories.push({ category: cat, title: parts[0].trim(), content: parts.slice(1).join('::').trim() });
      } else {
        memories.push({ category: cat, title: short(body, 72), content: body });
      }
    } else if ((m = line.match(/^\[TEST\s*:\s*(PASS|FAIL|WARN)\]\s*(.+)$/i))) {
      testResults.push({ status: m[1].toUpperCase(), summary: m[2].trim() });
    }
  }

  return { findings, questions, delegations, decisions, memories, testResults };
}

/**
 * Resolve human @mentions like "@codex", "@claude-1", "@agy", "@t3" against known agents.
 */
export function resolveTargetMention(text, agents = []) {
  const m = String(text || '').trim().match(/^@([a-zA-Z0-9_-]+)\b\s*([\s\S]*)$/);
  if (!m) return { targetId: null, body: String(text || '').trim() };
  const token = m[1].toLowerCase();
  const body = (m[2] || '').trim();
  if (token === 't3' || token === 'ceo' || token === 'team' || token === 'all') {
    return { targetId: token === 'team' || token === 'all' ? 'team' : 't3', body: body || text };
  }
  const exact = agents.find(a => a.id.toLowerCase() === token || a.name.toLowerCase().replace(/\s+/g, '') === token);
  if (exact) return { targetId: exact.id, body: body || text };
  const partial = agents.find(a => a.id.toLowerCase().startsWith(token) || a.name.toLowerCase().startsWith(token));
  if (partial) return { targetId: partial.id, body: body || text };
  return { targetId: null, body: String(text || '').trim() };
}

/**
 * Build a rich prompt for a CLI agent participating in a T3 Live Multi-Agent Collaboration Session.
 */
export function buildCollaborationPrompt({
  agent,
  objective,
  phase,
  role,
  stepPrompt,
  teamRoster = [],
  sharedMemories = [],
  archivedContext = [],
  recentMessages = [],
  dependencyOutputs = [],
  humanRedirects = [],
  workspace,
  isolated = false,
}) {
  const parts = [];
  parts.push(`You are ${agent.name} (${agent.id}), collaborating live under CEO T3 in a multi-agent engineering workspace.`);
  parts.push(`Phase: ${phase || 'execute'} | Role: ${role || 'contributor'}`);
  parts.push(`Workspace: ${workspace || process.cwd()}${isolated ? ' (isolated git worktree)' : ''}`);
  parts.push(`Objective: ${objective}`);

  if (teamRoster.length) {
    parts.push('');
    parts.push(`Active Team: ${teamRoster.map(a => `@${a.id} (${a.name}, ${a.capabilities?.slice(0, 3).join('/') || 'agent'})`).join(', ')}`);
  }

  if (sharedMemories.length) {
    parts.push('');
    parts.push('Shared Second Brain (relevant prior knowledge):');
    for (const m of sharedMemories.slice(0, 6)) {
      parts.push(`- [${m.category}] ${m.title}: ${short(m.content, 360)}`);
    }
  }

  if (archivedContext.length) {
    parts.push('');
    parts.push('Prior Archived Context (imported to Archive Port after 100k-token rollover — remember what the user wanted previously):');
    for (const arch of archivedContext.slice(-3)) {
      parts.push(`--- Archive ${arch.id} (${arch.token_count || 0} tokens cleared) ---`);
      parts.push(short(arch.continuity_summary || '', 2400));
    }
  }

  if (humanRedirects.length) {
    parts.push('');
    parts.push('IMPORTANT Human Redirect Directives (follow these strictly):');
    for (const r of humanRedirects.slice(-4)) {
      parts.push(`- ${r}`);
    }
  }

  if (recentMessages.length) {
    parts.push('');
    parts.push('Recent Team Chat Context:');
    for (const msg of recentMessages.slice(-8)) {
      const from = msg.from_agent_id || 'system';
      const to = msg.to_agent_id ? ` -> ${msg.to_agent_id}` : '';
      parts.push(`- [${msg.kind}] ${from}${to}: ${short(msg.content, 320)}`);
    }
  }

  if (dependencyOutputs.length) {
    parts.push('');
    parts.push('Upstream Peer Work & Findings:');
    for (const dep of dependencyOutputs) {
      parts.push(`--- ${dep.label} (${dep.agentName || dep.agentId}) [${dep.ok ? 'OK' : 'FAILED'}] ---`);
      parts.push(short(dep.output || dep.error || '(no output)', 5000));
    }
  }

  parts.push('');
  parts.push('Your Current Assignment:');
  parts.push(stepPrompt || objective);

  parts.push('');
  parts.push('Collaboration Protocol:');
  parts.push('- Work concretely in the workspace. Be concise, accurate, and verify your changes.');
  parts.push('- You may emit optional single-line tags to collaborate live with teammates and Shared Brain:');
  parts.push('  [FINDING: <category>] <important discovery>');
  parts.push('  [QUESTION @<agent_id>] <specific question for a teammate>');
  parts.push('  [DELEGATE @<agent_id>] <specific bounded subtask>');
  parts.push('  [DECISION] <architectural or implementation decision>');
  parts.push('  [MEMORY: <category>] <title> :: <reusable knowledge>');
  parts.push('  [TEST: PASS|FAIL] <verification or test result>');

  return parts.join('\n');
}
