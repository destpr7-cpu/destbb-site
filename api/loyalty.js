// api/loyalty.js — для сайта: бонусы/реф. скидка пользователя Telegram и проверка промокода.
// POST { initData?, promo?, goods } → расчёт скидок. Цены и суммы всё равно перепроверяет /api/order.

const L = require('./_loyalty');
const db = require('./_db');

const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || 'https://destbb.com,https://www.destbb.com').split(',').map(s => s.trim())
);
const VERCEL_PREVIEW = /^https:\/\/[a-z0-9-]+\.vercel\.app$/;

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin) && !VERCEL_PREVIEW.test(origin)) return res.status(403).json({ error: 'Forbidden' });

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b && typeof b === 'object' ? b : {};

  if (!db.enabled()) return res.status(200).json({ ok: true, enabled: false });
  try {
    const tgUser = b.initData ? L.verifyInitData(String(b.initData)) : null;
    if (tgUser) await L.ensureUser(tgUser, null);
    const goods = Math.min(Math.max(Number(b.goods) || 0, 0), 200000);
    const q = await L.quote({ tgUser, promoCode: b.promo, useBonus: true, goods });
    const promoAsked = L.cleanCode(b.promo);
    return res.status(200).json({
      ok: true, enabled: true,
      tg: Boolean(tgUser), first: tgUser ? tgUser.first : '',
      balance: q.balance, bonusMax: q.bonusMax,
      refPct: q.refPct,
      promo: q.promo, promoInvalid: Boolean(promoAsked && !q.promo),
      pct: q.pct, discount: q.discount, source: q.source,
      cashbackPct: L.CASHBACK_PCT, maxShare: L.MAX_BONUS_SHARE
    });
  } catch (e) {
    console.error('loyalty:', e.message);
    return res.status(200).json({ ok: false, enabled: true });
  }
};
