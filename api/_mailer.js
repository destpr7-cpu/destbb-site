// api/_mailer.js — письма клиентам: «заказ принят» и «заказ отправлен + трек».
// Файл начинается с "_", поэтому Vercel НЕ делает из него отдельный эндпоинт.
//
// Способ 1 (основной) — Resend. Переменные окружения в Vercel:
//   RESEND_API_KEY  — ключ из resend.com (re_...) — прописан интеграцией Resend ↔ Vercel
//   MAIL_FROM       — от кого, например: DEST BB <orders@destbb.com>
//                     (домен destbb.com должен быть подтверждён в Resend)
// Способ 2 (запасной) — Gmail:
//   GMAIL_USER, GMAIL_APP_PASSWORD
// Если ничего не задано — письма просто не отправляются, заказы и бот работают как раньше.

const nodemailer = require('nodemailer');
const { carrierOf } = require('./_orderStatus');

const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function mailConfigured() {
  return !!(process.env.RESEND_API_KEY || (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD));
}

// Единая отправка: Resend, если есть ключ, иначе Gmail
async function deliver({ to, subject, text, html }) {
  const replyTo = process.env.MAIL_REPLY_TO || process.env.GMAIL_USER || undefined;
  if (process.env.RESEND_API_KEY) {
    const from = process.env.MAIL_FROM || 'DEST BB <orders@destbb.com>';
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html, ...(replyTo ? { reply_to: replyTo } : {}) })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j && (j.message || j.name)) || ('resend ' + r.status));
    return;
  }
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER, pass: String(process.env.GMAIL_APP_PASSWORD).replace(/\s+/g, '') }
  });
  await transporter.sendMail({ from: `"DEST BB" <${process.env.GMAIL_USER}>`, to, replyTo, subject, text, html });
}

// Достаём из текста заказа всё, что нужно для письма
function parseOrder(plainText) {
  const text = String(plainText || '');
  const email = (text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0] || null;
  const number = (text.match(/DB-[0-9A-Z-]+/) || [])[0] || '';
  const nameLine = text.split('\n').find(l => /^\s*(👤|Имя:)/.test(l));
  const name = nameLine ? nameLine.replace(/^\s*(👤|Имя:)\s*/, '').trim() : '';
  const items = text.split('\n').filter(l => /^\s*•/.test(l)).map(l => l.replace(/^\s*•\s*/, '').trim());
  return { email, number, name, items };
}

function trackingUrl(ttn) {
  const c = carrierOf(ttn);
  if (c === 'Укрпочта') return `https://track.ukrposhta.ua/?barcode=${encodeURIComponent(ttn)}`;
  return `https://novaposhta.ua/tracking/?cargo_number=${encodeURIComponent(ttn)}`;
}

function buildMail({ number, name, items, ttn }) {
  const carrier = { 'Укрпочта': 'Укрпошта', 'НП загран': 'Nova Post', 'НП Украина': 'Нова Пошта' }[carrierOf(ttn)] || 'почта';
  const carrierEn = { 'Укрпочта': 'Ukrposhta', 'НП загран': 'Nova Post', 'НП Украина': 'Nova Poshta' }[carrierOf(ttn)] || 'post';
  const url = trackingUrl(ttn);
  const hello = name ? `Привет, ${name}!` : 'Привет!';
  const subject = `DEST BB · заказ ${number} отправлен · трек ${ttn}`;

  const text = [
    hello,
    '',
    `Твой заказ ${number} отправлен 📦`,
    items.length ? '\n' + items.map(i => '• ' + i).join('\n') : '',
    '',
    `Служба доставки: ${carrier}`,
    `Трек-номер: ${ttn}`,
    `Отследить: ${url}`,
    '',
    'Если будут вопросы — просто ответь на это письмо или напиши нам: Telegram @gerytw (t.me/gerytw), Instagram @dest.bb.',
    '',
    `— Your order ${number} has been shipped via ${carrierEn}. Tracking number: ${ttn}`,
    '',
    'DEST BB · destbb.com'
  ].join('\n');

  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#0b0b0b;font-family:Arial,Helvetica,sans-serif;color:#eaeaea">
  <div style="max-width:520px;margin:0 auto;background:#141414;border:1px solid #262626;border-radius:12px;padding:28px">
    <div style="font-size:20px;font-weight:800;letter-spacing:2px;margin-bottom:20px">DEST BB</div>
    <p style="margin:0 0 12px;font-size:16px">${esc(hello)}</p>
    <p style="margin:0 0 16px;font-size:16px">Твой заказ <b>${esc(number)}</b> отправлен 📦</p>
    ${items.length ? `<div style="margin:0 0 18px;padding:12px 14px;background:#1c1c1c;border-radius:8px;font-size:14px;line-height:1.6">${items.map(i => '• ' + esc(i)).join('<br>')}</div>` : ''}
    <p style="margin:0 0 6px;font-size:14px;color:#a8a8a8">Служба доставки: ${esc(carrier)}</p>
    <p style="margin:0 0 20px;font-size:18px">Трек-номер: <b style="font-family:monospace;letter-spacing:1px">${esc(ttn)}</b></p>
    <a href="${esc(url)}" style="display:inline-block;background:#eaeaea;color:#0b0b0b;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px">Отследить посылку</a>
    <p style="margin:24px 0 0;font-size:13px;color:#8a8a8a">Если будут вопросы — просто ответь на это письмо или напиши нам: Telegram <a href="https://t.me/gerytw" style="color:#bdbdbd">@gerytw</a>, Instagram <a href="https://www.instagram.com/dest.bb/" style="color:#bdbdbd">@dest.bb</a>.</p>
    <p style="margin:8px 0 0;font-size:12px;color:#6a6a6a">Your order ${esc(number)} has been shipped via ${esc(carrierEn)}. Tracking number: ${esc(ttn)}</p>
    <p style="margin:20px 0 0;font-size:12px;color:#6a6a6a"><a href="https://destbb.com" style="color:#8a8a8a">destbb.com</a></p>
  </div></body></html>`;

  return { subject, text, html };
}

// Отправить письмо. Возвращает { ok, skipped, error }
async function sendTrackingMail(orderPlainText, ttn) {
  if (!mailConfigured()) return { ok: false, skipped: 'not-configured' };
  const order = parseOrder(orderPlainText);
  if (!order.email) return { ok: false, skipped: 'no-email' };

  const { subject, text, html } = buildMail({ ...order, ttn });
  try {
    await deliver({ to: order.email, subject, text, html });
    return { ok: true, email: order.email };
  } catch (e) {
    console.error('[mail] send failed:', e && e.message);
    return { ok: false, error: (e && e.message) || 'send failed', email: order.email };
  }
}

// «Заказ принят» — сразу после оформления на сайте
function buildAcceptedMail({ number, name, items, total, isUa }) {
  const hello = name ? `Привет, ${name}!` : 'Привет!';
  const subject = `DEST BB · заказ ${number} принят`;
  const text = [
    hello, '',
    `Мы получили твой заказ ${number} 🖤`,
    items.length ? '\n' + items.map(i => '• ' + i).join('\n') : '',
    total ? `\nИтого: ${total}` : '',
    '',
    isUa ? 'Как только посылка уйдёт — пришлём трек-номер на эту почту.'
         : 'Мы свяжемся с тобой, чтобы подтвердить доставку. Трек-номер пришлём на эту почту после отправки.',
    '',
    'Вопросы — просто ответь на это письмо или напиши нам: Telegram @gerytw (t.me/gerytw), Instagram @dest.bb.',
    '',
    `— We received your order ${number}. We will email you the tracking number once it ships.`,
    '', 'DEST BB · destbb.com'
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#0b0b0b;font-family:Arial,Helvetica,sans-serif;color:#eaeaea">
  <div style="max-width:520px;margin:0 auto;background:#141414;border:1px solid #262626;border-radius:12px;padding:28px">
    <div style="font-size:20px;font-weight:800;letter-spacing:2px;margin-bottom:20px">DEST BB</div>
    <p style="margin:0 0 12px;font-size:16px">${esc(hello)}</p>
    <p style="margin:0 0 16px;font-size:16px">Мы получили твой заказ <b>${esc(number)}</b> 🖤</p>
    ${items.length ? `<div style="margin:0 0 14px;padding:12px 14px;background:#1c1c1c;border-radius:8px;font-size:14px;line-height:1.6">${items.map(i => '• ' + esc(i)).join('<br>')}</div>` : ''}
    ${total ? `<p style="margin:0 0 16px;font-size:16px">Итого: <b>${esc(total)}</b></p>` : ''}
    <p style="margin:0 0 6px;font-size:14px;color:#bdbdbd;line-height:1.6">${isUa ? 'Как только посылка уйдёт — пришлём трек-номер на эту почту.' : 'Мы свяжемся с тобой, чтобы подтвердить доставку. Трек-номер пришлём на эту почту после отправки.'}</p>
    <p style="margin:24px 0 0;font-size:13px;color:#8a8a8a">Вопросы — просто ответь на это письмо или напиши нам: Telegram <a href="https://t.me/gerytw" style="color:#bdbdbd">@gerytw</a>, Instagram <a href="https://www.instagram.com/dest.bb/" style="color:#bdbdbd">@dest.bb</a>.</p>
    <p style="margin:8px 0 0;font-size:12px;color:#6a6a6a">We received your order ${esc(number)}. We will email you the tracking number once it ships.</p>
    <p style="margin:20px 0 0;font-size:12px;color:#6a6a6a"><a href="https://destbb.com" style="color:#8a8a8a">destbb.com</a></p>
  </div></body></html>`;
  return { subject, text, html };
}

async function sendAcceptedMail({ email, number, name, items, total, isUa }) {
  if (!mailConfigured()) return { ok: false, skipped: 'not-configured' };
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false, skipped: 'no-email' };
  try {
    await deliver({ to: email, ...buildAcceptedMail({ number, name, items: items || [], total, isUa }) });
    return { ok: true, email };
  } catch (e) {
    console.error('[mail] accepted failed:', e && e.message);
    return { ok: false, error: (e && e.message) || 'send failed', email };
  }
}

module.exports = { sendTrackingMail, sendAcceptedMail, parseOrder, buildMail, buildAcceptedMail, mailConfigured, trackingUrl };
