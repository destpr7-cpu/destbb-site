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

// ---------- Оплата через mono: data/pay.json { "live": true } показывает её всем ----------
if (JSON.parse(fs.readFileSync(path.join(ROOT, 'data/pay.json'), 'utf8')).live === true) {
  const f = path.join(ROOT, 'index.html'), h = fs.readFileSync(f, 'utf8');
  if (!h.includes('/*MONO-LIVE*/')) throw new Error('В index.html нет метки MONO-LIVE');
  fs.writeFileSync(f, h.replace(/\/\*MONO-LIVE\*\/\w+\/\*END\*\//, '/*MONO-LIVE*/true/*END*/'));
  console.log('оплата mono включена для всех');
}

// ---------- 3D-модель в карточке: кнопка появляется, когда в репозитории лежит вся папка 3d ----------
{
  const need = ['index.html', 'app.js', 'cloth.js', 'bones.bin.gz', ...['m', 'l', 'xl'].flatMap(k => [`long-${k}.glb.gz`, `cloth-${k}.bin.gz`, `bind-${k}.bin.gz`, `shapes-${k}.bin.gz`])];
  const miss = need.filter(f => !fs.existsSync(path.join(ROOT, '3d', f)));
  if (!miss.length) {
    const f = path.join(ROOT, 'index.html'), h = fs.readFileSync(f, 'utf8');
    if (!h.includes('/*HAS3D*/false/*END*/')) throw new Error('В index.html нет метки HAS3D');
    fs.writeFileSync(f, h.replace('/*HAS3D*/false/*END*/', '/*HAS3D*/true/*END*/'));
    console.log('3D-модель включена');
  } else if (miss.length < need.length) console.warn('3D-модель выключена, не хватает файлов: ' + miss.join(', '));
}

// ---------- Украинская и английская версии: uk.html и en.html собираются из готового index.html по словарям data/uk.json и data/en.json ----------
function buildLang(lang) {
  const dict = JSON.parse(fs.readFileSync(path.join(ROOT, `data/${lang}.json`), 'utf8')).text;
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\/\*(?!\/?CMS)[^*]*\*\//g, '');
  const names = new Intl.DisplayNames([lang], { type: 'region' });
  const q = s => s.replace(/['’ʼ]/g, '’');
  const SHORT = lang === 'uk' ? { US: 'США', HK: 'Гонконг', MO: 'Макао', ZA: 'ПАР', CF: 'ЦАР', AE: 'ОАЕ', MM: 'М’янма', PS: 'Палестина' } : { US: 'USA', HK: 'Hong Kong', MO: 'Macao', MM: 'Myanmar', PS: 'Palestine' };
  const nm = c => SHORT[c] || q(names.of(c));
  html = html.replace(/\['([A-Z]{2})','[^']+'\]/g, (m, c) => `['${c}','${nm(c)}']`)
    .replace(/\{code:'([A-Z]{2})',name:'[^']+'/g, (m, c) => `{code:'${c}',name:'${nm(c)}'`);
  // Фразы, где в английском другой порядок слов
  if (lang === 'en') for (const [a, b] of [
    ["осталось '+n+' шт.<", "'+n+' left<"],
    ["'Осталось только '+stockLeft(id,size)+' шт. этого размера'", "'Only '+stockLeft(id,size)+' left in this size'"],
    ["' — осталось только '+left+' шт.'", "' — only '+left+' left'"],
    ["'ОСТАЛОСЬ '+left+' РАЗМ.'", "left+(left===1?' SIZE LEFT':' SIZES LEFT')"],
    ['С этого заказа вернётся ${d.cashbackPct}% бонусами после отправки', 'You’ll get ${d.cashbackPct}% back in bonuses after this order ships'],
    ["return n.toLocaleString('ru-RU')+' грн / $'+Math.round(n/USD_RATE)", "return '$'+Math.round(n/USD_RATE)+' / '+n.toLocaleString('en-US')+' UAH'"]
  ]) { if (!html.includes(a)) console.warn('en.html: не нашёл в index.html: ' + a); html = html.split(a).join(b); }
  const keys = Object.keys(dict).sort((a, b) => b.length - a.length);
  const re = new RegExp('(?<![А-Яа-яЁёІіЇїЄєҐґ])(?:' + keys.map(k => k.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|') + ')(?![А-Яа-яЁёІіЇїЄєҐґ])', 'g');
  html = html.replace(re, m => q(dict[m]));
  if (lang === 'en') html = html.replace(/(?<![А-Яа-яЁё])до (?=−\d+%)/g, 'up to ');
  html = html.replace('<html lang="ru">', `<html lang="${lang}">`).split('<option value="ru" selected>').join('<option value="ru">').split(`<option value="${lang}">`).join(`<option value="${lang}" selected>`)
    .split("localeCompare(b.name,'ru')").join(`localeCompare(b.name,'${lang}')`);
  // В украинской версии криптовалюты среди способов оплаты нет
  if (lang === 'uk') html = html.replace(/<div class="option" data-pay="crypto"[^>]*>[^<]*<\/div>/, '');
  if (lang === 'en') html = html.split('href="/info').join('href="/info-en');
  // Ошибки сервера приходят по-русски — переводим их прямо перед показом
  const srv = Object.fromEntries(['Прикрепите чек об оплате', 'Файл чека слишком большой', 'Чек должен быть изображением (JPG/PNG/WEBP) или PDF', 'осталось только', 'закончился', 'Уменьши количество в корзине.', 'Убери его из корзины.', 'Не удалось отправить заказ, попробуйте ещё раз', 'Ошибка сервера, попробуйте ещё раз или напишите в Telegram'].map(k => [k, q(dict[k])]));
  if (lang === 'en') srv['шт.'] = 'pcs.';
  let add = `<script>(function(){var d=${JSON.stringify(srv)},a=window.alert;window.alert=function(m){m=String(m);for(var k in d)m=m.split(k).join(d[k]);a.call(window,m)}})()</script>`;
  // Размеры вида «200х21 см» уходят в заказ как есть, на английской странице меняется только то, что видно на экране
  if (lang === 'en') add += `<script>document.addEventListener('DOMContentLoaded',function(){var w=function(n){if(n.nodeType===3){var v=n.nodeValue;if(v.indexOf('см')>=0){var t=v.replace(/(\\d)х(\\d)/g,'$1×$2').replace(/(\\d\\+?\\s*)см(?![а-яё])/gi,'$1cm');if(t!==v)n.nodeValue=t}}else if(n.nodeType===1&&n.tagName!=='SCRIPT'&&n.tagName!=='STYLE')n.childNodes.forEach(w)};w(document.body);new MutationObserver(function(l){l.forEach(function(m){if(m.type==='characterData')w(m.target);else m.addedNodes.forEach(w)})}).observe(document.body,{childList:true,subtree:true,characterData:true})})</script>`;
  html = html.replace('</head>', () => add + '</head>');
  const bad = lang === 'uk' ? /[^<>'"`{}]*[ЫыЭэЁёЪъ][^<>'"`{}]*/g : /[^<>'"`{}]*[А-Яа-яЁё][^<>'"`{}]*/g;
  const left = html.replace(/<script>\(function\(\)\{var d=.*?<\/script>/, '').replace(/<script>document\.addEventListener\('DOMContentLoaded',function\(\)\{var w=.*?<\/script>/, '').split('\n').filter(l => !/^\s*\/\//.test(l)).flatMap(l => (l.match(bad) || []).map(x => x.trim())).filter(x => !/^[\d\s×хx+,–-]*см\.?$/.test(x));
  if (left.length) console.warn(`${lang}.html: нет перевода в data/${lang}.json для:\n  ` + [...new Set(left)].slice(0, 30).join('\n  '));
  fs.writeFileSync(path.join(ROOT, `${lang}.html`), html);
  console.log(`${lang}.html собран`);
  return t => q(t.replace(re, m => dict[m]));
}
const TO = { ru: t => t, uk: buildLang('uk'), en: buildLang('en') };

// ---------- SEO: заголовки, описания, превью ссылок, страницы товаров p/ru|uk|en/<товар>/index.html, sitemap.xml, 404.html ----------
// Всё берётся из data/products.json, при добавлении товара в админке обновляется само.
function buildSeo() {
  const SITE = 'https://destbb.com';
  const { PRODUCTS } = require('./api/_catalog');
  const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const abs = u => (/^https?:/.test(u) ? u : SITE + encodeURI(u));
  const slugOf = id => (id === 'scarf' ? 'great-schema' : id);
  const RATE = Number((fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').match(/USD_RATE=([\d.]+)/) || [])[1]) || 45;
  // Адреса языков. «/» сам выбирает язык, для гугла это русская версия, украинская и английская живут на /ua и /en
  const PRE = { ru: '', uk: '/ua', en: '/en' };
  const addr = (lang, p) => SITE + PRE[lang] + p;
  const home = lang => (lang === 'ru' ? `${SITE}/` : SITE + PRE[lang]);
  const alt = f => [['uk', f('uk')], ['ru', f('ru')], ['en', f('en')], ['x-default', f('en')]];
  const T = {
    ru: { file: 'index.html', locale: 'ru_UA', kind: { scarf: 'Вязаный шарф', longsleeve: 'Лонгслив' }, buy: 'купить в dest.bb', sizes: 'Размеры', price: 'Цена', ship: 'Доставка по Украине и за границу.',
      title: 'dest.bb — лонгсливы и вязаные шарфы с авторским дизайном', desc: 'Лонгсливы и вязаные шарфы с авторской графикой, небольшие дропы. Доставка по Украине Новой почтой и за границу.' },
    uk: { file: 'uk.html', locale: 'uk_UA', kind: { scarf: 'В’язаний шарф', longsleeve: 'Лонгслів' }, buy: 'купити в dest.bb', sizes: 'Розміри', price: 'Ціна', ship: 'Доставка по Україні та за кордон.',
      title: 'dest.bb — лонгсліви та в’язані шарфи з авторським дизайном', desc: 'Лонгсліви та в’язані шарфи з авторською графікою, невеликі дропи. Доставка по Україні Новою поштою та за кордон.' },
    en: { file: 'en.html', locale: 'en_US', kind: { scarf: 'Knit scarf', longsleeve: 'Longsleeve' }, buy: 'buy at dest.bb', sizes: 'Sizes', price: 'Price', ship: 'Worldwide shipping from Ukraine.',
      title: 'dest.bb — longsleeves and knit scarves with original graphics', desc: 'Longsleeves and knit scarves with original graphics, made in small drops in Ukraine. Worldwide shipping.' }
  };
  // Условия из /info: возврат 14 дней, обратную доставку оплачивает покупатель; Новая почта по области 115 грн (по городу дешевле)
  const RETURNS = { '@type': 'MerchantReturnPolicy', applicableCountry: 'UA', returnPolicyCategory: 'https://schema.org/MerchantReturnFiniteReturnWindow', merchantReturnDays: 14, returnMethod: 'https://schema.org/ReturnByMail', returnFees: 'https://schema.org/ReturnFeesCustomerResponsibility' };
  const SHIPPING = { '@type': 'OfferShippingDetails', shippingRate: { '@type': 'MonetaryAmount', value: '115', currency: 'UAH' }, shippingDestination: { '@type': 'DefinedRegion', addressCountry: 'UA' },
    deliveryTime: { '@type': 'ShippingDeliveryTime', transitTime: { '@type': 'QuantitativeValue', minValue: 1, maxValue: 3, unitCode: 'DAY' } } };
  const page = (html, m) => {
    const tags = [['name', 'description', m.desc], ['property', 'og:type', m.type], ['property', 'og:site_name', 'dest.bb'], ['property', 'og:locale', m.locale], ['property', 'og:title', m.ogTitle || m.title],
      ['property', 'og:description', m.ogDesc || m.desc], ['property', 'og:url', m.url], ['property', 'og:image', m.image], ['name', 'twitter:card', 'summary_large_image']]
      .map(([k, n, v]) => `<meta ${k}="${n}" content="${esc(v)}">`).join('');
    const ld = `<script type="application/ld+json">${JSON.stringify(m.ld).replace(/</g, '\\u003c')}</script>`;
    return html.replace(/<!--SEO-->.*?<!--\/SEO-->/s, '').replace(/<title>[^<]*<\/title>/, () => `<title>${esc(m.title)}</title><!--SEO-->${tags}<link rel="canonical" href="${m.url}">${m.alt.map(([l, u]) => `<link rel="alternate" hreflang="${l}" href="${u}">`).join('')}${ld}<!--/SEO-->`);
  };
  for (const [lang, t] of Object.entries(T)) {
    const f = path.join(ROOT, t.file), base = fs.readFileSync(f, 'utf8');
    for (const p of items) {
      const slug = slugOf(p.id), url = addr(lang, `/products/${slug}`);
      const short = (p.name.match(/«([^»]+)»/) || [0, p.name])[1];
      const title = `${t.kind[p.category] ? `${t.kind[p.category]} ${lang === 'en' ? `“${short}”` : `«${short}»`}` : p.name} — ${t.buy}`;
      const raw = String(p.description || p.shortDescription || '').replace(/Отправка по всему миру[^\n]*/g, '').replace(/\d+\s*[×xх]\s*\d+\s*см\.?/g, '').replace(/100% Acrylic/gi, '100% акрил').replace(/\s+/g, ' ').trim().replace(/([^.!?])$/, '$1.');
      const about = TO[lang](raw);
      const price = site[p.id].salePrice || site[p.id].price, sold = arr(p.soldOutSizes), left = arr(p.sizes).filter(s => !sold.includes(s));
      const desc = `${about} ${left.length ? `${t.sizes}: ${left.join(', ').replace(/см/g, lang === 'en' ? 'cm' : 'см')}. ` : ''}${t.price} ${lang === 'en' ? `$${Math.round(price / RATE)} (${price} UAH)` : `${price} грн`}. ${t.ship}`.trim();
      const images = arr(p.images).map(abs);
      const ld = { '@context': 'https://schema.org', '@type': 'Product', name: `${t.kind[p.category] || ''} ${short}`.trim(), description: about, image: images, sku: p.id, brand: { '@type': 'Brand', name: 'dest.bb' },
        offers: { '@type': 'Offer', url, price: String(price), priceCurrency: 'UAH', itemCondition: 'https://schema.org/NewCondition', availability: `https://schema.org/${!left.length ? 'OutOfStock' : p.preorder ? 'PreOrder' : 'InStock'}`, seller: { '@type': 'Organization', name: 'dest.bb' }, hasMerchantReturnPolicy: RETURNS, shippingDetails: SHIPPING } };
      const og = PRODUCTS[p.id] || {};
      const html = page(base, { title, desc, url, image: images[0], type: 'product', locale: t.locale, alt: alt(l => addr(l, `/products/${slug}`)), ogTitle: `${p.name} — dest.bb`, ogDesc: lang === 'ru' && og.price ? `${og.price}. ${p.preorder ? og.desc : og.desc.replace(/ · предзаказ/i, '')}` : desc, ld })
        .replace('id="galleryImage" src="" alt=""', () => `id="galleryImage" src="" alt="${esc(title.split(' — ')[0])}"`);
      for (const s of new Set([slug, p.id])) {
        const dir = path.join(ROOT, 'p', lang, s);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), html);
      }
    }
    const ld = { '@context': 'https://schema.org', '@type': 'OnlineStore', name: 'dest.bb', alternateName: 'destbb', url: `${SITE}/`, logo: `${SITE}/apple-touch-icon.png`, email: 'dest.pr7@gmail.com', sameAs: ['https://www.instagram.com/dest.bb'] };
    fs.writeFileSync(f, page(base, { title: t.title, desc: t.desc, url: home(lang), alt: alt(home), image: abs(arr(items[0].images)[0]), type: 'website', locale: t.locale, ld }));
  }
  const xml = u => esc(u).replace(/'/g, '&apos;');
  // В sitemap каждая страница на трёх языках, с пометкой, что это переводы друг друга
  const entry = (f, extra = '') => ['ru', 'uk', 'en'].map(l => `<url><loc>${f(l)}</loc>${alt(f).map(([h, u]) => `<xhtml:link rel="alternate" hreflang="${h}" href="${u}"/>`).join('')}${extra}</url>\n`).join('');
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n'
    + entry(home) + items.map(p => entry(l => addr(l, `/products/${slugOf(p.id)}`), arr(p.images).map(i => `<image:image><image:loc>${xml(abs(i))}</image:loc></image:image>`).join(''))).join('')
    + `<url><loc>${SITE}/info</loc></url>\n<url><loc>${SITE}/info-en</loc></url>\n</urlset>\n`);
  fs.writeFileSync(path.join(ROOT, 'robots.txt'), `User-agent: *\nDisallow: /admin\n\nSitemap: ${SITE}/sitemap.xml\n`);
  fs.writeFileSync(path.join(ROOT, '404.html'), '<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>404 — dest.bb</title><style>body{margin:0;min-height:100vh;display:grid;place-content:center;justify-items:center;gap:18px;background:#080808;color:#bbb;font:16px/1.5 Arial,sans-serif;text-align:center;padding:22px;box-sizing:border-box}h1{margin:0;color:#fff;font-size:72px;line-height:1}p{margin:0}a{border:1px solid #444;border-radius:99px;padding:12px 22px;color:#fff;text-decoration:none}</style></head><body><h1>404</h1><p>Такої сторінки немає<br>Такой страницы нет<br>Page not found</p><a href="/">dest.bb</a></body></html>\n');
  const app = path.join(ROOT, 'app.html');
  const ah = fs.readFileSync(app, 'utf8');
  if (!ah.includes('name="robots"')) fs.writeFileSync(app, ah.replace('</title>', '</title><meta name="robots" content="noindex">'));
  console.log(`SEO: ${items.length} товаров × 3 языка, sitemap.xml, robots.txt, 404.html`);
}
buildSeo();

// На Vercel «/» отдаёт ru.html, uk.html или en.html (язык выбирает vercel.json: cookie lang, затем Украина, затем язык браузера), поэтому index.html там переименовываем
if (process.env.VERCEL) fs.renameSync(path.join(ROOT, 'index.html'), path.join(ROOT, 'ru.html'));
