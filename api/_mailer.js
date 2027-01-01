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
const { carrierOf, LANGS } = require('./_orderStatus');
const { USD_RATE } = require('./_catalog');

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
  // «🌐 Язык: …» бот пишет в заказ, если клиент был не на русской версии
  const label = (text.match(/^🌐 Язык: (.+)$/m) || [])[1] || '';
  const lang = Object.keys(LANGS).find(l => LANGS[l] === label.trim()) || 'ru';
  return { email, number, name, items, lang };
}

function trackingUrl(ttn) {
  const c = carrierOf(ttn);
  if (c === 'Укрпочта') return `https://track.ukrposhta.ua/?barcode=${encodeURIComponent(ttn)}`;
  return `https://novaposhta.ua/tracking/?cargo_number=${encodeURIComponent(ttn)}`;
}

// ---------- Тексты писем на трёх языках ----------
// Язык берём с той версии сайта, на которой человек оформил заказ. Нет языка — русский.
const MAIL = {
  ru: {
    hello: n => (n ? `Привет, ${n}!` : 'Привет!'),
    okSubj: n => `DEST BB · заказ ${n} принят`, okLine: n => `Мы получили твой заказ ${n} 🖤`, total: 'Итого',
    nextUa: 'Как только посылка уйдёт — пришлём трек-номер на эту почту.',
    nextWorld: 'Мы свяжемся с тобой, чтобы подтвердить доставку. Трек-номер пришлём на эту почту после отправки.',
    sentSubj: (n, t) => `DEST BB · заказ ${n} отправлен · трек ${t}`, sentLine: n => `Твой заказ ${n} отправлен 📦`,
    carrier: 'Служба доставки', track: 'Трек-номер', follow: 'Отследить', button: 'Отследить посылку',
    help: 'Вопросы — просто ответь на это письмо или напиши нам', post: 'почта',
    okEn: n => `We received your order ${n}. We will email you the tracking number once it ships.`,
    sentEn: (n, c, t) => `Your order ${n} has been shipped via ${c}. Tracking number: ${t}`
  },
  uk: {
    hello: n => (n ? `Привіт, ${n}!` : 'Привіт!'),
    okSubj: n => `DEST BB · замовлення ${n} прийнято`, okLine: n => `Ми отримали твоє замовлення ${n} 🖤`, total: 'Разом',
    nextUa: 'Щойно посилка поїде, надішлемо трек-номер на цю пошту.',
    nextWorld: 'Ми зв’яжемося з тобою, щоб підтвердити доставку. Трек-номер надішлемо на цю пошту після відправлення.',
    sentSubj: (n, t) => `DEST BB · замовлення ${n} відправлено · трек ${t}`, sentLine: n => `Твоє замовлення ${n} відправлено 📦`,
    carrier: 'Служба доставки', track: 'Трек-номер', follow: 'Відстежити', button: 'Відстежити посилку',
    help: 'Є питання? Просто дай відповідь на цей лист або напиши нам', post: 'пошта'
  },
  en: {
    hello: n => (n ? `Hi ${n}!` : 'Hi!'),
    okSubj: n => `DEST BB · order ${n} received`, okLine: n => `We’ve got your order ${n} 🖤`, total: 'Total',
    nextUa: 'We’ll email you the tracking number as soon as your parcel ships.',
    nextWorld: 'We’ll contact you to confirm shipping. Once the parcel is on its way, we’ll email you the tracking number.',
    sentSubj: (n, t) => `DEST BB · order ${n} shipped · tracking ${t}`, sentLine: n => `Your order ${n} has shipped 📦`,
    carrier: 'Carrier', track: 'Tracking number', follow: 'Track it', button: 'Track your parcel',
    help: 'Questions? Just reply to this email or message us', post: 'post'
  }
};
const langOf = l => (Object.keys(MAIL).includes(l) ? l : 'ru');
const CARRIER = { 'Укрпочта': ['Укрпошта', 'Ukrposhta'], 'НП загран': ['Nova Post', 'Nova Post'], 'НП Украина': ['Нова Пошта', 'Nova Poshta'] };

function sumLabel(lang, uah) {
  const n = Number(uah) || 0, usd = Math.round(n / USD_RATE);
  if (!n) return '';
  if (lang === 'en') return usd ? `$${usd} (${n.toLocaleString('en-US')} UAH)` : `${n} UAH`;
  return `${n.toLocaleString('ru-RU')} грн` + (usd ? ` ($${usd})` : '');
}
// На английском: «200х21 см» — «200×21 cm», «1 600 грн ($35)» — «$35 (1,600 UAH)»
const itemLabel = (lang, i) => (lang === 'en' ? String(i).replace(/(\d[\d\s]*) грн(?: \(\$\d+\))?/g, (_, n) => sumLabel('en', n.replace(/\s/g, ''))).replace(/(\d)х(\d)/g, '$1×$2').replace(/(\d\+?\s*)см(?![а-яё])/gi, '$1cm') : String(i));

// Общий каркас письма: rows — куски между списком товаров и контактами
function layout({ t, lang, name, number, line, items, textRows, htmlRows, foot }) {
  const hello = t.hello(name);
  const list = items.map(i => '• ' + itemLabel(lang, i));
  const text = [hello, '', line, list.length ? '\n' + list.join('\n') : '', ...textRows, '',
    `${t.help}: Telegram @gerytw (t.me/gerytw), Instagram @dest.bb.`, ...(foot ? ['', '— ' + foot] : []), '', 'DEST BB · destbb.com'].join('\n');
  const html = `<!doctype html><html lang="${lang}"><body style="margin:0;padding:24px;background:#0b0b0b;font-family:Arial,Helvetica,sans-serif;color:#eaeaea">
  <div style="max-width:520px;margin:0 auto;background:#141414;border:1px solid #262626;border-radius:12px;padding:28px">
    <div style="font-size:20px;font-weight:800;letter-spacing:2px;margin-bottom:20px">DEST BB</div>
    <p style="margin:0 0 12px;font-size:16px">${esc(hello)}</p>
    <p style="margin:0 0 16px;font-size:16px">${esc(line).split(esc(number) || '\u0000').join(`<b>${esc(number)}</b>`)}</p>
    ${list.length ? `<div style="margin:0 0 16px;padding:12px 14px;background:#1c1c1c;border-radius:8px;font-size:14px;line-height:1.6">${list.map(esc).join('<br>')}</div>` : ''}
    ${htmlRows.filter(Boolean).join('\n    ')}
    <p style="margin:24px 0 0;font-size:13px;color:#8a8a8a">${esc(t.help)}: Telegram <a href="https://t.me/gerytw" style="color:#bdbdbd">@gerytw</a>, Instagram <a href="https://www.instagram.com/dest.bb/" style="color:#bdbdbd">@dest.bb</a>.</p>
    ${foot ? `<p style="margin:8px 0 0;font-size:12px;color:#6a6a6a">${esc(foot)}</p>` : ''}
    <p style="margin:20px 0 0;font-size:12px;color:#6a6a6a"><a href="https://destbb.com" style="color:#8a8a8a">destbb.com</a></p>
  </div></body></html>`;
  return { text, html };
}

function buildMail({ number, name, items, ttn, lang }) {
  lang = langOf(lang);
  const t = MAIL[lang], c = CARRIER[carrierOf(ttn)] || [t.post, 'post'];
  const carrier = lang === 'en' ? c[1] : c[0], url = trackingUrl(ttn);
  return { subject: t.sentSubj(number, ttn), ...layout({ t, lang, name, number, items, line: t.sentLine(number), foot: t.sentEn && t.sentEn(number, c[1], ttn),
    textRows: ['', `${t.carrier}: ${carrier}`, `${t.track}: ${ttn}`, `${t.follow}: ${url}`],
    htmlRows: [
      `<p style="margin:0 0 6px;font-size:14px;color:#a8a8a8">${esc(t.carrier)}: ${esc(carrier)}</p>`,
      `<p style="margin:0 0 20px;font-size:18px">${esc(t.track)}: <b style="font-family:monospace;letter-spacing:1px">${esc(ttn)}</b></p>`,
      `<a href="${esc(url)}" style="display:inline-block;background:#eaeaea;color:#0b0b0b;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:8px">${esc(t.button)}</a>`
    ] }) };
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

// «Заказ принят» — сразу после оформления на сайте. total — сумма в гривнах (0 — сумму не пишем)
function buildAcceptedMail({ number, name, items, total, isUa, lang }) {
  lang = langOf(lang);
  const t = MAIL[lang], sum = sumLabel(lang, total), next = isUa ? t.nextUa : t.nextWorld;
  return { subject: t.okSubj(number), ...layout({ t, lang, name, number, items, line: t.okLine(number), foot: t.okEn && t.okEn(number),
    textRows: [sum ? `\n${t.total}: ${sum}` : '', '', next],
    htmlRows: [
      sum && `<p style="margin:0 0 16px;font-size:16px">${esc(t.total)}: <b>${esc(sum)}</b></p>`,
      `<p style="margin:0 0 6px;font-size:14px;color:#bdbdbd;line-height:1.6">${esc(next)}</p>`
    ] }) };
}

async function sendAcceptedMail({ email, number, name, items, total, isUa, lang }) {
  if (!mailConfigured()) return { ok: false, skipped: 'not-configured' };
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false, skipped: 'no-email' };
  try {
    await deliver({ to: email, ...buildAcceptedMail({ number, name, items: items || [], total, isUa, lang }) });
    return { ok: true, email };
  } catch (e) {
    console.error('[mail] accepted failed:', e && e.message);
    return { ok: false, error: (e && e.message) || 'send failed', email };
  }
}

module.exports = { sendTrackingMail, sendAcceptedMail, parseOrder, buildMail, buildAcceptedMail, mailConfigured, trackingUrl };
