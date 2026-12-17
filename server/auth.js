'use strict';

const crypto = require('node:crypto');

const SESSION_COOKIE_NAME = 'omnibase_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function getAuthConfig(env = process.env) {
  const password = String(env.OMNIBASE_AUTH_PASSWORD || '').trim();
  const apiToken = String(env.OMNIBASE_API_TOKEN || '').trim();
  const secret = String(env.OMNIBASE_SESSION_SECRET || '').trim()
    || crypto.createHash('sha256').update(`omnibase:${password}:${apiToken}:v1`).digest('hex');
  const enabled = Boolean(password || apiToken);
  return { enabled, password, apiToken, secret };
}

function createSessionToken(secret, now = Date.now()) {
  const exp = now + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(12).toString('hex');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token, secret, now = Date.now()) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < now) return false;
  const payload = `${expStr}.${nonce}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return safeEqual(sig, expected);
}

function isRequestAuthenticated(req, config) {
  if (!config || !config.enabled) return true;

  // 1. Bearer token (extension, Claude Code, Antigravity, scripts)
  const authHeader = String(req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (config.apiToken && safeEqual(token, config.apiToken)) return true;
    if (config.password && safeEqual(token, config.password)) return true;
  }

  // 2. Signed HttpOnly session cookie (Web UI / PWA)
  const cookies = parseCookies(req.headers.cookie);
  const sessionToken = cookies[SESSION_COOKIE_NAME];
  if (sessionToken && verifySessionToken(sessionToken, config.secret)) {
    return true;
  }

  return false;
}

function buildSessionCookieHeader(token, req, maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)) {
  const isHttps = req && (req.socket?.encrypted || String(req.headers['x-forwarded-proto'] || '').includes('https'));
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) parts.push('Secure');
  return parts.join('; ');
}

function buildClearCookieHeader(req) {
  return buildSessionCookieHeader('', req, 0);
}

module.exports = {
  SESSION_COOKIE_NAME,
  safeEqual,
  getAuthConfig,
  createSessionToken,
  verifySessionToken,
  isRequestAuthenticated,
  buildSessionCookieHeader,
  buildClearCookieHeader,
};
