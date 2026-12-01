// api/_loyalty.js — бонусы, рефералка и промокоды. Общая логика для бота, сайта и заказов.
// Файл начинается с "_", поэтому Vercel НЕ делает из него отдельный эндпоинт.

const crypto = require('crypto');
const db = require('./_db');

// ---------- Настройки программы ----------
const REF_PCT = 10;           // скидка новому покупателю, пришедшему по ссылке (первый заказ)
const REF_REWARD = 100;       // бонусов (грн) тому, кто пригласил — после отправки заказа друга
const CASHBACK_PCT = 7;       // кешбэк бонусами с оплаченных товаров
const MAX_BONUS_SHARE = 0.3;  // бонусами можно закрыть не больше 30% суммы товаров
const INITDATA_MAX_AGE = 7 * 24 * 3600; // сек

const SHOP_TOKEN = () => process.env.SHOP_BOT_TOKEN || '';

// ---------- Telegram WebApp initData ----------
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
function verifyInitData(initData) {
  const token = SHOP_TOKEN();
  if (!token || typeof initData !== 'string' || initData.length < 20 || initData.length > 4096) return null;
  let params;
  try { params = new URLSearchParams(initData); } catch { return null; }
  const hash = params.get('hash');
  if (!hash || !/^[a-f0-9]{64}$/.test(hash)) return null;
  params.delete('hash');
  const dataCheck = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  const calc = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
  if (!crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(hash, 'hex'))) return null;
  const authDate = Number(params.get('auth_date')) || 0;
  if (!authDate || Date.now() / 1000 - authDate > INITDATA_MAX_AGE) return null;
  let user;
  try { user = JSON.parse(params.get('user') || 'null'); } catch { user = null; }
  if (!user || !Number.isSafeInteger(user.id)) return null;
  return { id: String(user.id), first: String(user.first_name || '').slice(0, 64), username: String(user.username || '').slice(0, 64) };
}

// ---------- Пользователи ----------
const ukey = id => `u:${id}`;
async function getUser(id) { return id ? db.hgetall(ukey(id)) : {}; }

// Регистрируем пользователя (из /start бота или из Mini App). Реферер ставится только при первом входе.
async function ensureUser({ id, first, username }, refId) {
  const key = ukey(id);
  const isNew = (await db.cmd('HSETNX', key, 'created', String(Date.now()))) === 1;
  const fields = ['first', first || '', 'username', username || ''];
  await db.cmd('HSET', key, ...fields);
  await db.cmd('SADD', 'users', String(id));
  let referred = false;
  if (isNew && refId && String(refId) !== String(id) && /^\d{3,20}$/.test(String(refId))) {
    const refExists = await db.cmd('EXISTS', ukey(refId));
    if (refExists) {
      await db.cmd('HSET', key, 'ref', String(refId));
      await db.cmd('HINCRBY', ukey(refId), 'invited', 1);
      referred = true;
    }
  }
  return { isNew, referred };
}

const num = v => Number(v) || 0;
const normPhone = p => String(p || '').replace(/\D/g, '').slice(-9); // последние 9 цифр — без кода страны

// ---------- Промокоды ----------
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9А-ЯЁІЇЄҐ_-]/g, '').slice(0, 24);
async function getPromo(code) {
  const c = cleanCode(code);
  if (!c) return null;
  const p = await db.hgetall(`promo:${c}`);
  if (!p.pct) return null;
  if (num(p.until) && Date.now() > num(p.until)) return null;
  if (p.left !== undefined && num(p.left) === 0 && p.left !== '-1') return null;
  return { code: c, pct: Math.min(Math.max(num(p.pct), 1), 90) };
}

// ---------- Расчёт скидок для корзины ----------
// Скидки не складываются: берётся бо́льшая из (реф. скидка на первый заказ, промокод). Бонусы — сверху.
async function quote({ tgUser, promoCode, useBonus, goods }) {
  const out = { refPct: 0, promo: null, pct: 0, discount: 0, balance: 0, bonusMax: 0, bonusUse: 0, source: '' };
  if (!db.enabled()) return out;
  let user = {};
  if (tgUser) user = await getUser(tgUser.id);
  if (tgUser && user.ref && !user.refUsed && num(user.orders) === 0) out.refPct = REF_PCT;
  if (promoCode) out.promo = await getPromo(promoCode);
  const promoPct = out.promo ? out.promo.pct : 0;
  out.pct = Math.max(out.refPct, promoPct);
  out.source = out.pct === 0 ? '' : (promoPct >= out.refPct ? 'promo' : 'ref');
  out.discount = Math.round(goods * out.pct / 100);
  out.balance = tgUser ? Math.max(num(user.balance), 0) : 0;
  out.bonusMax = Math.min(out.balance, Math.floor((goods - out.discount) * MAX_BONUS_SHARE));
  out.bonusUse = useBonus ? out.bonusMax : 0;
  return out;
}

// После успешной отправки заказа: списываем бонусы, гасим промокод, запоминаем заказ
async function commitOrder({ orderNumber, tgUser, q, goods, phone }) {
  if (!db.enabled()) return;
  const cmds = [];
  const paidGoods = Math.max(goods - q.discount - q.bonusUse, 0);
  cmds.push(['HSET', `order:${orderNumber}`,
    'tg', tgUser ? tgUser.id : '', 'goods', String(goods), 'discount', String(q.discount),
    'bonus', String(q.bonusUse), 'paidGoods', String(paidGoods), 'phone', normPhone(phone),
    'source', q.source || '', 'promo', q.promo ? q.promo.code : '', 'created', String(Date.now())]);
  cmds.push(['EXPIRE', `order:${orderNumber}`, String(180 * 24 * 3600)]);
  if (tgUser) {
    if (q.bonusUse > 0) cmds.push(['HINCRBY', ukey(tgUser.id), 'balance', String(-q.bonusUse)]);
    if (q.source === 'ref') cmds.push(['HSET', ukey(tgUser.id), 'refUsed', '1']);
    if (phone) cmds.push(['HSET', ukey(tgUser.id), 'phone', normPhone(phone)]);
  }
  if (q.source === 'promo' && q.promo) {
    const left = await db.cmd('HGET', `promo:${q.promo.code}`, 'left');
    if (left !== null && left !== '-1') cmds.push(['HINCRBY', `promo:${q.promo.code}`, 'left', '-1']);
    cmds.push(['HINCRBY', `promo:${q.promo.code}`, 'used', '1']);
  }
  await db.pipeline(cmds);
}

// ---------- Сообщения покупателю через бота магазина ----------
async function notify(tgId, text, extra = {}) {
  const token = SHOP_TOKEN();
  if (!token || !tgId) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: tgId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra })
    });
    const j = await r.json().catch(() => ({}));
    return !!j.ok;
  } catch { return false; }
}

// Когда заказ помечен «🟢 Отправлено»: кешбэк покупателю + бонус пригласившему (один раз)
async function awardOrder(orderNumber) {
  if (!db.enabled() || !orderNumber) return null;
  const okey = `order:${orderNumber}`;
  const order = await db.hgetall(okey);
  if (!order.created || !order.tg) return null;
  const first = await db.cmd('HSETNX', okey, 'awarded', String(Date.now()));
  if (first !== 1) return { already: true };

  const result = { cashback: 0, refReward: 0 };
  const buyerId = order.tg;
  const cashback = Math.floor(num(order.paidGoods) * CASHBACK_PCT / 100);
  await db.pipeline([
    ['HINCRBY', ukey(buyerId), 'balance', String(cashback)],
    ['HINCRBY', ukey(buyerId), 'orders', '1'],
    ['HINCRBY', ukey(buyerId), 'spent', String(num(order.paidGoods))]
  ]);
  result.cashback = cashback;
  if (cashback > 0) await notify(buyerId, `📦 Заказ <code>${orderNumber}</code> отправлен!\n💰 Начислено <b>${cashback} бонусов</b> (${CASHBACK_PCT}% кешбэк). Ими можно оплатить часть следующего заказа.`);

  // Реферальная награда — только за первый отправленный заказ приглашённого
  const buyer = await getUser(buyerId);
  if (buyer.ref && !buyer.refPaid) {
    const referrer = await getUser(buyer.ref);
    const samePerson = order.phone && referrer.phone && order.phone === referrer.phone;
    await db.cmd('HSET', ukey(buyerId), 'refPaid', samePerson ? 'blocked' : '1');
    if (!samePerson && referrer.created) {
      await db.pipeline([
        ['HINCRBY', ukey(buyer.ref), 'balance', String(REF_REWARD)],
        ['HINCRBY', ukey(buyer.ref), 'refPaidCount', '1'],
        ['HINCRBY', 'raffle:tickets', String(buyer.ref), '1']
      ]);
      result.refReward = REF_REWARD;
      result.referrer = buyer.ref;
      const who = buyer.first ? esc(buyer.first) : 'Твой друг';
      await notify(buyer.ref, `🎉 ${who} сделал(а) первый заказ по твоей ссылке!\n💰 Тебе начислено <b>${REF_REWARD} бонусов</b> и 🎟 1 билет в розыгрыш.`);
    } else if (samePerson) {
      result.refBlocked = true;
    }
  }
  return result;
}

const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

module.exports = {
  REF_PCT, REF_REWARD, CASHBACK_PCT, MAX_BONUS_SHARE,
  verifyInitData, getUser, ensureUser, getPromo, cleanCode, quote, commitOrder, awardOrder, notify, esc, num
};
