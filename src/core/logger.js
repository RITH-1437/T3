import { redactSecrets, short } from './utils.js';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const RANK = { debug: 10, info: 20, warn: 30, error: 40 };

export function normalizeLogLevel(level, fallback = 'info') {
  const value = String(level ?? '').trim().toLowerCase();
  return LOG_LEVELS.includes(value) ? value : fallback;
}

/** Never put tokens/keys from a URL or agent output into the debug console. */
function safeMeta(meta) {
  const out = {};
  for (const [key, value] of Object.entries(meta).slice(0, 20)) {
    out[String(key).slice(0, 80)] = safeLogText(value, 300);
  }
  return out;
}

export function safeLogText(value, max = 600) {
  if (value === null || value === undefined) return '';
  let text = value;
  if (typeof text === 'object') {
    try { text = JSON.stringify(text); } catch { text = String(text); }
  }
  text = redactSecrets(String(text))
    .replace(/\b(token|password|secret|api[_-]?key|authorization)\s*[=:]\s*([^\s,;&"']+)/gi, '$1=***REDACTED***')
    .replace(/\b(bearer\s+)[a-z0-9._-]+/gi, '$1***REDACTED***');
  return short(text, max);
}

/** In-memory ring buffer behind the Settings debug console. No secrets, no persistence. */
export class DebugLogger {
  constructor(level = 'info', capacity = 500) {
    this.level = normalizeLogLevel(level);
    this.capacity = Math.max(10, Math.min(2000, Number(capacity) || 500));
    this.entries = [];
  }

  setLevel(level) {
    this.level = normalizeLogLevel(level, this.level);
    return this.level;
  }

  getLevel() { return this.level; }

  matches(level) {
    return (RANK[normalizeLogLevel(level, 'debug')] || RANK.debug) >= RANK[this.level];
  }

  log(level, message, meta) {
    const lvl = normalizeLogLevel(level, 'info');
    if (!this.matches(lvl)) return null;
    const entry = {
      ts: new Date().toISOString(),
      level: lvl,
      message: safeLogText(message, 300),
      meta: meta === undefined || meta === null ? null : (typeof meta === 'object' ? safeMeta(meta) : safeLogText(meta)),
    };
    this.entries.push(entry);
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
    return entry;
  }

  debug(message, meta) { return this.log('debug', message, meta); }
  info(message, meta) { return this.log('info', message, meta); }
  warn(message, meta) { return this.log('warn', message, meta); }
  error(message, meta) { return this.log('error', message, meta); }

  /** Chronological slice (oldest first), filtered by minimum level. */
  list({ level = 'debug', limit = 100 } = {}) {
    const minLevel = normalizeLogLevel(level, 'debug');
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.entries.filter(e => RANK[e.level] >= RANK[minLevel]).slice(-n);
  }

  clear() { this.entries.length = 0; }

  /** Compact, redacted summary of a bus event payload (no raw chat/file content). */
  static eventMeta(payload) {
    if (payload === undefined || payload === null) return null;
    if (typeof payload !== 'object') return { payload: safeLogText(payload, 200) };
    const out = {};
    for (const [key, value] of Object.entries(payload).slice(0, 10)) {
      if (value === null || value === undefined) out[key] = '';
      else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
      else if (typeof value === 'string') out[key] = safeLogText(value, 200);
      else if (Array.isArray(value)) out[key] = `[${value.length} item(s)]`;
      else out[key] = `{${Object.keys(value).slice(0, 8).join(', ')}}`;
    }
    return out;
  }
}
