// api/app.js — API для Telegram Mini App (/app): профиль, личная скидка, задания, друзья, заказы, промокод.
// POST { initData, action: 'me' | 'task' | 'quote', ... }

const L = require('./_loyalty');
const db = require('./_db');

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || 'https://destbb.com,https://www.destbb.com').split(',').map(s => s.trim())
);
const VERCEL_PREVIEW = /^https:\/\/[a-z0-9-]+\.vercel\.app$/;

let cachedUsername = process.env.SHOP_BOT_USERNAME || '';
async function botUsername() {
  if (cachedUsername) return cachedUsername;
  try {
    const j = await fetch(`https://api.telegram.org/bot${process.env.SHOP_BOT_TOKEN}/getMe`).then(r => r.json());
    cachedUsername = (j.result && j.result.username) || '';
  } catch { /* ignore */ }
  return cachedUsername;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin) && !VERCEL_PREVIEW.test(origin)) return res.status(403).json({ error: 'Forbidden' });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b && typeof b === 'object' ? b : {};

  if (!db.enabled()) return res.status(503).json({ error: 'База недоступна' });
  const tgUser = L.verifyInitData(String(b.initData || ''));
  if (!tgUser) return res.status(401).json({ error: 'Открой приложение через бота в Telegram' });

  try {
    if (b.action === 'me') {
      // Реф. ссылка вида startapp=ref_123 (если приложение открыли по прямой ссылке)
      const sp = tgUser.startParam;
      const refId = sp && sp.startsWith('ref_') ? sp.slice(4) : null;
      const { referred } = await L.ensureUser(tgUser, refId);
      if (referred) await L.notify(refId, `👥 По твоей ссылке пришёл ${L.esc(tgUser.first || 'новый покупатель')}! Когда его первый заказ отправят — твоя скидка вырастет на ${L.DISC_FRIEND}%.`);
      const [u, orders, tickets, username] = await Promise.all([
        L.getUser(tgUser.id), L.userOrders(tgUser.id), db.cmd('HGET', 'raffle:tickets', tgUser.id), botUsername()
      ]);
      const refOpen = Boolean(u.ref && !u.refUsed && L.num(u.orders) === 0);
      return res.status(200).json({
        ok: true,
        user: { id: tgUser.id, first: tgUser.first, last: tgUser.last, username: tgUser.username },
        disc: Math.min(L.num(u.disc), L.DISC_CAP), cap: L.DISC_CAP,
        refPct: refOpen ? L.REF_PCT : 0,
        rules: { order: L.DISC_ORDER, friend: L.DISC_FRIEND, ref: L.REF_PCT },
        tasks: Object.fromEntries(Object.entries(L.TASKS).map(([k, t]) => [k, { done: Boolean(u['task_' + k]), pct: t.pct, title: t.title, url: t.url }])),
        orders, ordersCount: L.num(u.orders),
        invited: L.num(u.invited), bought: L.num(u.refPaidCount), tickets: L.num(tickets),
        refLink: username ? `https://t.me/${username}?start=ref_${tgUser.id}` : ''
      });
    }

    if (b.action === 'task') {
      const r = await L.claimTask(tgUser.id, String(b.task || ''));
      return res.status(r.ok ? 200 : 400).json(r);
    }

    if (b.action === 'quote') {
      const goods = Math.min(Math.max(Number(b.goods) || 0, 0), 200000);
      const q = await L.quote({ tgUser, promoCode: b.promo, goods });
      const asked = L.cleanCode(b.promo);
      return res.status(200).json({ ok: true, pct: q.pct, discount: q.discount, source: q.source, personal: q.personal, refPct: q.refPct, promo: q.promo, promoInvalid: Boolean(asked && !q.promo) });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('app api:', e);
    return res.status(500).json({ error: 'Ошибка сервера' });
  }
};
