// build.js — вставляет товары из data/products.json в index.html (сайт) и app.html (Mini App).
// Запускается на Vercel при каждом деплое (vercel.json → buildCommand), можно и вручную: node build.js
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const START = '/*CMS-PRODUCTS*/', END = '/*/CMS-PRODUCTS*/';
const CAT_LABEL = { scarf: 'Шарф', longsleeve: 'Лонгслив' };

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/products.json'), 'utf8'));
const num = v => (v === '' || v == null ? 0 : Number(v) || 0);
const arr = v => (Array.isArray(v) ? v.filter(x => x !== '' && x != null) : []);

const seen = new Set();
const items = (data.products || []).filter(p => {
  if (!p || !p.id || p.hidden) return false;
  if (!/^[a-z0-9-]+$/.test(p.id)) throw new Error(`Плохой id товара "${p.id}": только латиница, цифры и дефис`);
  if (seen.has(p.id)) throw new Error(`Два товара с одинаковым id "${p.id}"`);
  seen.add(p.id);
  if (!num(p.price)) throw new Error(`У товара "${p.id}" не указана цена`);
  if (!arr(p.images).length) throw new Error(`У товара "${p.id}" нет ни одного фото`);
  if (!arr(p.sizes).length) throw new Error(`У товара "${p.id}" не указан ни один размер`);
  return true;
});

const hintsOf = p => Object.fromEntries(arr(p.sizeHints).filter(h => h && h.size).map(h => [h.size, h.hint || '']));

const notesOf = p => Object.fromEntries(arr(p.sizeNotes).filter(n => n && n.size && n.note).map(n => [n.size, n.note]));

// Формат index.html
const site = {};
for (const p of items) {
  const o = { name: p.name, price: num(p.price) };
  if (num(p.salePrice) && num(p.salePrice) < num(p.price)) o.salePrice = num(p.salePrice);
  o.tag = p.tag || '';
  if (p.category) o.category = p.category;
  if (p.preorder) o.preorder = true;
  o.sizes = arr(p.sizes);
  if (arr(p.soldOutSizes).length) o.soldOutSizes = arr(p.soldOutSizes);
  const h = hintsOf(p); if (Object.keys(h).length) o.sizeHints = h;
  const nt = notesOf(p); if (Object.keys(nt).length) o.sizeNotes = nt;
  o.images = arr(p.images);
  if (p.sizeChart) o.sizeChart = p.sizeChart;
  o.description = p.description || '';
  site[p.id] = o;
}

// Формат app.html (Mini App)
const app = {};
for (const p of items) {
  const sale = num(p.salePrice) && num(p.salePrice) < num(p.price);
  const o = { name: p.name, price: sale ? num(p.salePrice) : num(p.price) };
  if (sale) o.old = num(p.price);
  o.sizes = arr(p.sizes);
  if (arr(p.soldOutSizes).length) o.soldOut = arr(p.soldOutSizes);
  const h = hintsOf(p);
  if (Object.keys(h).length) o.hints = Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v).replace(/\s*см\.?$/i, '').replace(/-/g, '–')]));
  const nt = notesOf(p); if (Object.keys(nt).length) o.notes = nt;
  o.cat = CAT_LABEL[p.category] || 'Товар';
  if (p.preorder) o.preorder = true;
  o.imgs = arr(p.images).concat(p.sizeChart ? [p.sizeChart] : []);
  o.desc = p.shortDescription || p.description || '';
  app[p.id] = o;
}

const literal = obj => '{\n' + Object.entries(obj).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n') + '\n}';

// Максимальная скидка — для надписей «до −NN%» (бегущая строка, плашка BLACK DECEMBER)
const maxPct = Math.max(0, ...Object.values(site).map(p => (p.salePrice ? Math.round((1 - p.salePrice / p.price) * 100) : 0)));

function inject(file, obj) {
  const f = path.join(ROOT, file);
  let html = fs.readFileSync(f, 'utf8');
  if (maxPct) html = html.replace(/(до|ДО) −\d+%/g, (m, w) => `${w} −${maxPct}%`);
  const a = html.indexOf(START), b = html.indexOf(END);
  if (a < 0 || b < a) throw new Error(`В ${file} нет меток ${START} … ${END}`);
  fs.writeFileSync(f, html.slice(0, a + START.length) + literal(obj) + html.slice(b));
  console.log(`${file}: ${Object.keys(obj).length} товаров`);
}

inject('index.html', site);
inject('app.html', app);

// ---------- Реквизиты оплаты из data/settings.json (правятся в админке, вкладка «Оплата») ----------
// Пустое поле = на сайте остаётся как есть.
const SETTINGS = path.join(ROOT, 'data/settings.json');
const settings = fs.existsSync(SETTINGS) ? JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) : {};
const digits = String(settings.card || '').replace(/\D/g, '');
const luhn = d => { let s = 0; for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } s += n; } return s % 10 === 0; };
let card = '';
if (digits) {
  if (digits.length < 13 || digits.length > 19 || !luhn(digits)) throw new Error('Номер карты в data/settings.json неверный — проверь цифры');
  card = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}
const paypal = String(settings.paypal || '').trim();
if (paypal && !/^[^\s@'"<>]+@[^\s@'"<>]+\.[a-z]{2,}$/i.test(paypal)) throw new Error('PayPal в data/settings.json неверный');

// Меняем старое значение на новое только в местах «'…'» и «>…<», чтобы не задеть остальной текст
function swap(html, oldVal, newVal) {
  if (!oldVal || !newVal || oldVal === newVal) return html;
  return html.split(`'${oldVal}'`).join(`'${newVal}'`).split(`>${oldVal}<`).join(`>${newVal}<`);
}
function applyPayment(file, cardRe, paypalRe) {
  const f = path.join(ROOT, file);
  let html = fs.readFileSync(f, 'utf8');
  const oc = (html.match(cardRe) || [])[1], op = (html.match(paypalRe) || [])[1];
  if (card && !oc) throw new Error(`В ${file} не нашёл номер карты`);
  if (paypal && !op) throw new Error(`В ${file} не нашёл PayPal`);
  html = swap(html, oc, card); html = swap(html, op, paypal);
  fs.writeFileSync(f, html);
}
applyPayment('index.html', /class="cardNumber">([\d ]{12,23})</, /class="payEmail">([^<]+)</);
applyPayment('app.html', /const CARD = '([\d ]{12,23})'/, /PAYPAL = '([^']+)'/);
if (card || paypal) console.log('реквизиты оплаты обновлены');

// ---------- Украинская версия: uk.html собирается из готового index.html по словарю data/uk.json ----------
function buildUk() {
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/uk.json'), 'utf8')).text;
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\/\*(?!\/?CMS)[^*]*\*\//g, '');
  const names = new Intl.DisplayNames(['uk'], { type: 'region' });
  const q = s => s.replace(/['’ʼ]/g, '’');
  const SHORT = { US: 'США', HK: 'Гонконг', MO: 'Макао', ZA: 'ПАР', CF: 'ЦАР', AE: 'ОАЕ', MM: 'М’янма', PS: 'Палестина' };
  const nm = c => SHORT[c] || q(names.of(c));
  html = html.replace(/\['([A-Z]{2})','[^']+'\]/g, (m, c) => `['${c}','${nm(c)}']`)
    .replace(/\{code:'([A-Z]{2})',name:'[^']+'/g, (m, c) => `{code:'${c}',name:'${nm(c)}'`);
  const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
  const re = new RegExp('(?<![А-Яа-яЁёІіЇїЄєҐґ])(?:' + keys.map(k => k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|') + ')(?![А-Яа-яЁёІіЇїЄєҐґ])', 'g');
  html = html.replace(re, m => q(dict[m]));
  html = html.replace('<html lang="ru">', '<html lang="uk">').split(`setLang('uk')" aria-label="Українська">UA<`).join(`setLang('ru')" aria-label="Русский">RU<`)
    .split("localeCompare(b.name,'ru')").join("localeCompare(b.name,'uk')");
  // В украинской версии криптовалюты среди способов оплаты нет
  html = html.replace(/<div class="option" data-pay="crypto"[^>]*>[^<]*<\/div>/, '');
  // Ошибки сервера приходят по-русски — переводим их прямо перед показом
  const srv = Object.fromEntries(['Прикрепите чек об оплате', 'Файл чека слишком большой', 'Чек должен быть изображением (JPG/PNG/WEBP) или PDF', 'осталось только', 'закончился', 'Уменьши количество в корзине.', 'Убери его из корзины.', 'Не удалось отправить заказ, попробуйте ещё раз', 'Ошибка сервера, попробуйте ещё раз или напишите в Telegram'].map(k => [k, q(dict[k])]));
  html = html.replace('</head>', `<script>(function(){var d=${JSON.stringify(srv)},a=window.alert;window.alert=function(m){m=String(m);for(var k in d)m=m.split(k).join(d[k]);a.call(window,m)}})()</script></head>`);
  const left = html.replace(/<script>\(function\(\)\{var d=.*?<\/script>/, '').split('\n').flatMap(l => (l.match(/[^<>'"`{}]*[ЫыЭэЁёЪъ][^<>'"`{}]*/g) || []).map(x => x.trim())).filter(x => x !== 'Русский');
  if (left.length) console.warn('uk.html: нет перевода в data/uk.json для:\n  ' + [...new Set(left)].slice(0, 20).join('\n  '));
  fs.writeFileSync(path.join(ROOT, 'uk.html'), html);
  console.log('uk.html собран');
}
buildUk();

// На Vercel «/» отдаёт ru.html или uk.html (язык выбирает vercel.json: cookie lang, затем страна), поэтому index.html там переименовываем
if (process.env.VERCEL) fs.renameSync(path.join(ROOT, 'index.html'), path.join(ROOT, 'ru.html'));
