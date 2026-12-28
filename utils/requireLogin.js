/**
 * The one check in front of every page and route. It goes in server.js BEFORE express.static and all routes,
 * so any page or route added later is protected by default.
 *
 * Open without a Shopify login (nothing else):
 *   /health                          keep-awake pings and the wake-up call of the GitHub jobs
 *   /auth/login, /auth/callback      they are the login (the callback is also the reconnect return address)
 *   /auth/logged-out                 the page shown after Log out
 *   /api/google-feed/sale-prices.txt the file Google downloads (it has its own key, GOOGLE_FEED_KEY)
 * A correct x-cron-secret header is accepted for /api calls (the GitHub jobs and the app's own calls to itself).
 */
const { safeEqual, getSession } = require('./session');

const OPEN = new Set(['/health', '/auth/login', '/auth/callback', '/auth/logged-out', '/api/google-feed/sale-prices.txt']);

/** Why the app must stay closed (a secret is missing), or '' when it is fine to run */
function setupProblem(env = process.env) {
  const missing = ['SESSION_SECRET', 'CRON_SECRET'].filter(k => !env[k]);
  return missing.length ? `The app is closed: ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set on the server. Add ${missing.length > 1 ? 'them' : 'it'} in the Render environment, then redeploy.` : '';
}

/** Login can be skipped only when asked for AND not running on Render */
const localNoLogin = (env = process.env) => env.LOCAL_NO_LOGIN === 'true' && !env.RENDER && !env.RENDER_EXTERNAL_URL;

function requireLogin(env = process.env) {
  return (req, res, next) => {
    if (localNoLogin(env)) { req.user = { email: 'local', name: 'Local (no login)' }; return next(); }
    if (OPEN.has(req.path)) return next();

    const problem = setupProblem(env);
    if (problem) {
      console.error(`[login] ${problem}`);
      return res.status(503).type('text/plain').send(problem);
    }

    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    const cron = env.CRON_SECRET;
    if (isApi && cron && req.headers['x-cron-secret'] && safeEqual(req.headers['x-cron-secret'], cron)) return next();

    const user = getSession(req, env);
    if (user) { req.user = user; return next(); }

    if ((req.method === 'GET' || req.method === 'HEAD') && !isApi && !req.path.startsWith('/auth/')) {
      return res.redirect('/auth/login?r=' + encodeURIComponent(req.originalUrl));
    }
    res.status(401).json({ error: 'Login required', login: '/auth/login' });
  };
}

module.exports = { requireLogin, setupProblem, localNoLogin, OPEN };
