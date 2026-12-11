import crypto from 'node:crypto';

/**
 * Request guard for the local T3 server.
 *
 * T3 can launch coding-agent CLIs that edit files and run commands, so any request that
 * reaches the API is effectively code execution on this machine. The guard blocks the
 * ways a web page the user happens to visit could reach it:
 *  - DNS rebinding: the Host header must name this server (loopback unless configured).
 *  - Cross-site requests / cross-site WebSocket hijacking: a browser Origin, when sent,
 *    must be this server's own origin ("null" origins from sandboxed frames are refused).
 *  - Simple-form CSRF: bodies must be JSON.
 * When T3_AUTH_TOKEN is set (required to listen on a non-loopback address), every API,
 * SSE and WebSocket request must also carry the token (header or session cookie).
 */

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
export const AUTH_COOKIE = 't3_token';

export function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase();
  return LOOPBACK_NAMES.has(h) || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0];
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

export function createRequestGuard({ host, authToken = '', allowedHosts = [] } = {}) {
  const token = String(authToken || '').trim();
  const allowed = new Set([...LOOPBACK_NAMES, ...allowedHosts.map(h => String(h).trim().toLowerCase()).filter(Boolean)]);
  const bind = String(host || '').trim().toLowerCase();
  if (bind && bind !== '0.0.0.0' && bind !== '::') allowed.add(bind.includes(':') && !bind.startsWith('[') ? `[${bind}]` : bind);

  function hostAllowed(req) {
    const name = hostnameOf(req.headers.host);
    if (!name) return false;
    if (allowed.has(name) || /^127\.\d+\.\d+\.\d+$/.test(name)) return true;
    // With a token configured, LAN access by IP/hostname is allowed: the token is the gate.
    return !!token;
  }

  function originAllowed(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true; // non-browser client (curl, tests, CLI)
    if (origin === 'null') return false;
    try {
      const o = new URL(origin);
      return o.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
    } catch { return false; }
  }

  function tokenFrom(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
    if (req.headers['x-t3-token']) return String(req.headers['x-t3-token']);
    return parseCookies(req.headers.cookie)[AUTH_COOKIE] || '';
  }

  function tokenOk(req) {
    return !token || safeEqual(tokenFrom(req), token);
  }

  /**
   * @returns {{ ok: true } | { ok: false, status: number, error: string }}
   */
  function check(req, { kind = 'api' } = {}) {
    if (!hostAllowed(req)) return { ok: false, status: 421, error: 'Host not allowed (possible DNS rebinding). Set T3_ALLOWED_HOSTS to permit it.' };
    const method = (req.method || 'GET').toUpperCase();
    const stateChanging = kind === 'ws' || !['GET', 'HEAD', 'OPTIONS'].includes(method);
    if (stateChanging && !originAllowed(req)) return { ok: false, status: 403, error: 'Cross-origin request refused' };
    if (kind !== 'static' && !tokenOk(req)) return { ok: false, status: 401, error: 'Missing or invalid T3 auth token' };
    if (kind === 'api' && stateChanging) {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct && !ct.startsWith('application/json')) return { ok: false, status: 415, error: 'Request body must be application/json' };
    }
    return { ok: true };
  }

  return { check, tokenRequired: !!token, tokenMatches: (t) => !!token && safeEqual(t, token) };
}

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // Agent output is untrusted: no inline or third-party script may run in the UI.
  // srcdoc previews inherit this policy, so previewed HTML renders without executing scripts.
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};
