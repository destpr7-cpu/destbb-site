// api/_loyalty.js — личная скидка, рефералка, промокоды, задания. Общая логика для бота, приложения и заказов.
// Файл начинается с "_", поэтому Vercel НЕ делает из него отдельный эндпоинт.

const crypto = require('crypto');
const db = require('./_db');

// ---------- Настройки программы ----------
const REF_PCT = 10;          // скидка новичку по ссылке друга (на первый заказ)
const DISC_ORDER = 5;        // +% личной скидки за каждый отправленный заказ
const DISC_FRIEND = 5;       // +% тому, чей друг сделал первый заказ
const DISC_CAP = 20;         // потолок личной скидки
const TASKS = {
  tg: { pct: 1, title: 'Подписка на Telegram-канал', url: 'https://t.me/dest_bb', channel: '@dest_bb' },
  ig: { pct: 1, title: 'Подписка на Instagram', url: 'https://instagram.com/dest.bb' }
};
const INITDATA_MAX_AGE = 7 * 24 * 3600; // сек

const SHOP_TOKEN = () => process.env.SHOP_BOT_TOKEN || '';
const num = v => Number(v) || 0;
const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const normPhone = p => String(p || '').replace(/\D/g, '').slice(-9); // последние 9 цифр — без кода страны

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
  return {
    id: String(user.id), first: String(user.first_name || '').slice(0, 64), last: String(user.last_name || '').slice(0, 64),
    username: String(user.username || '').slice(0, 64), startParam: String(params.get('start_param') || '').slice(0, 64)
  };
}

// ---------- Пользователи ----------
const ukey = id => `u:${id}`;
async function getUser(id) { return id ? db.hgetall(ukey(id)) : {}; }

// Регистрируем пользователя (из /start бота или из приложения). Реферер ставится только при первом входе.
async function ensureUser({ id, first, username }, refId) {
  const key = ukey(id);
  const isNew = (await db.cmd('HSETNX', key, 'created', String(Date.now()))) === 1;
  await db.cmd('HSET', key, 'first', first || '', 'username', username || '');
  await db.cmd('SADD', 'users', String(id));
  let referred = false;
  if (isNew && refId && String(refId) !== String(id) && /^\d{3,20}$/.test(String(refId))) {
    if (await db.cmd('EXISTS', ukey(refId))) {
      await db.cmd('HSET', key, 'ref', String(refId));
      await db.cmd('HINCRBY', ukey(refId), 'invited', 1);
      referred = true;
    }
  }
  return { isNew, referred };
}

// Добавить % личной скидки с учётом потолка. Возвращает сколько реально добавилось.
async function addDisc(id, pct) {
  const u = await getUser(id);
  const cur = num(u.disc);
  const add = Math.max(0, Math.min(pct, DISC_CAP - cur));
  if (add > 0) await db.cmd('HINCRBY', ukey(id), 'disc', String(add));
  return { add, total: cur + add };
}

// ---------- Промокоды ----------
const cleanCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9А-ЯЁІЇЄҐ_-]/g, '').slice(0, 24);
async function getPromo(code) {
  const c = cleanCode(code);
  if (!c) return null;
  const p = await db.hgetall(`promo:${c}`);
  if (!p.pct) return null;
  if (num(p.until) && Date.now() > num(p.until)) return null;
  if (p.left === '0') return null;
  return { code: c, pct: Math.min(Math.max(num(p.pct), 1), 90) };
}

// ---------- Расчёт скидки ----------
// Скидки не складываются: берётся бо́льшая из (личная, реф. на первый заказ, промокод).
async function quote({ tgUser, promoCode, goods }) {
  const out = { refPct: 0, personal: 0, promo: null, pct: 0, discount: 0, bonusUse: 0, source: '' };
  if (!db.enabled()) return out;
  let user = {};
  if (tgUser) user = await getUser(tgUser.id);
  if (tgUser && user.ref && !user.refUsed && num(user.orders) === 0) out.refPct = REF_PCT;
  out.personal = tgUser ? Math.min(num(user.disc), DISC_CAP) : 0;
  if (promoCode) out.promo = await getPromo(promoCode);
  const promoPct = out.promo ? out.promo.pct : 0;
  out.pct = Math.max(out.refPct, out.personal, promoPct);
  if (out.pct > 0) out.source = promoPct === out.pct ? 'promo' : (out.refPct === out.pct ? 'ref' : 'personal');
  out.discount = Math.round(goods * out.pct / 100);
  return out;
}

// После успешной отправки заказа: гасим промокод/реф. скидку, сохраняем заказ в профиль
async function commitOrder({ orderNumber, tgUser, q, goods, total, phone, itemsText, shipLabel }) {
  if (!db.enabled()) return;
  const okey = `order:${orderNumber}`;
  const cmds = [
    ['HSET', okey, 'tg', tgUser ? tgUser.id : '', 'goods', String(goods), 'discount', String(q.discount),
      'pct', String(q.pct), 'source', q.source || '', 'promo', q.promo ? q.promo.code : '',
      'total', String(total || 0), 'items', String(itemsText || '').slice(0, 400), 'ship', String(shipLabel || ''),
      'phone', normPhone(phone), 'status', 'new', 'created', String(Date.now())],
    ['EXPIRE', okey, String(365 * 24 * 3600)]
  ];
  if (tgUser) {
    cmds.push(['LPUSH', `uorders:${tgUser.id}`, orderNumber], ['LTRIM', `uorders:${tgUser.id}`, '0', '29']);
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

// Статус и ТТН из бота заказов → в профиль покупателя
async function syncOrder(orderNumber, state) {
  if (!db.enabled() || !orderNumber) return;
  const okey = `order:${orderNumber}`;
  const o = await db.hgetall(okey);
  if (!o.created) return;
  await db.cmd('HSET', okey, 'status', state.status || 'new', 'ttn', state.ttn || '');
  // Новый трек — сразу пишем покупателю в бота
  if (o.tg && state.ttn && state.ttn !== o.ttn) {
    await notify(o.tg, `🏷 Для заказа <code>${esc(orderNumber)}</code> создан трек:\n<code>${esc(state.ttn)}</code>\n\nСтатус и трек всегда есть во вкладке «Заказы» в приложении.`);
  }
}

async function userOrders(id) {
  const nums = (await db.cmd('LRANGE', `uorders:${id}`, '0', '29')) || [];
  if (!nums.length) return [];
  const rows = await db.pipeline(nums.map(n => ['HGETALL', `order:${n}`]));
  return nums.map((n, i) => {
    const o = db.toObj(rows[i]);
    return o.created ? { num: n, status: o.status || 'new', ttn: o.ttn || '', total: num(o.total), items: o.items || '', ship: o.ship || '', created: num(o.created), pct: num(o.pct) } : null;
  }).filter(Boolean);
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

// Заказ помечен «🟢 Отправлено»: +5% покупателю, +5% пригласившему (один раз за друга)
async function awardOrder(orderNumber) {
  if (!db.enabled() || !orderNumber) return null;
  const okey = `order:${orderNumber}`;
  const order = await db.hgetall(okey);
  if (!order.created || !order.tg) return null;
  if ((await db.cmd('HSETNX', okey, 'awarded', String(Date.now()))) !== 1) return { already: true };

  const buyerId = order.tg;
  await db.pipeline([['HINCRBY', ukey(buyerId), 'orders', '1'], ['HINCRBY', ukey(buyerId), 'spent', String(num(order.total))]]);
  const r = await addDisc(buyerId, DISC_ORDER);
  const result = { buyerAdd: r.add, buyerTotal: r.total, refAdd: 0 };
  await notify(buyerId, `📦 Заказ <code>${esc(orderNumber)}</code> отправлен!` +
    (r.add ? `\n🔥 Твоя личная скидка выросла до <b>${r.total}%</b> (+${r.add}%). Действует на все следующие заказы.` : `\n🔥 У тебя максимальная личная скидка — ${r.total}%.`));

  const buyer = await getUser(buyerId);
  if (buyer.ref && !buyer.refPaid) {
    const referrer = await getUser(buyer.ref);
    const samePerson = order.phone && referrer.phone && order.phone === referrer.phone;
    await db.cmd('HSET', ukey(buyerId), 'refPaid', samePerson ? 'blocked' : '1');
    if (samePerson) result.refBlocked = true;
    else if (referrer.created) {
      await db.pipeline([['HINCRBY', ukey(buyer.ref), 'refPaidCount', '1'], ['HINCRBY', 'raffle:tickets', String(buyer.ref), '1']]);
      const rr = await addDisc(buyer.ref, DISC_FRIEND);
      result.refAdd = rr.add; result.referrer = buyer.ref;
      await notify(buyer.ref, `🎉 ${buyer.first ? esc(buyer.first) : 'Твой друг'} сделал(а) первый заказ по твоей ссылке!` +
        (rr.add ? `\n🔥 Твоя личная скидка: <b>${rr.total}%</b> (+${rr.add}%)` : '') + '\n🎟 +1 билет в розыгрыш.');
    }
  }
  return result;
}

// ---------- Задания ----------
async function claimTask(id, task) {
  const t = TASKS[task];
  if (!t) return { ok: false, error: 'Нет такого задания' };
  const flag = `task_${task}`;
  const u = await getUser(id);
  if (u[flag]) return { ok: true, already: true, total: num(u.disc) };
  if (task === 'tg') {
    const r = await fetch(`https://api.telegram.org/bot${SHOP_TOKEN()}/getChatMember`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: t.channel, user_id: Number(id) })
    }).then(r => r.json()).catch(() => ({}));
    if (!r.ok) return { ok: false, error: 'Не получилось проверить подписку. Попробуй позже.', setup: true };
    if (!['member', 'administrator', 'creator', 'restricted'].includes(r.result && r.result.status)) {
      return { ok: false, error: 'Подписки пока не видно. Подпишись на канал и нажми «Проверить» ещё раз.' };
    }
  }
  if ((await db.cmd('HSETNX', ukey(id), flag, String(Date.now()))) !== 1) return { ok: true, already: true, total: num(u.disc) };
  const r = await addDisc(id, t.pct);
  return { ok: true, add: r.add, total: r.total };
}

module.exports = {
  REF_PCT, DISC_ORDER, DISC_FRIEND, DISC_CAP, TASKS,
  verifyInitData, getUser, ensureUser, addDisc, getPromo, cleanCode, quote, commitOrder, syncOrder, userOrders,
  awardOrder, claimTask, notify, esc, num
};
