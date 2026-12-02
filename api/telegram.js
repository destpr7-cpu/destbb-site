// api/telegram.js — webhook бота: кнопки статусов под заказами.
//
// Что умеет:
//  • 🏷 Трек создан  → подсказывает ответить (reply) на заказ номером ТТН
//  • ответ (reply) на заказ с номером ТТН → ТТН записывается в заказ, статус 🟡 Трек создан
//  • 🚚 Отправлено / ↩️ Не отправлено
//  • 💸 Доставка оплачена (вкл/выкл)
//  • ответ "+" на старый заказ без кнопок → добавляет кнопки
//
// Нужны переменные окружения в Vercel: TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID (уже есть).
// Секрет webhook вычисляется из токена бота — отдельная переменная не нужна.
// Один раз после деплоя открыть: https://destbb.com/api/telegram?setup=1

const crypto = require('crypto');
const S = require('./_orderStatus');
const { sendTrackingMail } = require('./_mailer');
const L = require('./_loyalty');
const db = require('./_db');

const CAPTION_LIMIT = 1024;
const TEXT_LIMIT = 4096;
const visibleLen = html => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&').length;

async function tg(token, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const j = await r.json().catch(() => ({}));
  return j;
}

// Похоже ли сообщение на заказ из бота
function isOrderMessage(msg) {
  const text = msg && (msg.caption ?? msg.text);
  return typeof text === 'string' && /DB-[\dA-Z-]+/.test(text) && /(ЗАКАЗ|ЗАЯВКА)/.test(text);
}

// ---------- Картинка заказа: чек ↔ плашка «ТТН СОЗДАН / ОТПРАВЛЕНО» ----------
// Оригинал чека запоминаем в базе, чтобы вернуть его, если статус откатили, и показать по кнопке «🧾».
const SITE = process.env.SITE_URL || 'https://destbb.com';
const mediaKey = msg => `omedia:${msg.chat.id}:${msg.message_id}`;
function mediaOf(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length) return { type: 'photo', file_id: msg.photo[msg.photo.length - 1].file_id };
  if (msg.document) return { type: 'document', file_id: msg.document.file_id };
  return null;
}
async function getMediaRec(msg) {
  if (!db.enabled()) return null;
  try { const v = await db.cmd('GET', mediaKey(msg)); return v ? JSON.parse(v) : null; } catch { return null; }
}
async function setMediaRec(msg, rec) {
  if (!db.enabled()) return;
  try { await db.cmd('SET', mediaKey(msg), JSON.stringify(rec), 'EX', String(365 * 24 * 3600)); } catch (e) { console.error('media rec:', e.message); }
}
const badgeKey = state => (state.status === 'sent' || (state.status === 'track' && state.ttn)) ? `${state.status}:${state.ttn || ''}` : null;
const badgeUrl = state => `${SITE}/api/badge?s=${state.status === 'sent' ? 'sent' : 'track'}&t=${encodeURIComponent(state.ttn || '')}&v=2`;

// Перерисовать заказ с новым состоянием
async function renderOrder(token, msg, state) {
  const isCaption = typeof msg.caption === 'string';
  const plain = isCaption ? msg.caption : msg.text;
  const ents = isCaption ? msg.caption_entities : msg.entities;
  const base = S.unwrapHtml(S.stripStatusHtml(S.entitiesToHtml(plain, ents)));
  const limit = isCaption ? CAPTION_LIMIT : TEXT_LIMIT;

  // Медиа: решаем, нужна ли плашка вместо чека
  const cur = mediaOf(msg);
  let rec = cur ? await getMediaRec(msg) : null;
  const want = cur && db.enabled() ? badgeKey(state) : null;
  if (cur && want && !rec) { rec = { type: cur.type, file_id: cur.file_id, badge: null }; await setMediaRec(msg, rec); }
  const showReceipt = Boolean(rec && (rec.badge || want));

  let html = S.wrapHtml(base, state) + S.statusBlock(state);
  if (visibleLen(html) > limit) html = S.wrapHtml(base, state) + S.statusBlock(state, true);
  if (visibleLen(html) > limit) html = base + S.statusBlock(state, true);
  const reply_markup = S.keyboard(state, { receipt: showReceipt });
  const common = { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup };

  if (visibleLen(html) > limit) {
    await tg(token, 'editMessageReplyMarkup', common);
    return { ok: false, tooLong: true };
  }

  let j;
  const curBadge = rec ? rec.badge : null;
  if (cur && rec && want !== curBadge) {
    // Меняем картинку: плашка или обратно оригинальный чек
    const media = want
      ? { type: 'photo', media: badgeUrl(state), caption: html, parse_mode: 'HTML' }
      : { type: rec.type, media: rec.file_id, caption: html, parse_mode: 'HTML' };
    j = await tg(token, 'editMessageMedia', { ...common, media });
    if (j.ok) { rec.badge = want; await setMediaRec(msg, rec); }
    else {
      console.log('[bot] media edit failed:', j.description);
      j = await tg(token, 'editMessageCaption', { ...common, caption: html, parse_mode: 'HTML' });
    }
  } else {
    j = isCaption
      ? await tg(token, 'editMessageCaption', { ...common, caption: html, parse_mode: 'HTML' })
      : await tg(token, 'editMessageText', { ...common, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  }
  if (!j.ok && /not modified/i.test(j.description || '')) return { ok: true };
  if (!j.ok) console.log('[bot] edit failed:', j.description);
  return { ok: !!j.ok, error: j.description };
}

// Прислать оригинальный чек ответом на заказ (кнопка «🧾 Показать чек»)
async function sendReceipt(token, msg) {
  const rec = await getMediaRec(msg);
  if (!rec) return false;
  const method = rec.type === 'document' ? 'sendDocument' : 'sendPhoto';
  const j = await tg(token, method, { chat_id: msg.chat.id, [rec.type === 'document' ? 'document' : 'photo']: rec.file_id, reply_to_message_id: msg.message_id, caption: '🧾 Чек к заказу' });
  return !!j.ok;
}

// Удаляем твоё сообщение с треком, чтобы не было мусора (бот и так вписал ТТН в заказ)
async function removeMsg(token, msg) {
  const j = await tg(token, 'deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
  return !!j.ok;
}

async function react(token, msg, emoji) {
  const j = await tg(token, 'setMessageReaction', {
    chat_id: msg.chat.id, message_id: msg.message_id, reaction: [{ type: 'emoji', emoji }]
  });
  return !!j.ok;
}

module.exports = async function handler(req, res) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return res.status(500).json({ error: 'env vars missing' });
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET ||
    crypto.createHash('sha256').update('destbb-webhook:' + token).digest('hex').slice(0, 48);

  // Разовая настройка webhook: GET /api/telegram?setup=1
  // (безопасно: всегда привязывает бота к этому же адресу с этим же секретом)
  if (req.method === 'GET') {
    if (req.query && req.query.info) {
      // Диагностика: что Telegram думает о webhook (без токена)
      const j = await tg(token, 'getWebhookInfo', {});
      const w = j.result || {};
      return res.status(200).json({ ok: !!j.ok, url: w.url, pending: w.pending_update_count, last_error: w.last_error_message || null, last_error_date: w.last_error_date || null, chat_id_set: chatId.length > 0, chat_id_tail: chatId.slice(-3) });
    }
    if (req.query && req.query.setup) {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const j = await tg(token, 'setWebhook', {
        url: `https://${host}/api/telegram`,
        secret_token: secret,
        allowed_updates: ['message', 'callback_query'],
        drop_pending_updates: true
      });
      return res.status(200).json({ ok: !!j.ok, description: j.description });
    }
    return res.status(404).end();
  }
  if (req.method !== 'POST') return res.status(405).end();

  // Принимаем только запросы от Telegram с нашим секретом
  if (req.headers['x-telegram-bot-api-secret-token'] !== secret) return res.status(401).end();

  try {
    let u = req.body;
    if (typeof u === 'string') { try { u = JSON.parse(u); } catch { u = {}; } }

    // ---------- Нажатие кнопки ----------
    if (u.callback_query) {
      const cq = u.callback_query;
      const msg = cq.message;
      if (!msg || String(msg.chat.id) !== chatId) {
        await tg(token, 'answerCallbackQuery', { callback_query_id: cq.id });
        return res.status(200).end();
      }
      const state = S.parseState(msg.caption ?? msg.text);
      const action = String(cq.data || '').replace(/^st:/, '');
      let toast = '';

      if (action === 'ttn') {
        await tg(token, 'answerCallbackQuery', {
          callback_query_id: cq.id, show_alert: true,
          text: '↩️ Свайпни этот заказ (ответить) и пришли номер ТТН одним сообщением.'
        });
        return res.status(200).end();
      }
      if (action === 'receipt') {
        const ok = await sendReceipt(token, msg);
        await tg(token, 'answerCallbackQuery', { callback_query_id: cq.id, text: ok ? '🧾 Чек отправлен ниже' : 'Чек не найден', show_alert: !ok });
        return res.status(200).end();
      }
      if (action === 'sent') { state.status = 'sent'; toast = '🟢 Отправлено'; }
      if (action === 'unsent') { state.status = state.ttn ? 'track' : 'new'; toast = state.ttn ? '🟡 Трек создан' : '🔴 Не отправлен'; }
      if (action === 'paid') { state.paid = true; toast = '💸 Доставка оплачена'; }
      if (action === 'unpaid') { state.paid = false; toast = '💸 Отметка снята'; }

      const r = await renderOrder(token, msg, state);
      if (r.ok) { try { await L.syncOrder(((msg.caption ?? msg.text ?? '').match(/DB-[\dA-Z-]+/) || [])[0], state); } catch (e) { console.error('sync failed:', e.message); } }
      // Отправлено → кешбэк покупателю и бонус пригласившему (один раз на заказ)
      if (r.ok && action === 'sent') {
        try {
          const num = ((msg.caption ?? msg.text ?? '').match(/DB-[\dA-Z-]+/) || [])[0];
          const a = await L.awardOrder(num);
          if (a && !a.already) {
            toast += ` · скидка клиента ${a.buyerTotal}%` + (a.refAdd ? ` · +${a.refAdd}% пригласившему` : '');
          }
          if (a && a.refBlocked) toast += ' · реф. бонус не дан (тот же телефон)';
        } catch (e) { console.error('award failed:', e.message); }
      }
      await tg(token, 'answerCallbackQuery', {
        callback_query_id: cq.id,
        text: r.ok ? toast : (r.tooLong ? 'Сообщение слишком длинное, статус не влез' : 'Не получилось обновить'),
        show_alert: !r.ok
      });
      return res.status(200).end();
    }

    // ---------- Ответ (reply) на заказ ----------
    const m = u.message;
    if (m && String(m.chat.id) === chatId && m.reply_to_message && isOrderMessage(m.reply_to_message)) {
      const order = m.reply_to_message;
      const text = String(m.text || '').trim();
      const state = S.parseState(order.caption ?? order.text);

      if (text === '+') {
        const r = await renderOrder(token, order, state);
        if (!(r.ok && await removeMsg(token, m))) await react(token, m, r.ok ? '👌' : '🤷');
        return res.status(200).end();
      }

      const ttn = S.extractTtn(text);
      if (ttn) {
        const ttnChanged = state.ttn !== ttn;
        state.ttn = ttn;
        if (state.status === 'new') state.status = 'track';
        // Письмо клиенту с треком (только если в заказе есть email и Gmail подключён)
        if (ttnChanged || state.mail === 'failed') {
          const mr = await sendTrackingMail(order.caption ?? order.text, ttn);
          if (mr.ok) state.mail = 'sent';
          else if (mr.error) state.mail = 'failed';
        }
        const r = await renderOrder(token, order, state);
        if (r.ok) { try { await L.syncOrder(((order.caption ?? order.text ?? '').match(/DB-[\dA-Z-]+/) || [])[0], state); } catch (e) { console.error('sync failed:', e.message); } }
        if (r.ok && await removeMsg(token, m)) return res.status(200).end();
        const reacted = await react(token, m, r.ok ? '👌' : '🤷');
        if (!reacted) {
          await tg(token, 'sendMessage', {
            chat_id: chatId, reply_to_message_id: order.message_id,
            text: r.ok ? `🏷 ТТН ${ttn} записан` : 'Не получилось записать ТТН'
          });
        }
        return res.status(200).end();
      }
    }

    return res.status(200).end();
  } catch (e) {
    console.error(e);
    return res.status(200).end(); // 200, чтобы Telegram не повторял запрос бесконечно
  }
};
