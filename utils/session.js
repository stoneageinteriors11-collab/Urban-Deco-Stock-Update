/**
 * Signed cookies for the Shopify login. Nothing is kept on disk: the cookie itself carries the data and is
 * signed with SESSION_SECRET, so a Render restart does not log anybody out.
 *   ud_session  who is logged in (12 hours)
 *   ud_oauth    the one-time code of a login / reconnect that is in progress (10 minutes)
 */
const crypto = require('crypto');

const SESSION_COOKIE = 'ud_session';
const OAUTH_COOKIE = 'ud_oauth';
const SESSION_MS = 12 * 60 * 60 * 1000;
const OAUTH_MS = 10 * 60 * 1000;

const b64 = s => Buffer.from(s).toString('base64url');

/** Constant-time string compare (also safe when the lengths differ) */
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const y = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(x, y) && String(a ?? '') === String(b ?? '');
}

const sign = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

/** payload → "data.signature" (adds the expiry) */
function seal(payload, secret, ttlMs, now = Date.now()) {
  if (!secret) throw new Error('SESSION_SECRET is not set');
  const data = b64(JSON.stringify({ ...payload, exp: now + ttlMs }));
  return `${data}.${sign(data, secret)}`;
}

/** "data.signature" → payload, or null when it is missing, changed, or expired */
function open(value, secret, now = Date.now()) {
  if (!secret || typeof value !== 'string') return null;
  const i = value.lastIndexOf('.');
  if (i < 1) return null;
  const data = value.slice(0, i);
  if (!safeEqual(value.slice(i + 1), sign(data, secret))) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return p && typeof p.exp === 'number' && p.exp > now ? p : null;
  } catch { return null; }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore a bad cookie */ } }
  }
  return out;
}

const isHttps = req => !!req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

function setCookie(res, req, name, value, maxAgeMs) {
  const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
  if (isHttps(req)) bits.push('Secure');
  res.append('Set-Cookie', bits.join('; '));
}

const clearCookie = (res, req, name) => setCookie(res, req, name, '', 0);

const secret = (env = process.env) => env.SESSION_SECRET || '';

/** The logged-in person from the request's cookie, or null */
function getSession(req, env = process.env) {
  const p = open(parseCookies(req.headers.cookie)[SESSION_COOKIE], secret(env));
  return p && p.e ? { email: p.e, name: p.n || p.e } : null;
}

module.exports = { SESSION_COOKIE, OAUTH_COOKIE, SESSION_MS, OAUTH_MS, safeEqual, seal, open, parseCookies, setCookie, clearCookie, getSession, isHttps };
