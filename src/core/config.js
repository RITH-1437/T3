export function createDefaultSettings(env = process.env) {
  return {
    port: Number(env.T3_PORT || 7433),
    host: env.T3_HOST || '127.0.0.1',
    dbPath: env.T3_DB_PATH || './data/t3.db',
    workspaceRoot: env.T3_WORKSPACE_ROOT || process.cwd(),
    requireCommandApproval: String(env.T3_REQUIRE_COMMAND_APPROVAL ?? 'true') !== 'false',
    maxClonesPerAgent: Number(env.T3_MAX_CLONES_PER_AGENT || 5),
    maxParallelTasks: Number(env.T3_MAX_PARALLEL_TASKS || 3),
    taskTimeoutMs: Number(env.T3_TASK_TIMEOUT_MS || 300000),
    logLevel: env.T3_LOG_LEVEL || 'info',
    // Let write-capable steps edit files (claude acceptEdits / codex workspace-write / agy accept-edits).
    agentWriteAccess: String(env.T3_AGENT_WRITE_ACCESS ?? 'true') !== 'false',
    // Full access: every step runs with no permission prompts or sandbox (Claude bypassPermissions,
    // Codex danger-full-access). Off by default.
    agentFullAccess: String(env.T3_AGENT_FULL_ACCESS ?? 'false') === 'true',
    // Required when listening on a non-loopback host. Open http://host:port/?token=<value> once to sign in.
    authToken: env.T3_AUTH_TOKEN || '',
    allowedHosts: String(env.T3_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean),
    logRetentionDays: Number(env.T3_LOG_RETENTION_DAYS || 14),
    // Auto-clear and import context to the dedicated Context Archive Port when a session reaches this token limit.
    contextTokenLimit: Number(env.T3_CONTEXT_TOKEN_LIMIT || 400000),
    archivePort: Number(env.T3_ARCHIVE_PORT || (Number(env.T3_PORT || 7433) + 1)),
    archiveDbPath: env.T3_ARCHIVE_DB_PATH || './data/t3-context-archive.db',
  };
}

export const AGENT_DEFINITIONS = [
  {
    id: 'codex',
    name: 'Codex',
    provider: 'OpenAI Codex CLI',
    cliCommand: 'codex',
    capabilities: ['code', 'refactor', 'review', 'tests', 'explain'],
    color: '#10a37f',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    provider: 'Anthropic Claude Code CLI',
    cliCommand: 'claude',
    capabilities: ['code', 'analysis', 'docs', 'review', 'planning'],
    color: '#d97757',
  },
  {
    id: 'agy',
    name: 'Antigravity',
    provider: 'Google Antigravity CLI',
    cliCommand: 'agy',
    capabilities: ['code', 'research', 'app-dev', 'terminal', 'browser'],
    color: '#4285f4',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    provider: 'Google Gemini (CLI / API)',
    cliCommand: 'gemini',
    capabilities: ['code', 'research', 'analysis', 'docs', 'planning'],
    color: '#1a73e8',
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    provider: 'OpenCode CLI',
    cliCommand: 'opencode',
    capabilities: ['code', 'refactor', 'review', 'tests', 'terminal'],
    color: '#16a34a',
  },
  {
    id: 'clixad',
    name: 'Clixad Free',
    provider: 'Clixad Free CLI',
    cliCommand: 'clixad',
    capabilities: ['code', 'explain', 'review', 'research', 'free'],
    color: '#a855f7',
  },
];
