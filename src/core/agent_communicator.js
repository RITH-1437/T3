import { short } from './utils.js';

export const CONCISE_REPLY_RULE = [
  'Response Style (strict — minimize output tokens):',
  '- Be direct, clear, and brief (target <= 120 words unless code/diffs are strictly required).',
  '- Use crisp bullet points. No greetings, no repeating the prompt, no filler or redundant recaps.',
  '- State only concrete answers, changes made, exact file paths, or verification results.',
].join('\n');

/** Strip ANSI noise, Clixad credit footers, excessive blank lines, and empty filler openers from CLI agent output. */
export function cleanAgentReply(text) {
  if (!text) return '';
  let s = String(text)
    // Strip ANSI escape sequences if any CLI ignored NO_COLOR
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    // Strip Clixad trailing credit/step banner
    .replace(/\n?\s*\[(?:free|paid)[^\]]*credits[^\]]*step\(s\)\]\s*$/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Drop purely conversational filler opener lines when real content follows
  const lines = s.split('\n');
  if (lines.length > 1 && /^(sure[!.,]?|certainly[!.,]?|of course[!.,]?|great question[!.,]?|happy to help[!.,]?|here(?:'s| is) (?:the|a|your) (?:summary|answer|response|result)[:!]?)$/i.test(lines[0].trim())) {
    s = lines.slice(1).join('\n').trim();
  }
  return s;
}

const DIRECTIVE_LINE = /^\s*\[(?:FINDING(?:\s*:\s*[a-zA-Z0-9_-]+)?|QUESTION\s+@[a-zA-Z0-9_-]+|DELEGATE\s+@[a-zA-Z0-9_-]+|DECISION|MEMORY(?:\s*:\s*[a-zA-Z0-9_-]+)?)\]\s*\S/i;

/** Remove directive lines from a reply; they are posted to the chat as separate messages. */
export function stripDirectiveLines(text) {
  return String(text || '').split(/\r?\n/).filter(l => !DIRECTIVE_LINE.test(l)).join('\n');
}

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
  const normalized = token === 'gemini' ? 'agy' : token;
  const exact = agents.find(a => a.id.toLowerCase() === normalized || a.name.toLowerCase().replace(/\s+/g, '') === normalized);
  if (exact) return { targetId: exact.id, body: body || text };
  const partial = agents.find(a => a.id.toLowerCase().startsWith(normalized) || a.name.toLowerCase().startsWith(normalized));
  if (partial) return { targetId: partial.id, body: body || text };
  return { targetId: null, body: String(text || '').trim() };
}

/**
 * Build a rich prompt for a CLI agent participating in a T3 Live Multi-Agent Collaboration Session.
 */
/**
 * Tell a shadow clone who it is, so it works its own slice instead of redoing siblings' work
 * or handing the task back to its (busy) parent.
 */
export function cloneIdentityText(agent, teamRoster = []) {
  const parent = agent.parent_id;
  const siblings = teamRoster
    .filter(a => a.id !== agent.id && (a.id === parent || a.parent_id === parent))
    .map(a => `@${a.id}`);
  return [
    `You are a shadow clone of @${parent}: same CLI, skills and Shared Second Brain, but an independent worker.`,
    '- Do only the step assigned to you below; do not redo work assigned to other agents.',
    siblings.length ? `- Your parent and sibling clones on this team: ${siblings.join(', ')}. Coordinate with them instead of duplicating their work.` : null,
    `- Do not delegate your step back to @${parent}; if you are blocked, say exactly what is missing.`,
  ].filter(Boolean).join('\n');
}

export function buildCollaborationPrompt({
  agent,
  objective,
  phase,
  role,
  stepPrompt,
  teamRoster = [],
  sharedMemories = [],
  archivedContext = [],
  agentSkillsText = '',
  mcpSummary = '',
  recentMessages = [],
  dependencyOutputs = [],
  humanRedirects = [],
  workspace,
  isolated = false,
}) {
  const parts = [];
  parts.push(`You are ${agent.name} (${agent.id}), collaborating live under CEO T3 in a multi-agent engineering workspace.`);
  if (agent.type === 'clone' && agent.parent_id) {
    parts.push(cloneIdentityText(agent, teamRoster));
  }
  parts.push(`Phase: ${phase || 'execute'} | Role: ${role || 'contributor'}`);
  parts.push(`Workspace: ${workspace || process.cwd()}${isolated ? ' (isolated git worktree)' : ''}`);
  parts.push(`Objective: ${objective}`);

  if (teamRoster.length) {
    parts.push('');
    parts.push(`Active Team: ${teamRoster.map(a => `@${a.id} (${a.name}, ${a.capabilities?.slice(0, 3).join('/') || 'agent'})`).join(', ')}`);
  }

  if (agentSkillsText) {
    parts.push('');
    parts.push(agentSkillsText);
  }

  if (mcpSummary) {
    parts.push('');
    parts.push(mcpSummary);
  }

  if (sharedMemories.length) {
    parts.push('');
    parts.push('Shared Second Brain (relevant prior knowledge):');
    for (const m of sharedMemories.slice(0, 4)) {
      parts.push(`- [${m.category}] ${m.title}: ${short(m.content, 220)}`);
    }
  }

  if (archivedContext.length) {
    parts.push('');
    parts.push('Prior Archived Context (imported to Archive Port — remember what the user wanted previously):');
    for (const arch of archivedContext.slice(-2)) {
      parts.push(`--- Archive ${arch.id} (${arch.token_count || 0} tokens cleared) ---`);
      parts.push(short(arch.continuity_summary || '', 1200));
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
    for (const msg of recentMessages.slice(-6)) {
      const from = msg.from_agent_id || 'system';
      const to = msg.to_agent_id ? ` -> ${msg.to_agent_id}` : '';
      parts.push(`- [${msg.kind}] ${from}${to}: ${short(msg.content, 200)}`);
    }
  }

  if (dependencyOutputs.length) {
    parts.push('');
    parts.push('Upstream Peer Work & Findings:');
    for (const dep of dependencyOutputs) {
      parts.push(`--- ${dep.label} (${dep.agentName || dep.agentId}) [${dep.ok ? 'OK' : 'FAILED'}] ---`);
      parts.push(short(dep.output || dep.error || '(no output)', 1800));
    }
  }

  parts.push('');
  parts.push(phase === 'chat' ? 'User Message:' : 'Your Current Assignment:');
  parts.push(stepPrompt || objective);

  parts.push('');
  parts.push(CONCISE_REPLY_RULE);
  if (phase === 'chat') {
    parts.push('- Answer the user message directly. Do NOT inspect git status, scan files, or edit code unless the user explicitly asks.');
  } else {
    parts.push('- Optional single-line tags when relevant: [FINDING: <cat>] | [QUESTION @<agent>] | [DELEGATE @<agent>] | [DECISION] | [MEMORY: <cat>] title :: body | [TEST: PASS|FAIL]');
  }

  return parts.join('\n');
}
