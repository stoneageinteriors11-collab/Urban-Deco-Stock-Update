// Loaded by every page. A call that comes back "login required" sends the person to the Shopify login,
// and the top-right corner shows who is logged in with a Log out button.
(function () {
  const login = () => { location.href = '/auth/login?r=' + encodeURIComponent(location.pathname + location.search); };
  const realFetch = window.fetch.bind(window);
  window.fetch = async function () {
    const res = await realFetch.apply(null, arguments);
    if (res.status === 401) {
      let needsLogin = false;
      try { needsLogin = (await res.clone().json()).login === '/auth/login'; } catch (_) { /* not our message */ }
      if (needsLogin) login();
    }
    return res;
  };
  realFetch('/auth/me').then(r => (r.ok ? r.json() : null)).then(me => {
    if (!me || !me.email) return;
    const bar = document.createElement('div');
    bar.style.cssText = 'position:fixed;top:8px;right:12px;z-index:9999;font:12px system-ui,sans-serif;color:#94a3b8;background:rgba(26,29,39,.92);border:1px solid #2e3248;border-radius:8px;padding:5px 10px;display:flex;gap:10px;align-items:center';
    const who = document.createElement('span');
    who.textContent = me.name || me.email;
    bar.appendChild(who);
    if (me.email !== 'local') {
      const out = document.createElement('button');
      out.textContent = 'Log out';
      out.style.cssText = 'font:inherit;color:#e2e8f0;background:transparent;border:1px solid #4b5170;border-radius:6px;padding:2px 8px;cursor:pointer';
      out.onclick = async () => { await realFetch('/auth/logout', { method: 'POST' }); location.href = '/auth/logged-out'; };
      bar.appendChild(out);
    }
    document.body.appendChild(bar);
  }).catch(() => {});
})();
