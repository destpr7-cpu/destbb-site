// api/cms-auth.js — вход в админку /admin через GitHub (OAuth для Decap CMS).
// Нужны переменные в Vercel: GITHUB_CLIENT_ID и GITHUB_CLIENT_SECRET (GitHub → Settings → Developer settings → OAuth Apps).
const crypto = require('crypto');

const SITE = 'https://destbb.com';
const CALLBACK = `${SITE}/api/cms-auth`;
const ORIGINS = ['https://destbb.com', 'https://www.destbb.com'];

function page(status, payload) {
  const msg = `authorization:github:${status}:${JSON.stringify(payload)}`;
  return `<!doctype html><meta charset="utf-8"><title>Вход…</title><body style="font-family:sans-serif;background:#111;color:#eee">
<p>${status === 'success' ? 'Готово, можно закрыть окно.' : 'Не получилось войти. Закрой окно и попробуй ещё раз.'}</p>
<script>
(function () {
  var msg = ${JSON.stringify(msg)};
  function receive(e) {
    if (${JSON.stringify(ORIGINS)}.indexOf(e.origin) < 0) return;
    window.opener.postMessage(msg, e.origin);
    window.removeEventListener('message', receive);
    setTimeout(function () { window.close(); }, 300);
  }
  window.addEventListener('message', receive);
  if (window.opener) ${JSON.stringify(ORIGINS)}.forEach(function (o) { try { window.opener.postMessage('authorizing:github', o); } catch (e) {} });
})();
</script></body>`;
}

module.exports = async function handler(req, res) {
  const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = process.env;
  res.setHeader('Cache-Control', 'no-store');
  if (!id || !secret) return res.status(500).send('Админка не настроена: нет GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET в Vercel');

  const q = req.query || {};
  const cookies = Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')));

  // Шаг 1: отправляем на GitHub
  if (!q.code) {
    const state = crypto.randomBytes(16).toString('hex');
    res.setHeader('Set-Cookie', `cms_state=${state}; Path=/api/cms-auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`);
    const scope = q.scope === 'repo' ? 'repo' : 'public_repo';
    const url = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(CALLBACK)}&scope=${scope}&state=${state}`;
    res.setHeader('Location', url);
    return res.status(302).end();
  }

  // Шаг 2: GitHub вернул code → меняем на токен
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Set-Cookie', 'cms_state=; Path=/api/cms-auth; HttpOnly; Secure; SameSite=Lax; Max-Age=0');
  if (!q.state || q.state !== cookies.cms_state) return res.status(400).send(page('error', { message: 'state mismatch' }));
  try {
    const r = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: id, client_secret: secret, code: q.code, redirect_uri: CALLBACK })
    });
    const j = await r.json();
    if (!j.access_token) return res.status(401).send(page('error', { message: j.error_description || 'no token' }));
    return res.status(200).send(page('success', { token: j.access_token, provider: 'github' }));
  } catch (e) {
    console.error('cms-auth:', e.message);
    return res.status(500).send(page('error', { message: 'GitHub недоступен' }));
  }
};
