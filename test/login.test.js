// node test/login.test.js
// The Shopify staff login: every page and route is closed without a login, except the short open list.
process.env.SESSION_SECRET = 'test-session-secret-0123456789';
process.env.CRON_SECRET = 'test-cron-secret';
process.env.SHOPIFY_STORE = 'urban.myshopify.com';
process.env.SHOPIFY_API_KEY = 'key123';
process.env.SHOPIFY_API_SECRET = 'api-secret';
process.env.APP_URL = 'https://app.test';
process.env.GOOGLE_FEED_KEY = 'feed-key-1';
delete process.env.ALLOWED_EMAILS;
delete process.env.LOCAL_NO_LOGIN;
delete process.env.RENDER;
delete process.env.RENDER_EXTERNAL_URL;

const assert = require('assert');
const crypto = require('crypto');
const axios = require('axios');
const S = require('../utils/session');
const { requireLogin, setupProblem, OPEN } = require('../utils/requireLogin');

// ── cookies ─────────────────────────────────────────────────────────────────────────────────
const sec = process.env.SESSION_SECRET;
const good = S.seal({ e: 'a@b.c', n: 'Ann' }, sec, 1000);
assert.deepStrictEqual(S.open(good, sec) && S.open(good, sec).e, 'a@b.c');
assert.strictEqual(S.open(good, 'other-secret'), null);                         // wrong secret
assert.strictEqual(S.open(good.replace(/.$/, c => (c === 'a' ? 'b' : 'a')), sec), null);   // changed signature
assert.strictEqual(S.open(good.replace(/^./, c => (c === 'a' ? 'b' : 'a')), sec), null);   // changed data
assert.strictEqual(S.open(S.seal({ e: 'x' }, sec, 1000, Date.now() - 5000), sec), null);   // expired
assert.strictEqual(S.open('', sec), null);
assert.strictEqual(S.open(undefined, sec), null);
assert(S.safeEqual('abc', 'abc') && !S.safeEqual('abc', 'abd') && !S.safeEqual('abc', 'abcd') && !S.safeEqual(undefined, 'x'));

// ── the check on its own ────────────────────────────────────────────────────────────────────
const run = (env, req) => { let out = {}; const res = { status(c) { out.status = c; return this; }, type() { return this; }, send(b) { out.body = b; }, json(b) { out.body = b; }, redirect(l) { out.status = 302; out.location = l; } };
  requireLogin(env)(req, res, () => { out.next = true; }); return out; };
const base = { SESSION_SECRET: 's', CRON_SECRET: 'c' };
assert(/SESSION_SECRET and CRON_SECRET are not set/.test(setupProblem({})) && /CRON_SECRET is not set/.test(setupProblem({ SESSION_SECRET: 's' })) && setupProblem(base) === '');
assert.strictEqual(run({ SESSION_SECRET: 's' }, { path: '/', method: 'GET', headers: {} }).status, 503);                       // a secret missing: stays closed
assert.strictEqual(run({ SESSION_SECRET: 's' }, { path: '/health', method: 'GET', headers: {} }).next, true);                 // except /health
assert.strictEqual(run({ SESSION_SECRET: 's', CRON_SECRET: '' }, { path: '/api/x', method: 'POST', headers: { 'x-cron-secret': '' } }).status, 503);
assert.strictEqual(run({ ...base, LOCAL_NO_LOGIN: 'true' }, { path: '/', method: 'GET', headers: {} }).next, true);            // local only
assert.strictEqual(run({ ...base, LOCAL_NO_LOGIN: 'true', RENDER: 'true' }, { path: '/', method: 'GET', headers: {} }).status, 302);
assert.strictEqual(run({ ...base, LOCAL_NO_LOGIN: 'true', RENDER_EXTERNAL_URL: 'https://x' }, { path: '/api/a', method: 'GET', headers: {} }).status, 401);
assert.deepStrictEqual([...OPEN].sort(), ['/api/google-feed/sale-prices.txt', '/auth/callback', '/auth/logged-out', '/auth/login', '/health']);

// ── the whole app ───────────────────────────────────────────────────────────────────────────
const app = require('../server');

/** Every (method, path) registered in the app, found by walking the route tree */
function allRoutes(stack = app._router.stack, prefix = '', out = []) {
  for (const l of stack) {
    if (l.route) {
      for (const m of Object.keys(l.route.methods)) if (m !== '_all') out.push([m.toUpperCase(), prefix + (l.route.path === '*' ? '/anything' : l.route.path)]);
      if (l.route.methods._all) out.push(['GET', prefix + l.route.path]);
    } else if (l.name === 'router' && l.handle.stack) {
      const mount = l.regexp.fast_slash ? '' : l.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
      allRoutes(l.handle.stack, prefix + mount, out);
    }
  }
  return out;
}

(async () => {
  const server = app.listen(0);
  const url = p => `http://127.0.0.1:${server.address().port}${p}`;
  const call = (method, p, headers = {}, body) => fetch(url(p), { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body, redirect: 'manual' });

  // no login: every route is closed, except the open list
  const routes = allRoutes().map(([m, p]) => [m, p.replace(/:\w+\??/g, 'x')]);
  assert(routes.length > 80, 'the walk should find the real routes (found ' + routes.length + ')');
  const open = new Set(OPEN);
  let closed = 0;
  for (const [m, p] of routes) {
    const res = await call(m, p);
    if (p === '/api/google-feed/sale-prices.txt') { assert.strictEqual(await res.text(), 'Unauthorised', 'the Google file link answers with its own key check, not the login'); continue; }
    if (open.has(p)) { assert(res.status !== 401 && res.status !== 503, `${m} ${p} should be open`); continue; }
    const ok = res.status === 401 || (res.status === 302 && (res.headers.get('location') || '').startsWith('/auth/login'));
    assert(ok, `${m} ${p} is NOT closed without a login (HTTP ${res.status})`);
    closed++;
  }
  assert(closed > 70);
  assert.strictEqual((await call('GET', '/health')).status, 200);
  assert.strictEqual((await call('GET', '/auth/logged-out')).status, 200);
  assert.strictEqual((await call('GET', '/auth/token?reveal=1')).status, 401);       // no login, no answer
  assert.strictEqual((await call('GET', '/rename.html')).headers.get('location'), '/auth/login?r=%2Frename.html');   // pages too
  assert.strictEqual((await call('GET', '/auth-guard.js')).status, 302);
  const api401 = await call('GET', '/api/richmond/status');
  assert.strictEqual(api401.status, 401);
  assert.strictEqual((await api401.json()).login, '/auth/login');

  // scheduled jobs: the right secret works, a wrong or missing one does not
  assert.strictEqual((await call('GET', '/api/richmond/status', { 'x-cron-secret': 'test-cron-secret' })).status, 200);
  assert.strictEqual((await call('GET', '/api/richmond/status', { 'x-cron-secret': 'wrong' })).status, 401);
  assert.strictEqual((await call('POST', '/api/stock/scheduled-sync', { 'x-cron-secret': 'wrong' }, '{}')).status, 401);
  assert.strictEqual((await call('POST', '/api/catalog/scheduled-update', {}, '{}')).status, 401);
  assert.strictEqual((await call('GET', '/auth/me', { 'x-cron-secret': 'test-cron-secret' })).status, 401);   // the secret opens /api only, not pages or /auth
  // the routes themselves also refuse when CRON_SECRET is not set (they are only reached with a login)
  delete process.env.CRON_SECRET;
  const withSession = { cookie: `ud_session=${encodeURIComponent(S.seal({ e: 'a@b.c', n: 'Ann' }, sec, 60000))}` };
  assert.strictEqual((await call('POST', '/api/stock/scheduled-sync', withSession, '{}')).status, 503);       // closed: CRON_SECRET missing
  process.env.CRON_SECRET = 'test-cron-secret';
  assert.strictEqual((await call('POST', '/api/stock/scheduled-sync', withSession, '{}')).status, 401);        // logged in but no cron secret

  // ── the login round trip ──
  const start = await call('GET', '/auth/login?r=' + encodeURIComponent('//evil.example'));
  assert.strictEqual(start.status, 302);
  const auth = new URL(start.headers.get('location'));
  assert.strictEqual(auth.origin + auth.pathname, 'https://urban.myshopify.com/admin/oauth/authorize');
  assert.strictEqual(auth.searchParams.get('client_id'), 'key123');
  assert.strictEqual(auth.searchParams.get('redirect_uri'), 'https://app.test/auth/callback');
  assert.deepStrictEqual(auth.searchParams.getAll('grant_options[]'), ['per-user']);
  assert.strictEqual(auth.searchParams.get('scope'), 'read_products');
  const state = auth.searchParams.get('state');
  const oauthCookie = start.headers.getSetCookie().find(c => c.startsWith('ud_oauth='));
  assert(/HttpOnly/.test(oauthCookie) && /SameSite=Lax/.test(oauthCookie));
  const oauth = oauthCookie.split(';')[0];

  const signed = q => { const p = Object.keys(q).sort().map(k => `${k}=${q[k]}`).join('&'); return new URLSearchParams({ ...q, hmac: crypto.createHmac('sha256', 'api-secret').update(p).digest('hex') }).toString(); };
  const q = (over = {}) => signed({ code: 'abc', shop: 'urban.myshopify.com', state, timestamp: '1', ...over });
  const staff = { data: { access_token: 'ONLINE_TOKEN_NEVER_KEPT', associated_user: { id: 1, first_name: 'Ann', last_name: 'Lee', email: 'Ann@Example.com' } } };
  let exchanges = 0;
  axios.post = async () => { exchanges++; return staff; };

  // refused: no cookie, another browser's code, tampered, expired, wrong signature, wrong shop, no staff user, email not allowed
  assert.strictEqual((await call('GET', '/auth/callback?' + q())).status, 403);
  assert.strictEqual((await call('GET', '/auth/callback?' + q({ state: 'f'.repeat(32) }), { cookie: oauth })).status, 403);
  assert.strictEqual((await call('GET', '/auth/callback?' + q(), { cookie: oauth.slice(0, -2) + 'xx' })).status, 403);
  const expired = 'ud_oauth=' + encodeURIComponent(S.seal({ n: state, m: 'login', r: '/' }, sec, 1000, Date.now() - 20 * 60000));
  assert.strictEqual((await call('GET', '/auth/callback?' + q(), { cookie: expired })).status, 403);
  assert.strictEqual((await call('GET', '/auth/callback?' + q() + '0', { cookie: oauth })).status, 403);           // signature no longer matches
  assert.strictEqual((await call('GET', '/auth/callback?' + signed({ code: 'abc', shop: 'other.myshopify.com', state, timestamp: '1' }), { cookie: oauth })).status, 403);
  assert.strictEqual(exchanges, 0, 'nothing may be exchanged with Shopify before every check passes');
  // the store's permanent address is refused until it is listed as an alias of our store
  const canon = { code: 'abc', shop: 'b3ab82-4.myshopify.com', state, timestamp: '1' };
  const refused = await call('GET', '/auth/callback?' + signed(canon), { cookie: oauth });
  assert.strictEqual(refused.status, 403);
  assert(/b3ab82-4\.myshopify\.com/.test(await refused.text()), 'the page says which name Shopify sent');
  process.env.SHOPIFY_STORE_ALIASES = ' https://B3AB82-4.myshopify.com/ ';
  let usedHost = '';
  axios.post = async url => { usedHost = url; return staff; };
  assert.strictEqual((await call('GET', '/auth/callback?' + signed(canon), { cookie: oauth })).status, 302);
  assert.strictEqual(usedHost, 'https://b3ab82-4.myshopify.com/admin/oauth/access_token');
  assert.strictEqual((await call('GET', '/auth/callback?' + signed({ ...canon, shop: 'someone-else.myshopify.com' }), { cookie: oauth })).status, 403);
  delete process.env.SHOPIFY_STORE_ALIASES;
  axios.post = async () => ({ data: { access_token: 'x' } });                                                      // no staff user
  assert.strictEqual((await call('GET', '/auth/callback?' + q(), { cookie: oauth })).status, 403);
  axios.post = async () => staff;
  process.env.ALLOWED_EMAILS = 'boss@example.com, other@example.com';
  assert.strictEqual((await call('GET', '/auth/callback?' + q(), { cookie: oauth })).status, 403);               // not on the list
  process.env.ALLOWED_EMAILS = 'ANN@example.com';
  const okList = await call('GET', '/auth/callback?' + q(), { cookie: oauth });
  assert.strictEqual(okList.status, 302);                                                                          // on the list (any case)
  delete process.env.ALLOWED_EMAILS;

  // success: a session cookie, back to the site root (the //evil.example return address was refused), the Shopify token thrown away
  const ok = await call('GET', '/auth/callback?' + q(), { cookie: oauth });
  assert.strictEqual(ok.status, 302);
  assert.strictEqual(ok.headers.get('location'), '/');
  const sess = ok.headers.getSetCookie().find(c => c.startsWith('ud_session='));
  assert(/HttpOnly/.test(sess) && /SameSite=Lax/.test(sess) && /Max-Age=43200/.test(sess));
  assert(!sess.includes('ONLINE_TOKEN_NEVER_KEPT') && !decodeURIComponent(sess).includes('ONLINE_TOKEN_NEVER_KEPT'));
  assert(ok.headers.getSetCookie().some(c => /^ud_oauth=;/.test(c) && /Max-Age=0/.test(c)), 'the one-time cookie is cleared');
  const cookie = sess.split(';')[0];

  // with the session
  const me = await (await call('GET', '/auth/me', { cookie })).json();
  assert.deepStrictEqual(me, { email: 'ann@example.com', name: 'Ann Lee' });
  assert.strictEqual((await call('GET', '/api/richmond/status', { cookie })).status, 200);
  assert.strictEqual((await call('GET', '/auth-guard.js', { cookie })).status, 200);
  const page = await call('GET', '/auth/token?reveal=1', { cookie });                 // the old token route: now just the home page
  assert(/html/.test(page.headers.get('content-type')) && !/ONLINE_TOKEN|"token"/.test(await page.text()));
  const tampered = 'ud_session=' + cookie.slice('ud_session='.length, -3) + 'abc';
  assert.strictEqual((await call('GET', '/auth/me', { cookie: tampered })).status, 401);
  const old = 'ud_session=' + encodeURIComponent(S.seal({ e: 'a@b.c' }, sec, 1000, Date.now() - 13 * 3600000));
  assert.strictEqual((await call('GET', '/auth/me', { cookie: old })).status, 401);                               // older than 12 hours
  assert.strictEqual((await call('POST', '/auth/logout', { cookie })).status, 200);

  // reconnect (get a new token): the start needs a login, the return needs one too
  assert.strictEqual((await call('GET', '/auth')).status, 302);
  assert.strictEqual((await call('GET', '/auth')).headers.get('location').startsWith('/auth/login'), true);
  const re = await call('GET', '/auth', { cookie });
  assert.strictEqual(re.status, 302);
  const reUrl = new URL(re.headers.get('location'));
  assert.strictEqual(reUrl.searchParams.get('grant_options[]'), null);                                             // an offline token
  const reOauth = re.headers.getSetCookie().find(c => c.startsWith('ud_oauth=')).split(';')[0];
  const reState = reUrl.searchParams.get('state');
  const noLogin = await call('GET', '/auth/callback?' + q({ state: reState }), { cookie: reOauth });                // callback without a login
  assert.strictEqual(noLogin.status, 403);
  // reconnect with a login: the new token is shown ONCE on the callback page, never logged, never cached
  {
    const fs = require('fs'), realWrite = fs.writeFileSync, oldToken = process.env.SHOPIFY_ACCESS_TOKEN;
    fs.writeFileSync = (f, ...a) => (/\.shopify_token$/.test(String(f)) ? undefined : realWrite(f, ...a));   // do not touch the real token file
    const logged = [], spies = ['log', 'warn', 'error'].map(k => { const orig = console[k]; console[k] = (...a) => logged.push(a.join(' ')); return [k, orig]; });
    axios.post = async () => ({ data: { access_token: 'NEW_OFFLINE_TOKEN_<b>x</b>' } });
    const reQ = signed({ code: 'abc', shop: 'urban.myshopify.com', state: reState, timestamp: '1' });
    const done = await call('GET', '/auth/callback?' + reQ, { cookie: reOauth + '; ' + cookie });
    const body = await done.text();
    spies.forEach(([k, orig]) => { console[k] = orig; });
    fs.writeFileSync = realWrite;
    if (oldToken === undefined) delete process.env.SHOPIFY_ACCESS_TOKEN; else process.env.SHOPIFY_ACCESS_TOKEN = oldToken;
    assert.strictEqual(done.status, 200, 'the callback must answer with the token page, got ' + done.status + ': ' + body.slice(0, 120));
    assert(body.includes('NEW_OFFLINE_TOKEN_&lt;b&gt;x&lt;/b&gt;') && body.includes('SHOPIFY_ACCESS_TOKEN'), 'the page shows the token (escaped) and says where to put it');
    assert.strictEqual(done.headers.get('cache-control'), 'no-store');
    assert(!logged.join('\n').includes('NEW_OFFLINE_TOKEN'), 'the token must never be written to the logs');
  }
  // disconnect is POST only and needs a login
  assert.strictEqual((await call('POST', '/auth/disconnect')).status, 401);
  assert.strictEqual((await call('GET', '/auth/disconnect')).status, 401);

  server.close();
  console.log('login tests passed (' + routes.length + ' routes walked)');
})().catch(e => { console.error(e); process.exit(1); });
