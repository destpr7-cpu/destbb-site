// api/shop.js — webhook бота для покупателей (SHOP_BOT_TOKEN).
//
// Покупатели:  /start (в т.ч. по реф. ссылке ?start=ref_<id>), кнопка «🛍 Магазин» (Mini App = сайт),
//              «🔥 Моя скидка», «👥 Пригласить друга».
// Админ:       /admin — список команд (промокоды, бонусы, рассылка, розыгрыш, статистика).
//
// После деплоя один раз открыть: https://destbb.com/api/shop?setup=1

const crypto = require('crypto');
const db = require('./_db');
const L = require('./_loyalty');

const SITE = process.env.SITE_URL || 'https://destbb.com';
const APP_URL = SITE + '/app';

async function tg(method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${process.env.SHOP_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  return r.json().catch(() => ({}));
}

let cachedUsername = process.env.SHOP_BOT_USERNAME || '';
async function botUsername() {
  if (cachedUsername) return cachedUsername;
  const j = await tg('getMe', {});
  cachedUsername = (j.result && j.result.username) || '';
  return cachedUsername;
}

function adminIds() {
  const ids = String(process.env.SHOP_ADMIN_IDS || '').split(/[,\s]+/).filter(Boolean);
  const chat = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (/^\d+$/.test(chat)) ids.push(chat); // личный чат владельца, куда приходят заказы
  return new Set(ids);
}

const esc = L.esc;
const num = L.num;

const MAIN_KB = {
  keyboard: [
    [{ text: '🛍 Открыть магазин', web_app: { url: APP_URL } }],
    [{ text: '🔥 Моя скидка' }, { text: '👥 Пригласить друга' }]
  ],
  resize_keyboard: true, is_persistent: true
};

const say = (chatId, text, extra = {}) =>
  tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

async function refLink(id) {
  const u = await botUsername();
  return u ? `https://t.me/${u}?start=ref_${id}` : '';
}

// ---------- Ответы покупателю ----------
async function sendWelcome(chatId, first, referred) {
  const lines = [
    `Привет${first ? ', ' + esc(first) : ''}! Это магазин <b>DEST BB</b> 🖤`,
    '',
    '🛍 Жми «Открыть магазин» — каталог, корзина и оформление прямо в Telegram.',
    '',
    '🔥 <b>Личная скидка копится навсегда:</b>',
    `• каждый отправленный заказ — +${L.DISC_ORDER}%`,
    `• подписка на Telegram и Instagram — по +1%`,
    `• друг купил по твоей ссылке — +${L.DISC_FRIEND}%`,
    `до ${L.DISC_CAP}% на всё.`
  ];
  if (referred) lines.push('', `🎁 Ты пришёл по ссылке друга — на первый заказ у тебя <b>−${L.REF_PCT}%</b>. Применится сама в магазине.`);
  return say(chatId, lines.join('\n'), { reply_markup: MAIN_KB });
}

async function sendBonus(chatId, id) {
  const u = await L.getUser(id);
  const disc = Math.min(num(u.disc), L.DISC_CAP);
  const lines = [
    `🔥 Твоя личная скидка: <b>${disc}%</b> из ${L.DISC_CAP}%`,
    `📦 Заказов: ${num(u.orders)}`,
    `👥 Приглашено: ${num(u.invited)} · купили: ${num(u.refPaidCount)}`,
    '',
    'Задания и прогресс — во вкладке «Скидка» в магазине.'
  ];
  if (u.ref && !u.refUsed && num(u.orders) === 0) lines.push(`🎁 На первый заказ у тебя −${L.REF_PCT}% по ссылке друга.`);
  return say(chatId, lines.join('\n'), { reply_markup: { inline_keyboard: [[{ text: '🔥 Открыть «Скидка»', web_app: { url: APP_URL + '?tab=discount' } }]] } });
}

async function sendRef(chatId, id) {
  const link = await refLink(id);
  const shareText = `Шарфы и лонги DEST BB — по моей ссылке −${L.REF_PCT}% на первый заказ`;
  const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`;
  return say(chatId, [
    '👥 <b>Твоя ссылка для друзей:</b>',
    `<code>${esc(link)}</code>`,
    '',
    `Друг получает <b>−${L.REF_PCT}%</b> на первый заказ.`,
    `Ты получаешь <b>+${L.DISC_FRIEND}% к личной скидке</b> и 🎟 билет в розыгрыш, когда его первый заказ отправят.`
  ].join('\n'), { reply_markup: { inline_keyboard: [[{ text: '📤 Отправить другу', url: share }]] } });
}

// ---------- Админ ----------
const ADMIN_HELP = [
  '<b>Команды админа</b>',
  '/stats — статистика',
  '/promo КОД ПРОЦЕНТ [КОЛ-ВО] [ДНЕЙ] — создать промокод',
  '   напр. <code>/promo DROP15 15 50 7</code> (15%, 50 раз, 7 дней)',
  '/promos — список промокодов',
  '/delpromo КОД — удалить промокод',
  '/user ID — инфо о покупателе',
  '/adddisc ID ПРОЦЕНТ — добавить (или с минусом — убрать) личную скидку',
  '/broadcast — ответь этой командой на любое сообщение, чтобы разослать его всем',
  '/raffle — разыграть приз среди билетов',
  '/raffle_reset — обнулить билеты',
  '/myid — твой Telegram ID'
].join('\n');

async function handleAdmin(m, cmd, args) {
  const chatId = m.chat.id;
  if (cmd === '/admin') return say(chatId, ADMIN_HELP);

  if (cmd === '/stats') {
    const [users, promos, tickets] = await db.pipeline([['SCARD', 'users'], ['KEYS', 'promo:*'], ['HVALS', 'raffle:tickets']]);
    const t = (tickets || []).reduce((s, v) => s + num(v), 0);
    return say(chatId, `👤 Пользователей бота: <b>${num(users)}</b>\n🎟 Билетов в розыгрыше: ${t}\n🏷 Промокодов: ${(promos || []).length}`);
  }

  if (cmd === '/promo') {
    const code = L.cleanCode(args[0]);
    const pct = Math.round(num(args[1]));
    const uses = args[2] !== undefined ? Math.round(num(args[2])) : -1;
    const days = args[3] !== undefined ? num(args[3]) : 0;
    if (!code || pct < 1 || pct > 90) return say(chatId, 'Формат: <code>/promo КОД ПРОЦЕНТ [КОЛ-ВО] [ДНЕЙ]</code>\nнапр. <code>/promo DROP15 15 50 7</code>');
    const until = days > 0 ? Date.now() + days * 86400000 : 0;
    await db.cmd('HSET', `promo:${code}`, 'pct', String(pct), 'left', String(uses > 0 ? uses : -1), 'until', String(until), 'used', '0');
    return say(chatId, `✅ Промокод <code>${code}</code>: −${pct}%` +
      (uses > 0 ? `, ${uses} использований` : ', без лимита') +
      (until ? `, до ${new Date(until).toLocaleDateString('ru-RU', { timeZone: 'Europe/Kyiv' })}` : ', бессрочно') +
      '\nВводится на сайте при оформлении. Не складывается с реф. скидкой (берётся бо́льшая).');
  }

  if (cmd === '/promos') {
    const keys = await db.cmd('KEYS', 'promo:*');
    if (!keys || !keys.length) return say(chatId, 'Промокодов нет. Создай: <code>/promo КОД 10</code>');
    const rows = await db.pipeline(keys.map(k => ['HGETALL', k]));
    const lines = keys.map((k, i) => {
      const p = db.toObj(rows[i]);
      const left = p.left === '-1' ? '∞' : num(p.left);
      const until = num(p.until) ? ' · до ' + new Date(num(p.until)).toLocaleDateString('ru-RU', { timeZone: 'Europe/Kyiv' }) : '';
      const dead = (num(p.until) && Date.now() > num(p.until)) || p.left === '0' ? ' ❌' : '';
      return `<code>${esc(k.slice(6))}</code> −${num(p.pct)}% · осталось ${left} · использован ${num(p.used)}${until}${dead}`;
    });
    return say(chatId, lines.join('\n'));
  }

  if (cmd === '/delpromo') {
    const code = L.cleanCode(args[0]);
    const n = code ? await db.cmd('DEL', `promo:${code}`) : 0;
    return say(chatId, n ? `🗑 Промокод ${code} удалён` : 'Такого промокода нет');
  }

  if (cmd === '/user') {
    const id = String(args[0] || '').replace(/\D/g, '');
    if (!id) return say(chatId, 'Формат: <code>/user ID</code>');
    const u = await L.getUser(id);
    if (!u.created) return say(chatId, 'Такого пользователя нет в боте');
    return say(chatId, [
      `👤 ${esc(u.first || '')} ${u.username ? '@' + esc(u.username) : ''} · <code>${id}</code>`,
      `🔥 Личная скидка: ${num(u.disc)}%`, `📦 Заказов: ${num(u.orders)} · на ${num(u.spent)} грн`,
      `✅ Задания: TG ${u.task_tg ? 'да' : 'нет'} · IG ${u.task_ig ? 'да' : 'нет'}`,
      `👥 Пригласил: ${num(u.invited)} · купили: ${num(u.refPaidCount)}`,
      u.ref ? `↪️ Пришёл по ссылке <code>${esc(u.ref)}</code>${u.refPaid === 'blocked' ? ' (бонус другу не начислен — тот же телефон)' : ''}` : ''
    ].filter(Boolean).join('\n'));
  }

  if (cmd === '/adddisc') {
    const id = String(args[0] || '').replace(/\D/g, '');
    const amount = Math.round(num(args[1]));
    if (!id || !amount) return say(chatId, 'Формат: <code>/adddisc ID ПРОЦЕНТ</code> (можно с минусом)');
    const u = await L.getUser(id);
    if (!u.created) return say(chatId, 'Такого пользователя нет в боте');
    const next = Math.max(0, Math.min(L.DISC_CAP, num(u.disc) + amount));
    await db.cmd('HSET', `u:${id}`, 'disc', String(next));
    if (amount > 0) await L.notify(id, `🎁 DEST BB поднял твою личную скидку до <b>${next}%</b>`);
    return say(chatId, `✅ Скидка ${id}: ${next}%`);
  }

  if (cmd === '/broadcast') {
    const src = m.reply_to_message;
    if (!src) return say(chatId, 'Ответь (reply) командой /broadcast на сообщение, которое нужно разослать.');
    const n = num(await db.cmd('SCARD', 'users'));
    return say(chatId, `Разослать это сообщение <b>${n}</b> пользователям?`, {
      reply_to_message_id: src.message_id,
      reply_markup: { inline_keyboard: [[{ text: `✅ Отправить ${n}`, callback_data: `bc:${src.message_id}` }, { text: 'Отмена', callback_data: 'bc:no' }]] }
    });
  }

  if (cmd === '/raffle') {
    const flat = await db.cmd('HGETALL', 'raffle:tickets');
    const t = db.toObj(flat);
    const entries = Object.entries(t).map(([id, c]) => [id, num(c)]).filter(([, c]) => c > 0);
    const total = entries.reduce((s, [, c]) => s + c, 0);
    if (!total) return say(chatId, 'Билетов пока нет.');
    let r = crypto.randomInt(total);
    let winner = entries[0][0];
    for (const [id, c] of entries) { if (r < c) { winner = id; break; } r -= c; }
    const u = await L.getUser(winner);
    return say(chatId, `🎉 Победитель: ${esc(u.first || '')} ${u.username ? '@' + esc(u.username) : ''} · <code>${winner}</code>\n🎟 У него было ${t[winner]} из ${total} билетов.\n\nЕсли всё ок — /raffle_reset, чтобы начать новый розыгрыш.`);
  }

  if (cmd === '/raffle_reset') {
    await db.cmd('DEL', 'raffle:tickets');
    return say(chatId, '🎟 Билеты обнулены, новый розыгрыш начат.');
  }
  return null;
}

async function broadcast(adminChatId, messageId) {
  const ids = (await db.cmd('SMEMBERS', 'users')) || [];
  let ok = 0, fail = 0;
  const started = Date.now();
  for (let i = 0; i < ids.length; i++) {
    if (Date.now() - started > 50000) break; // не выходим за лимит функции
    const j = await tg('copyMessage', { chat_id: ids[i], from_chat_id: adminChatId, message_id: messageId });
    if (j.ok) ok++; else fail++;
    if (i % 25 === 24) await new Promise(r => setTimeout(r, 1000)); // ~25 сообщений в секунду
  }
  return { ok, fail, total: ids.length };
}

// ---------- Webhook ----------
module.exports = async function handler(req, res) {
  const token = process.env.SHOP_BOT_TOKEN;
  if (!token) return res.status(500).json({ error: 'SHOP_BOT_TOKEN missing' });
  const secret = crypto.createHash('sha256').update('destbb-shop:' + token).digest('hex').slice(0, 48);

  if (req.method === 'GET') {
    if (req.query && req.query.setup) {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const out = {};
      out.webhook = await tg('setWebhook', { url: `https://${host}/api/shop`, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      out.menu = await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Магазин', web_app: { url: APP_URL } } });
      out.commands = await tg('setMyCommands', { commands: [
        { command: 'start', description: 'Открыть магазин' },
        { command: 'discount', description: 'Моя скидка' },
        { command: 'ref', description: 'Пригласить друга' }
      ] });
      out.description = await tg('setMyDescription', { description: `DEST BB — шарфы и лонгсливы. Заказ прямо в Telegram и личная скидка до ${L.DISC_CAP}%, которая растёт с каждым заказом.` });
      out.short = await tg('setMyShortDescription', { short_description: 'Магазин DEST BB: шарфы и лонгсливы 🖤' });
      out.db = db.enabled();
      out.username = await botUsername();
      return res.status(200).json(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v && typeof v === 'object' ? (v.ok ? 'ok' : v.description) : v])));
    }
    return res.status(404).end();
  }
  if (req.method !== 'POST') return res.status(405).end();
  if (req.headers['x-telegram-bot-api-secret-token'] !== secret) return res.status(401).end();

  try {
    let u = req.body;
    if (typeof u === 'string') { try { u = JSON.parse(u); } catch { u = {}; } }
    const admins = adminIds();

    // Кнопки рассылки
    if (u.callback_query) {
      const cq = u.callback_query;
      const from = String(cq.from && cq.from.id);
      const data = String(cq.data || '');
      if (data.startsWith('bc:') && admins.has(from) && cq.message) {
        if (data === 'bc:no') {
          await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: 'Рассылка отменена.' });
          await tg('answerCallbackQuery', { callback_query_id: cq.id });
          return res.status(200).end();
        }
        const msgId = Number(data.slice(3));
        await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Рассылаю…' });
        await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: '⏳ Рассылаю…' });
        const r = await broadcast(cq.message.chat.id, msgId);
        await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: `✅ Разослано: ${r.ok} из ${r.total}` + (r.fail ? ` (не дошло ${r.fail} — заблокировали бота)` : '') });
        return res.status(200).end();
      }
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
      return res.status(200).end();
    }

    const m = u.message;
    if (!m || !m.from || m.chat.type !== 'private') return res.status(200).end();
    const id = String(m.from.id);
    const text = String(m.text || '').trim();
    const [rawCmd, ...args] = text.split(/\s+/);
    const cmd = rawCmd.toLowerCase().replace(/@\w+$/, '');

    if (!db.enabled()) {
      await say(m.chat.id, 'Магазин: ' + APP_URL, { reply_markup: MAIN_KB });
      return res.status(200).end();
    }

    if (cmd === '/myid') { await say(m.chat.id, `Твой ID: <code>${id}</code>`); return res.status(200).end(); }

    if (admins.has(id) && cmd.startsWith('/') && cmd !== '/start' && cmd !== '/bonus' && cmd !== '/discount' && cmd !== '/ref') {
      const r = await handleAdmin(m, cmd, args);
      if (r) return res.status(200).end();
    }

    const profile = { id, first: m.from.first_name || '', username: m.from.username || '' };
    if (cmd === '/start') {
      const payload = args[0] || '';
      const refId = payload.startsWith('ref_') ? payload.slice(4) : null;
      const { referred } = await L.ensureUser(profile, refId);
      await sendWelcome(m.chat.id, profile.first, referred);
      if (referred) await L.notify(refId, `👥 По твоей ссылке пришёл ${esc(profile.first || 'новый покупатель')}! Когда его первый заказ отправят — твоя скидка вырастет на ${L.DISC_FRIEND}%.`);
      return res.status(200).end();
    }
    await L.ensureUser(profile, null);
    if (cmd === '/bonus' || cmd === '/discount' || text === '🔥 Моя скидка' || text === '💰 Мои бонусы') { await sendBonus(m.chat.id, id); return res.status(200).end(); }
    if (cmd === '/ref' || text === '👥 Пригласить друга') { await sendRef(m.chat.id, id); return res.status(200).end(); }

    await say(m.chat.id, 'Жми «🛍 Открыть магазин», чтобы открыть каталог 👇\nПо вопросам заказа — Instagram dest.bb', { reply_markup: MAIN_KB });
    return res.status(200).end();
  } catch (e) {
    console.error('shop bot:', e);
    return res.status(200).end();
  }
};
