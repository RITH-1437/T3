import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { estimateTokens } from './context_manager.js';
import { short } from './utils.js';

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  return num.toLocaleString();
}

function progressBar(percent, width = 12) {
  const pct = Math.max(0, Math.min(100, Number(percent) || 0));
  const filled = Math.round((pct / 100) * width);
  return `[${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}] ${pct}%`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function aggregateRuns(runs = []) {
  const byAgent = new Map();
  let totalRuns = 0;
  let completed = 0;
  let failed = 0;
  let running = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let totalDurationMs = 0;
  let timedRuns = 0;

  for (const r of runs) {
    totalRuns++;
    if (r.status === 'completed') completed++;
    else if (r.status === 'failed' || r.status === 'cancelled') failed++;
    else if (r.status === 'running' || r.status === 'queued') running++;

    const inTok = estimateTokens(r.prompt || '');
    const outTok = estimateTokens(r.output_text || '');
    inputTokens += inTok;
    outputTokens += outTok;

    let dur = 0;
    if (r.started_at && r.finished_at) {
      const ms = Date.parse(r.finished_at) - Date.parse(r.started_at);
      if (Number.isFinite(ms) && ms > 0) {
        dur = ms;
        totalDurationMs += ms;
        timedRuns++;
      }
    }

    const aid = r.agent_id || 'unknown';
    if (!byAgent.has(aid)) {
      byAgent.set(aid, {
        agentId: aid,
        runs: 0,
        completed: 0,
        failed: 0,
        running: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        timedRuns: 0,
      });
    }
    const row = byAgent.get(aid);
    row.runs++;
    if (r.status === 'completed') row.completed++;
    else if (r.status === 'failed' || r.status === 'cancelled') row.failed++;
    else if (r.status === 'running' || r.status === 'queued') row.running++;
    row.inputTokens += inTok;
    row.outputTokens += outTok;
    row.totalTokens += inTok + outTok;
    if (dur > 0) {
      row.durationMs += dur;
      row.timedRuns++;
    }
  }

  const agents = [...byAgent.values()]
    .map(a => ({
      ...a,
      avgDurationMs: a.timedRuns ? Math.round(a.durationMs / a.timedRuns) : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.runs - a.runs);

  return {
    totalRuns,
    completed,
    failed,
    running,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    avgDurationMs: timedRuns ? Math.round(totalDurationMs / timedRuns) : 0,
    agents,
  };
}

/** Read non-sensitive local CLI usage caches (never touches credentials/tokens). */
export function readLocalCliUsage({ includeOpenCodeCli = false } = {}) {
  const home = os.homedir();
  const out = {};

  // 1. Claude Code stats-cache.json
  try {
    const p = path.join(home, '.claude', 'stats-cache.json');
    if (fs.existsSync(p)) {
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const days = Array.isArray(data.dailyActivity) ? data.dailyActivity : [];
      const totalMessages = days.reduce((s, d) => s + (Number(d.messageCount) || 0), 0);
      const totalSessions = days.reduce((s, d) => s + (Number(d.sessionCount) || 0), 0);
      const totalTools = days.reduce((s, d) => s + (Number(d.toolCallCount) || 0), 0);
      const latest = days.length ? days[days.length - 1] : null;
      out.claude = {
        available: true,
        lastComputedDate: data.lastComputedDate || latest?.date || null,
        totalSessions: data.totalSessions ?? totalSessions,
        totalMessages: data.totalMessages ?? totalMessages,
        totalToolCalls: totalTools,
        activeDays: days.length,
      };
    }
  } catch {}

  // 2. Codex local session index count
  try {
    const idxPath = path.join(home, '.codex', 'session_index.jsonl');
    if (fs.existsSync(idxPath)) {
      const lines = fs.readFileSync(idxPath, 'utf8').split(/\r?\n/).filter(Boolean);
      out.codex = {
        available: true,
        localSessions: lines.length,
      };
    }
  } catch {}

  // 3. OpenCode local stats (only runs CLI when explicitly asked via /usage cli or /usage @opencode)
  if (includeOpenCodeCli) {
    try {
      const r = spawnSync('opencode', ['stats', '--days', '7'], {
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        shell: process.platform === 'win32',
      });
      if (r.status === 0 && r.stdout) {
        const clean = String(r.stdout).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '').trim();
        out.opencode = {
          available: true,
          summary: short(clean.replace(/\r?\n+/g, ' · '), 240),
        };
      }
    } catch {}
  } else {
    try {
      const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
      if (fs.existsSync(dbPath)) {
        const stat = fs.statSync(dbPath);
        out.opencode = {
          available: true,
          dbSizeMB: Math.round((stat.size / (1024 * 1024)) * 10) / 10,
        };
      }
    } catch {}
  }

  return out;
}

/**
 * Build a complete T3 + local CLI usage report for `/usage` and `GET /api/usage`.
 */
export async function buildUsageReport(orchestrator, { sessionId = null, scope = 'overview', agentId = null } = {}) {
  const agents = orchestrator.listAgents();
  const agentName = (id) => agents.find(a => a.id === id)?.name || `@${id}`;

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const context = sessionId ? orchestrator.getSessionContextUsage(sessionId) : null;
  let archiveCount = 0;
  if (sessionId) {
    try {
      const archives = await orchestrator.listSessionArchives(sessionId);
      archiveCount = Array.isArray(archives) ? archives.length : 0;
    } catch {}
  }

  const sessionRuns = sessionId
    ? orchestrator.store.listRunsForSession(sessionId).filter(r => !agentId || r.agent_id === agentId)
    : [];
  const todayRuns = orchestrator.store.listAllRuns({ sinceIso: since24h, agentId, limit: 2000 });
  const allRuns = orchestrator.store.listAllRuns({ agentId, limit: 5000 });

  const sessionAgg = aggregateRuns(sessionRuns);
  const todayAgg = aggregateRuns(todayRuns);
  const allAgg = aggregateRuns(allRuns);
  const dbStats = orchestrator.store.stats();
  const cliStats = readLocalCliUsage({
    includeOpenCodeCli: scope === 'cli' || agentId === 'opencode',
  });

  const lines = [];

  if (agentId) {
    const a = agents.find(x => x.id === agentId);
    lines.push(`**Usage · ${a?.name || agentId}** (\`@${agentId}\`)`);
    lines.push(`- Status: \`${a?.status || 'unknown'}\` · auth: \`${a?.auth_status || 'unknown'}\` · model: \`${a?.model || 'CLI default'}\``);
    if (sessionId) {
      lines.push(`- This session: **${sessionAgg.totalRuns}** run(s) (${sessionAgg.completed} ok, ${sessionAgg.failed} fail) · ~**${formatTokens(sessionAgg.totalTokens)} tok** (in ${formatTokens(sessionAgg.inputTokens)} / out ${formatTokens(sessionAgg.outputTokens)}) · avg ${formatDuration(sessionAgg.avgDurationMs)}`);
    }
    lines.push(`- Last 24h: **${todayAgg.totalRuns}** run(s) · ~**${formatTokens(todayAgg.totalTokens)} tok**`);
    lines.push(`- All-time in T3: **${allAgg.totalRuns}** run(s) (${allAgg.completed} ok, ${allAgg.failed} fail) · ~**${formatTokens(allAgg.totalTokens)} tok** · avg ${formatDuration(allAgg.avgDurationMs)}`);

    if (agentId === 'claude' && cliStats.claude?.available) {
      const c = cliStats.claude;
      lines.push(`- Local Claude CLI cache: **${c.totalSessions}** session(s) · **${c.totalMessages.toLocaleString()}** msg(s) · **${c.totalToolCalls.toLocaleString()}** tool calls (through ${c.lastComputedDate || 'recent'})`);
    } else if (agentId === 'codex' && cliStats.codex?.available) {
      lines.push(`- Local Codex CLI history: **${cliStats.codex.localSessions}** session(s) indexed`);
    } else if (agentId === 'opencode' && cliStats.opencode?.summary) {
      lines.push(`- Local OpenCode CLI (7d): ${cliStats.opencode.summary}`);
    }
  } else if (scope === 'cli') {
    lines.push('**Local CLI Usage Cache**');
    if (cliStats.claude?.available) {
      const c = cliStats.claude;
      lines.push(`- **Claude Code**: ${c.totalSessions} session(s) · ${c.totalMessages.toLocaleString()} msg(s) · ${c.totalToolCalls.toLocaleString()} tool calls (${c.activeDays} active days)`);
    } else {
      lines.push('- **Claude Code**: no local `stats-cache.json` found');
    }
    if (cliStats.codex?.available) {
      lines.push(`- **Codex**: ${cliStats.codex.localSessions} local CLI session(s)`);
    } else {
      lines.push('- **Codex**: no local session index found');
    }
    if (cliStats.opencode?.summary) {
      lines.push(`- **OpenCode (7d)**: ${cliStats.opencode.summary}`);
    } else if (cliStats.opencode?.available) {
      lines.push(`- **OpenCode**: local DB present (${cliStats.opencode.dbSizeMB} MB)`);
    }
    lines.push('- **T3 Recorded Runs (all-time)**: ' + `${allAgg.totalRuns} run(s) · ~${formatTokens(allAgg.totalTokens)} tok`);
  } else {
    const titleScope = scope === 'today' ? 'Last 24h' : scope === 'all' ? 'All-Time' : scope === 'session' ? 'Active Session' : 'Overview';
    lines.push(`**T3 Usage · ${titleScope}**`);

    if (context) {
      const archNote = archiveCount ? ` · ${archiveCount} archive(s) on port 7434` : '';
      lines.push(`- Context window: \`${progressBar(context.percent)}\` **${formatTokens(context.tokens)} / ${formatTokens(context.limit)} tok** (${context.messageCount} msg${archNote})`);
    } else {
      lines.push('- Context window: no active session open');
    }

    const activeAgg = scope === 'today' ? todayAgg : scope === 'all' ? allAgg : (sessionId && sessionAgg.totalRuns > 0 ? sessionAgg : allAgg);
    const aggLabel = scope === 'today' ? 'Last 24h runs' : scope === 'all' ? 'All-time runs' : (sessionId && sessionAgg.totalRuns > 0 ? 'Session runs' : 'All-time runs');

    lines.push(`- ${aggLabel}: **${activeAgg.totalRuns}** (${activeAgg.completed} ok, ${activeAgg.failed} fail${activeAgg.running ? `, ${activeAgg.running} live` : ''}) · ~**${formatTokens(activeAgg.totalTokens)} tok** (in ${formatTokens(activeAgg.inputTokens)} / out ${formatTokens(activeAgg.outputTokens)}) · avg ${formatDuration(activeAgg.avgDurationMs)}`);

    if (activeAgg.agents.length) {
      lines.push('- By agent:');
      for (const row of activeAgg.agents.slice(0, 6)) {
        lines.push(`  - **${agentName(row.agentId)}** (\`@${row.agentId}\`): ${row.runs} run(s) · ~**${formatTokens(row.totalTokens)} tok** (in ${formatTokens(row.inputTokens)} / out ${formatTokens(row.outputTokens)}) · avg ${formatDuration(row.avgDurationMs)}`);
      }
    }

    if (scope === 'overview') {
      lines.push(`- Totals: ${dbStats.sessions} session(s) · ${allAgg.totalRuns} total run(s) (~${formatTokens(allAgg.totalTokens)} tok) · ${dbStats.memories} Shared Brain memories`);
    }
    lines.push('- Tip: `/usage today`, `/usage all`, `/usage cli`, or `/usage @claude` for agent details.');
  }

  return {
    message: lines.join('\n'),
    data: {
      scope,
      agentId,
      sessionId,
      context,
      archiveCount,
      session: sessionAgg,
      today: todayAgg,
      allTime: allAgg,
      dbStats,
      cliStats,
    },
  };
}
