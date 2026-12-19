// api/stock.js — остатки.
// GET  → { stock: { "jesus|L": 2, … } } — для сайта и приложения (только учитываемые размеры).
// POST → изменить остатки из админки /admin (вкладка «Остатки»). Пускает только тех, у кого есть
//        право записи в репозиторий (проверяем GitHub-токен, с которым вошли в /admin).
const db = require('./_db');
const ST = require('./_stock');
const data = require('../data/products.json');

const REPO = 'destpr7-cpu/destbb-site';
const ALLOWED_ORIGINS = new Set(['https://destbb.com', 'https://www.destbb.com']);

async function canEdit(token) {
  if (!/^[\w-]{20,255}$/.test(token || '')) return false;
  const r = await fetch(`https://api.github.com/repos/${REPO}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'destbb-admin' }
  });
  if (!r.ok) return false;
  const j = await r.json().catch(() => ({}));
  return Boolean(j.permissions && (j.permissions.push || j.permissions.admin));
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!db.enabled()) return res.status(503).json({ error: 'База недоступна' });

  try {
    if (req.method === 'GET') return res.status(200).json({ stock: await ST.getAll() });
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const origin = req.headers.origin;
    if (origin && !ALLOWED_ORIGINS.has(origin)) return res.status(403).json({ error: 'Forbidden' });
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!(await canEdit(token))) return res.status(401).json({ error: 'Войди в админку заново' });

    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    const set = b && typeof b.set === 'object' && b.set ? b.set : {};

    const valid = new Set();
    for (const p of data.products || []) for (const s of p.sizes || []) valid.add(ST.field(p.id, s));

    const cmds = [];
    for (const [f, v] of Object.entries(set)) {
      if (!valid.has(f)) continue;
      if (v === null || v === '') cmds.push(['HDEL', ST.KEY, f]);
      else {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 100000) return res.status(400).json({ error: `Неверное количество: ${f}` });
        cmds.push(['HSET', ST.KEY, f, String(n)]);
      }
    }
    if (cmds.length) await db.pipeline(cmds);
    return res.status(200).json({ ok: true, stock: await ST.getAll() });
  } catch (e) {
    console.error('stock:', e.message);
    return res.status(500).json({ error: 'Ошибка сервера' });
  }
};
