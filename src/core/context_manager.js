import { short } from './utils.js';

export const DEFAULT_CONTEXT_TOKEN_LIMIT = 100_000;

/** Fast, dependency-free token estimator (~4 characters per token for English/code). */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

export function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(m.content) + 12; // ~12 tokens overhead per message header
  }
  return total;
}

/**
 * Distill a session's messages into a concise Continuity Brief so agents remember
 * what the user wanted, decisions made, key findings, and latest progress after
 * the 100k-token context is cleared and imported into the Archive Port.
 */
export function buildContinuitySummary({ session, messages = [], archiveId = null, archiveUrl = null }) {
  // Deduplicate mirrored team/agent channel copies so each message appears once
  const seen = new Set();
  const uniqueMsgs = [];
  for (const m of messages) {
    const sig = `${m.from_agent_id || ''}|${m.kind || ''}|${String(m.content || '').trim()}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    uniqueMsgs.push(m);
  }

  const lines = [];
  lines.push(`# Continuity Brief (Archived prior context${archiveId ? ` · ${archiveId}` : ''})`);
  if (session?.objective) lines.push(`Original Objective: ${session.objective}`);
  if (session?.workspace) lines.push(`Workspace: ${session.workspace}`);
  if (archiveUrl) lines.push(`Full Transcript Archive: ${archiveUrl}`);

  const userGoals = uniqueMsgs.filter(m => m.from_agent_id === 'user' || m.kind === 'control');
  if (userGoals.length) {
    lines.push('');
    lines.push('## What the User Requested / Directed Previously');
    for (const m of userGoals.slice(-10)) {
      lines.push(`- ${short(String(m.content || '').replace(/\s+/g, ' ').trim(), 280)}`);
    }
  }

  const decisions = uniqueMsgs.filter(m => ['decision', 'plan'].includes(m.kind));
  if (decisions.length) {
    lines.push('');
    lines.push('## Key Decisions & Plans');
    for (const m of decisions.slice(-8)) {
      lines.push(`- [${m.from_agent_id || 't3'}] ${short(String(m.content || '').replace(/\s+/g, ' ').trim(), 260)}`);
    }
  }

  const findings = uniqueMsgs.filter(m => ['finding', 'review', 'summary'].includes(m.kind));
  if (findings.length) {
    lines.push('');
    lines.push('## Key Findings & Verification Results');
    for (const m of findings.slice(-8)) {
      lines.push(`- [${m.from_agent_id || 'agent'}] ${short(String(m.content || '').replace(/\s+/g, ' ').trim(), 260)}`);
    }
  }

  const recentOutputs = uniqueMsgs.filter(m => !['system', 'control'].includes(m.kind)).slice(-4);
  if (recentOutputs.length) {
    lines.push('');
    lines.push('## Most Recent Context Before Rollover');
    for (const m of recentOutputs) {
      lines.push(`- [${m.kind}/${m.from_agent_id || 'agent'}] ${short(String(m.content || '').replace(/\s+/g, ' ').trim(), 220)}`);
    }
  }

  return lines.join('\n');
}

/**
 * Import cleared context to the dedicated Context Archive Port (with optional direct-store fallback).
 */
export async function importToArchivePort({ archiveBaseUrl, authToken, archiveStore, payload }) {
  if (archiveBaseUrl) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (authToken) headers['x-t3-token'] = authToken;
      const res = await fetch(`${archiveBaseUrl.replace(/\/$/, '')}/archive/import`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fall through to direct store fallback if available
    }
  }
  if (archiveStore) {
    const rec = archiveStore.importContext(payload);
    return { ok: true, ...rec, archiveUrl: archiveBaseUrl ? `${archiveBaseUrl.replace(/\/$/, '')}/archive/${encodeURIComponent(rec.id)}` : `archive://${rec.id}` };
  }
  return { ok: false, id: null, archiveUrl: null };
}

/**
 * Fetch prior archived Continuity Briefs for a session from the Context Archive Port.
 */
export async function fetchArchivedContinuity({ archiveBaseUrl, authToken, archiveStore, sessionId, limit = 3 }) {
  if (archiveBaseUrl) {
    try {
      const headers = {};
      if (authToken) headers['x-t3-token'] = authToken;
      const res = await fetch(`${archiveBaseUrl.replace(/\/$/, '')}/archive/sessions/${encodeURIComponent(sessionId)}`, {
        headers,
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const list = await res.json();
        if (Array.isArray(list)) return list.slice(-limit);
      }
    } catch {
      // Fall through to direct store fallback
    }
  }
  if (archiveStore) {
    return archiveStore.listForSession(sessionId, { limit, includeMessages: false });
  }
  return [];
}
