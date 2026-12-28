const express  = require('express');
const axios    = require('axios');
const crypto   = require('crypto');
const fs       = require('fs');
const path     = require('path');
const S        = require('../utils/session');

const router   = express.Router();

// We store the access token in a local file so it survives server restarts
// On Render, use an env var instead (see README)
const TOKEN_FILE = path.join(__dirname, '../.shopify_token');

function saveToken(token) {
  // Always set in-process env var (works within this dyno instance)
  process.env.SHOPIFY_ACCESS_TOKEN = token;
  // Best-effort file write — may fail on Render's ephemeral FS, that's OK
  try {
    fs.writeFileSync(TOKEN_FILE, token, 'utf8');
    console.log('✅ Token saved to file and env var.');
  } catch (e) {
    console.warn('⚠️  Could not write token file (ephemeral FS?). Token is set in env var for this process only.');
    console.warn('   → Copy the token shown on the page after reconnecting into your Render SHOPIFY_ACCESS_TOKEN env var to make it permanent.');
  }
}

function loadToken() {
  // Check env var first — but guard against empty string (which is falsy but shouldn't clear a valid token)
  const envToken = process.env.SHOPIFY_ACCESS_TOKEN;
  if (envToken && envToken.trim()) return envToken.trim();

  // Fall back to file
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) {
      process.env.SHOPIFY_ACCESS_TOKEN = t; // cache in env for subsequent requests
      console.log('ℹ️  Token loaded from file and cached in env var.');
    }
    return t || null;
  } catch { return null; }
}

const escapeHtml = t => String(t).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Shown once after reconnecting: the token to paste into Render, then on to the tool */
function tokenPage(token) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Shopify connected</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1117;color:#e6e8ee;max-width:640px;margin:48px auto;padding:0 20px;line-height:1.6}
code{display:block;margin:10px 0;padding:10px 12px;background:#1c1f2b;border-radius:8px;word-break:break-all;font-size:13px}
button,a.btn{font:inherit;font-size:13px;padding:6px 14px;border-radius:8px;border:1px solid #4b5170;background:transparent;color:#e6e8ee;cursor:pointer;text-decoration:none;display:inline-block;margin-right:8px}</style></head><body>
<h2>Shopify connected</h2>
<p><b>Save this token now.</b> This page shows it once and it cannot be shown again. Render restarts wipe the saved copy, so add it in Render as <b>SHOPIFY_ACCESS_TOKEN</b>.</p>
<code id="tok">${escapeHtml(token)}</code>
<button onclick="navigator.clipboard.writeText(document.getElementById('tok').textContent).then(()=>this.textContent='Copied!')">Copy token</button>
<a class="btn" href="/?connected=true">Continue to the tool</a>
</body></html>`;
}

// ── Helpers for the login and the reconnect ───────────────────────────────────
const appUrl = () => (process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
// SHOPIFY_STORE as a bare host name: no https://, no trailing slash or path
const cleanHost = v => String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
const storeHost = () => cleanHost(process.env.SHOPIFY_STORE);
// Shopify returns the store's permanent address (xxxx.myshopify.com), which can differ from the alias in SHOPIFY_STORE.
// SHOPIFY_STORE_ALIASES (comma separated) lists the other names of the SAME store that are accepted.
const storeHosts = () => [storeHost(), ...String(process.env.SHOPIFY_STORE_ALIASES || '').split(',').map(cleanHost)].filter(Boolean);
// Only a path on this site can be used to come back to (no //evil.com, no full addresses)
const safeReturn = r => (typeof r === 'string' && /^\/(?![/\\])/.test(r) && !r.startsWith('/auth/') ? r : '/');

/** Shopify's signature on the query string */
function hmacOk(query, secret) {
  if (!secret || !query.hmac) return false;
  const params = Object.keys(query).filter(k => k !== 'hmac').sort().map(k => `${k}=${query[k]}`).join('&');
  return S.safeEqual(crypto.createHmac('sha256', secret).update(params).digest('hex'), query.hmac);
}

/** Starts a round trip to Shopify: remember a one-time code in this browser's cookie, then go to Shopify */
function toShopify(req, res, mode, returnTo) {
  const sessionSecret = process.env.SESSION_SECRET;
  const shop = storeHost(), apiKey = process.env.SHOPIFY_API_KEY;
  if (!sessionSecret || !shop || !apiKey) return res.status(503).type('text/plain').send('Login is not set up: SESSION_SECRET, SHOPIFY_STORE and SHOPIFY_API_KEY must all be set on the server.');
  const nonce = crypto.randomBytes(16).toString('hex');
  S.setCookie(res, req, S.OAUTH_COOKIE, S.seal({ n: nonce, m: mode, r: returnTo }, sessionSecret, S.OAUTH_MS), S.OAUTH_MS);
  const redirect = `${appUrl()}/auth/callback`;
  // A staff login asks for the smallest scope and a per-user (online) token; a reconnect asks for the app's scopes
  const scopes = mode === 'login' ? 'read_products'
    : (process.env.SCOPES || 'read_products,write_products,read_locations,read_inventory,write_inventory,read_files,write_files,read_publications,write_publications,read_discounts');
  const url = `https://${shop}/admin/oauth/authorize?client_id=${encodeURIComponent(apiKey)}&scope=${encodeURIComponent(scopes)}` +
    `&redirect_uri=${encodeURIComponent(redirect)}&state=${nonce}` + (mode === 'login' ? '&grant_options%5B%5D=per-user' : '');
  res.set('Cache-Control', 'no-store');
  res.redirect(url);
}

// ── GET /auth/login ───────────────────────────────────────────────────────────
// Staff login: sends the browser to Shopify for OUR store only. Open (it is the login).
router.get('/login', (req, res) => toShopify(req, res, 'login', safeReturn(req.query.r)));

// ── GET /auth ─────────────────────────────────────────────────────────────────
// Reconnect the app (get a new access token). Needs a login (the check in server.js).
router.get('/', (req, res) => toShopify(req, res, 'connect', '/'));

// ── GET /auth/callback ────────────────────────────────────────────────────────
// Shopify returns here for BOTH the staff login and the reconnect. The signed one-time cookie says which.
router.get('/callback', async (req, res) => {
  const { code, state, shop } = req.query;
  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret) return res.status(503).type('text/plain').send('SESSION_SECRET is not set on the server.');

  // the one-time code of this browser: used up on the first try, whatever the outcome
  const pending = S.open(S.parseCookies(req.headers.cookie)[S.OAUTH_COOKIE], sessionSecret);
  S.clearCookie(res, req, S.OAUTH_COOKIE);
  const again = '<p><a href="/auth/login">Try logging in again</a></p>';
  if (!pending || !state || !S.safeEqual(state, pending.n) || !code) {
    return res.status(403).type('html').send('Invalid or expired login. ' + again);
  }
  if (!hmacOk(req.query, process.env.SHOPIFY_API_SECRET)) {
    return res.status(403).type('html').send('The signature from Shopify did not check out. ' + again);
  }
  if (!storeHosts().includes(cleanHost(shop))) {
    console.warn(`[login] refused: Shopify returned shop "${cleanHost(shop)}", the server expects "${storeHosts().join(', ')}"`);
    // store addresses are not secret; showing both makes a wrong SHOPIFY_STORE easy to fix
    return res.status(403).type('html').send(`This login is for a different store.<br>Shopify says: <b>${String(cleanHost(shop)).replace(/[^a-z0-9.-]/g, '')}</b><br>This app expects (SHOPIFY_STORE or SHOPIFY_STORE_ALIASES): <b>${storeHosts().join(', ').replace(/[^a-z0-9.,\s-]/g, '')}</b>` + again);
  }
  const secret = process.env.SHOPIFY_API_SECRET;
  const exchange = () => axios.post(`https://${cleanHost(shop)}/admin/oauth/access_token`, { client_id: process.env.SHOPIFY_API_KEY, client_secret: secret, code });

  // ── staff login: confirm the person, then throw the per-user token away ──
  if (pending.m === 'login') {
    try {
      const user = (await exchange()).data.associated_user;
      if (!user || !user.email) return res.status(403).type('html').send('Shopify did not return a staff user for this login. ' + again);
      const email = String(user.email).toLowerCase();
      const allowed = String(process.env.ALLOWED_EMAILS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
      if (allowed.length && !allowed.includes(email)) {
        console.warn('[login] refused: email not on ALLOWED_EMAILS');
        return res.status(403).type('html').send('Your Shopify account is not allowed to use this tool. Ask the store owner to add you.');
      }
      const name = [user.first_name, user.last_name].filter(Boolean).join(' ') || email;
      S.setCookie(res, req, S.SESSION_COOKIE, S.seal({ e: email, n: name }, sessionSecret, S.SESSION_MS), S.SESSION_MS);
      res.set('Cache-Control', 'no-store');
      return res.redirect(safeReturn(pending.r));
    } catch (err) {
      console.error('Login callback error:', err.response?.status || err.message);
      return res.status(500).type('html').send('Could not log in with Shopify. ' + again);
    }
  }

  // ── reconnect: only for somebody who is already logged in ──
  if (!S.getSession(req)) return res.status(403).type('html').send('Log in first, then reconnect. ' + again);
  try {
    // Exchange code for permanent access token
    const tokenRes = await exchange();

    const accessToken = tokenRes.data.access_token;
    saveToken(accessToken);

    console.log(`✅ Shopify OAuth complete. Access token saved.`);
    // The new token is shown once, here, to the person who has just approved the app in Shopify.
    // It is never written to the logs, and the page is not cached.
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.type('html').send(tokenPage(accessToken));

  } catch (err) {
    console.error('OAuth callback error:', err.response?.data || err.message);
    res.status(500).send('Failed to get access token from Shopify. Please try again.');
  }
});

// ── GET /auth/status ──────────────────────────────────────────────────────────
router.get('/status', (req, res) => {
  const token = loadToken();
  res.json({ connected: !!token });
});

// ── GET /auth/me ──────────────────────────────────────────────────────────────
// Who is logged in (shown in the page header)
router.get('/me', (req, res) => res.json({ email: req.user?.email || '', name: req.user?.name || '' }));

// ── POST /auth/logout ─────────────────────────────────────────────────────────
router.post('/logout', (req, res) => { S.clearCookie(res, req, S.SESSION_COOKIE); res.json({ success: true }); });

// ── GET /auth/logged-out ──────────────────────────────────────────────────────
router.get('/logged-out', (req, res) => res.type('html').send(
  '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Logged out</title></head>' +
  '<body style="font-family:system-ui,sans-serif;background:#0f1117;color:#e6e8ee;max-width:480px;margin:80px auto;text-align:center">' +
  '<h2>You are logged out</h2><p><a style="color:#818cf8" href="/auth/login">Log in again</a></p></body></html>'));

// ── POST /auth/disconnect ─────────────────────────────────────────────────────
router.post('/disconnect', (req, res) => {
  try { fs.unlinkSync(TOKEN_FILE); } catch (_) {}
  delete process.env.SHOPIFY_ACCESS_TOKEN;
  res.json({ success: true });
});

module.exports = { router, loadToken };