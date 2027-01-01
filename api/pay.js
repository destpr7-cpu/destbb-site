// api/pay.js — оплата картой / Apple Pay / Google Pay через plata by mono (интернет-эквайринг monobank).
// POST /api/pay            — создать счёт: { url, orderNumber }. Заказ ждёт в Redis, пока его не оплатят.
// POST /api/pay?hook=1     — уведомление от mono. Телу не верим: статус всегда спрашиваем у mono сами, своим токеном.
// GET  /api/pay?order=DB-… — статус для страницы после оплаты: paid | created | processing | failed.
// Заказ уходит в Telegram один раз и только после подтверждённой оплаты.
// Нужна переменная MONO_TOKEN в Vercel. Показ способа оплаты на сайте включается в data/pay.json ("live": true).
const db = require('./_db');
const ST = require('./_stock');
const S = require('./_orderStatus');
const L = require('./_loyalty');
const O = require('./order');
const { CATALOG } = require('./_catalog');
const LIVE = require('../data/pay.json').live === true;

const SITE = 'https://destbb.com';
const MONO = 'https://api.monobank.ua/api/merchant/invoice/';
const ORIGINS = new Set([SITE, 'https://www.destbb.com']);
const KEEP = 45 * 24 * 3600;      // сколько храним заказ, сек
const VALIDITY = 3600;           // счёт действует час
const UA_SHIP = [80, 115];       // доставка по Украине, если платят сразу
const ORDER_RE = /^DB-\d{6}-\d{4,8}$/;
const key = n => `pay:${n}`;
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

const TXT = {
  ru: { off: 'Оплата картой сейчас недоступна, выберите другой способ', bad: 'Некорректные данные заказа', left: (n, q) => (q > 0 ? `${n}: осталось только ${q} шт. Уменьши количество в корзине.` : `${n}: закончился. Убери его из корзины.`), many: 'Слишком много попыток, подождите 10 минут', err: 'Не удалось открыть оплату, попробуйте ещё раз' },
  uk: { off: 'Оплата карткою зараз недоступна, оберіть інший спосіб', bad: 'Некоректні дані замовлення', left: (n, q) => (q > 0 ? `${n}: залишилося лише ${q} шт. Зменште кількість у кошику.` : `${n}: закінчився. Приберіть його з кошика.`), many: 'Забагато спроб, зачекайте 10 хвилин', err: 'Не вдалося відкрити оплату, спробуйте ще раз' },
  en: { off: 'Card payment is unavailable right now, please choose another method', bad: 'Invalid order details', left: (n, q) => (q > 0 ? `${n}: only ${q} left. Reduce the quantity in your cart.` : `${n}: sold out. Remove it from your cart.`), many: 'Too many attempts, please wait 10 minutes', err: 'Couldn’t open the payment, please try again' }
};
const txt = l => TXT[['uk', 'en'].includes(l) ? l : 'ru'];

async function mono(path, opts = {}) {
  const r = await fetch(MONO + path, { ...opts, headers: { 'X-Token': process.env.MONO_TOKEN, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`mono ${r.status}: ${j.errText || j.errorDescription || j.errCode || ''}`);
  return j;
}
const load = async n => { const v = await db.cmd('GET', key(n)); return v ? JSON.parse(v) : null; };
const save = rec => db.cmd('SET', key(rec.orderNumber), JSON.stringify(rec), 'EX', KEEP);
const itemName = i => i.name.replace(/ ·.*$/, '') + (/см|one size/i.test(i.size) ? '' : ` ${i.size}`);

// Строки счёта в копейках. Скидку раскладываем по товарам так, чтобы сумма строк точно равнялась сумме платежа.
function basket(items, subtotal, discount, ship) {
  const out = [];
  const push = (name, code, qty, sum) => { if (qty > 0) out.push({ name, qty, sum, total: sum * qty, unit: 'шт.', code }); };
  let rest = discount * 100;
  items.forEach((i, k) => {
    const full = i.unit * i.qty * 100;
    const cut = k === items.length - 1 ? rest : Math.round(full * discount / subtotal);
    rest -= cut;
    const total = full - cut, unit = Math.floor(total / i.qty), extra = total - unit * i.qty;
    push(itemName(i), `${i.id}-${i.size}`, i.qty - (extra ? 1 : 0), unit);
    if (extra) push(itemName(i), `${i.id}-${i.size}`, 1, unit + extra);
  });
  if (ship) push('Доставка Новою поштою', 'delivery', 1, ship * 100);
  return out;
}

async function tgSend(text, buttons) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(buttons ? { reply_markup: S.keyboard({ status: 'new', ttn: null, paid: false }) } : {}) })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error('telegram: ' + (j.description || r.status));
}

async function create(req, res) {
  let o = req.body;
  if (typeof o === 'string') { try { o = JSON.parse(o); } catch { o = null; } }
  const t = txt(o && o.lang);
  if (!o || typeof o !== 'object') return res.status(400).json({ error: t.bad });
  if (!process.env.MONO_TOKEN || !db.enabled() || (!LIVE && o.test !== true)) return res.status(503).json({ error: t.off });
  if (o.shipping !== 'ua') return res.status(400).json({ error: t.bad });
  const d = o.delivery && typeof o.delivery === 'object' ? o.delivery : {};
  if (['name', 'phone', 'city', 'branch', 'telegram'].some(k => !clip(d[k], 100))) return res.status(400).json({ error: t.bad });
  const items = O.normalizeCart(o.cart);
  if (!items) return res.status(400).json({ error: t.bad });

  const ip = clip(String(req.headers['x-forwarded-for'] || '').split(',')[0], 60) || 'x';
  const tries = await db.cmd('INCR', `payrl:${ip}`);
  if (Number(tries) === 1) await db.cmd('EXPIRE', `payrl:${ip}`, 600);
  if (Number(tries) > 15) return res.status(429).json({ error: t.many });

  // Наличие проверяем сейчас, а списываем после оплаты: брошенный счёт не держит товар
  const stock = await ST.getAll(), need = {};
  for (const i of items) { const f = ST.field(i.id, i.size); (need[f] = need[f] || { qty: 0, item: i }).qty += i.qty; }
  for (const [f, n] of Object.entries(need)) if (f in stock && stock[f] < n.qty) return res.status(409).json({ error: t.left(itemName(n.item), stock[f]) });

  const subtotal = items.reduce((s, i) => s + i.unit * i.qty, 0);
  const ship = o.shippingPayment === 'now' ? (UA_SHIP.includes(Number(o.shippingCost)) ? Number(o.shippingCost) : UA_SHIP[0]) : 0;
  const tgUser = o.tgInitData ? L.verifyInitData(String(o.tgInitData)) : null;
  const q = await L.quote({ tgUser, promoCode: o.promo, goods: subtotal });
  // Пока оплата не включена для всех, проверяем её на 1 грн: склад и скидки не трогаем
  const total = LIVE ? subtotal - q.discount - q.bonusUse + ship : 1;
  if (!(total > 0)) return res.status(400).json({ error: t.bad });

  let orderNumber;
  for (let k = 0; k < 5 && !orderNumber; k++) { const n = O.makeOrderNumber(); if (await db.cmd('SET', key(n), '{}', 'NX', 'EX', 600)) orderNumber = n; }
  if (!orderNumber) throw new Error('order number');
  const clean = Object.fromEntries(['name', 'phone', 'city', 'branch', 'telegram', 'email', 'comment'].map(k => [k, clip(d[k], 180)]));
  const rec = { orderNumber, state: 'created', items, subtotal, ship, total, q, tgUser, d: clean, lang: S.LANGS[o.lang] ? o.lang : 'ru', test: !LIVE };
  const inv = await mono('create', { method: 'POST', body: JSON.stringify({
    amount: total * 100, ccy: 980, validity: VALIDITY, paymentType: 'debit',
    merchantPaymInfo: { reference: orderNumber, destination: `Оплата замовлення ${orderNumber}, dest.bb`, comment: `Замовлення ${orderNumber}`, basketOrder: LIVE ? basket(items, subtotal, q.discount + q.bonusUse, ship) : [{ name: 'Тестова оплата', qty: 1, sum: 100, total: 100, unit: 'шт.', code: 'test' }] },
    redirectUrl: `${SITE}/?pay=${orderNumber}`, webHookUrl: `${SITE}/api/pay?hook=1`
  }) });
  if (!inv.invoiceId || !/^https:\/\/[\w.-]+\.(monobank\.ua|mbnk\.biz)\//.test(String(inv.pageUrl))) throw new Error('mono: bad invoice response');
  rec.invoiceId = inv.invoiceId;
  await save(rec);
  return res.status(200).json({ ok: true, url: inv.pageUrl, orderNumber });
}

// Оплачено: списываем товар, шлём заказ в Telegram, письмо клиенту
async function complete(rec, info) {
  let notes = [], stockLines = '';
  try {
    if (!rec.reserved && !rec.test) {
      const r = await ST.reserve(rec.items);
      if (r.ok) { rec.reserved = r.taken; rec.left = r.left; await save(rec); }
      else notes.push('⚠️ <b>Оплачено, но на складе не хватает:</b> ' + L.esc(r.field.replace('|', ' ')) + `, осталось ${r.left}. Напиши клиенту.`);
    }
    stockLines = O.stockLines(rec.left);
  } catch (e) { console.error('pay stock failed:', e.message); notes.push('⚠️ Остатки не списались, поправь в админке'); }
  if (rec.test) notes.push('🧪 <b>ПРОБНЫЙ ЗАКАЗ, НЕ ОТПРАВЛЯТЬ.</b> Списана 1 грн, склад не тронут');
  const sb = S.statusBlock({ status: 'new', ttn: null, paid: false });
  let msg = O.buildOrderMessage({ orderNumber: rec.orderNumber, isRequest: false, isUa: true, mismatch: false, items: rec.items, d: rec.d, o: { payment: 'mono', lang: rec.lang }, subtotal: rec.subtotal, shippingCost: rec.ship, total: rec.total, q: rec.q, tgUser: rec.tgUser });
  const extra = [notes.join('\n'), stockLines].filter(Boolean).join('\n\n');
  if (extra) msg = msg.replace(sb, () => '\n\n' + extra + sb);
  await tgSend(msg, true);
  rec.state = 'paid'; rec.paidAt = Date.now(); rec.pan = info && info.maskedPan;
  await save(rec);
  const itemsText = rec.items.map(i => `${itemName(i)} ×${i.qty}`).join(', ');
  try { if (!rec.test && (rec.tgUser || rec.q.promo)) await L.commitOrder({ orderNumber: rec.orderNumber, tgUser: rec.tgUser, q: rec.q, goods: rec.subtotal, total: rec.total, phone: rec.d.phone, itemsText, shipLabel: 'Новая почта, Украина' }); }
  catch (e) { console.error('pay loyalty failed:', e.message); }
  try { await require('./_mailer').sendAcceptedMail({ email: rec.d.email, number: rec.orderNumber, name: rec.d.name, isUa: true, items: rec.items.map(i => `${itemName(i)} × ${i.qty}`), total: rec.total, lang: rec.lang }); }
  catch (e) { console.error('pay mail failed:', e.message); }
}

// Сверяем заказ с mono. Повторные уведомления ничего не дублируют.
async function settle(orderNumber) {
  let rec = await load(orderNumber);
  if (!rec || !rec.invoiceId) return 'unknown';
  if (rec.state === 'reversed') return 'failed';
  const st = await mono(`status?invoiceId=${encodeURIComponent(rec.invoiceId)}`);
  if (rec.state === 'paid' && st.status !== 'reversed') return 'paid';
  if (st.status === 'success' || st.status === 'reversed') {
    if (Number(st.amount) !== rec.total * 100 || Number(st.ccy) !== 980) { console.error('pay amount mismatch', orderNumber, st.amount, st.ccy); return 'processing'; }
    const lock = `paylock:${orderNumber}`;
    if (!(await db.cmd('SET', lock, '1', 'NX', 'EX', 60))) return 'processing';
    try {
      rec = await load(orderNumber);
      if (st.status === 'success' && rec.state === 'created') await complete(rec, st.paymentInfo);
      if (st.status === 'reversed' && rec.state === 'paid') { await tgSend(`↩️ <b>Возврат денег по заказу</b> <code>${orderNumber}</code> прошёл через mono. Товар на склад верни в админке, если он у тебя.`); rec.state = 'reversed'; await save(rec); }
    } finally { await db.cmd('DEL', lock); }
    return st.status === 'success' ? 'paid' : 'failed';
  }
  if (st.status === 'failure' || st.status === 'expired') return 'failed';
  return st.status === 'created' ? 'created' : 'processing';
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const q = req.query || {};
  try {
    if (req.method === 'GET') {
      const n = String(q.order || '');
      if (!ORDER_RE.test(n) || !process.env.MONO_TOKEN) return res.status(404).json({ status: 'unknown' });
      return res.status(200).json({ status: await settle(n) });
    }
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    if (q.hook) {
      let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
      const n = String((b && b.reference) || '');
      if (ORDER_RE.test(n)) await settle(n);
      return res.status(200).json({ ok: true });
    }
    const origin = req.headers.origin;
    if (origin && !ORIGINS.has(origin)) return res.status(403).json({ error: 'Forbidden' });
    return await create(req, res);
  } catch (e) {
    console.error('pay:', e.message);
    if (req.method === 'GET') return res.status(200).json({ status: 'processing' });
    return res.status(500).json({ error: txt(req.body && req.body.lang).err });
  }
};
module.exports.basket = basket;
