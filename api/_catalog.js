// api/_catalog.js — единый каталог для сервера. Источник: data/products.json (его правит админка /admin).
const data = require('../data/products.json');

const USD_RATE = 45.5;
const list = (data.products || []).filter(p => p && p.id);

const num = v => (v === '' || v == null ? 0 : Number(v) || 0);
const finalPrice = p => num(p.salePrice) || num(p.price);

// Для проверки заказа: цена со скидкой, только размеры в наличии, скрытые товары не продаются
const CATALOG = {};
for (const p of list) {
  if (p.hidden) continue;
  const sold = p.soldOutSizes || [];
  CATALOG[p.id] = {
    name: p.name + (p.preorder ? ' · ПРЕДЗАКАЗ' : ''),
    price: finalPrice(p),
    sizes: (p.sizes || []).filter(s => !sold.includes(s))
  };
}

// Для превью ссылок /products/<slug> (Instagram, Telegram…)
const PRODUCTS = {};
for (const p of list) {
  if (p.hidden) continue;
  const fp = finalPrice(p), full = num(p.price);
  const price = `${fp.toLocaleString('ru-RU')} грн / $${Math.round(fp / USD_RATE)}`
    + (num(p.salePrice) && full > fp ? ` (вместо ${full.toLocaleString('ru-RU')} грн)` : '')
    + (p.preorder ? ' · ПРЕДЗАКАЗ' : '');
  const desc = String(p.shortDescription || p.description || '').replace(/\s+/g, ' ').trim();
  PRODUCTS[p.id] = { name: p.name, price, image: (p.images || [])[0] || '', desc };
}
if (PRODUCTS.scarf) PRODUCTS['great-schema'] = PRODUCTS.scarf; // старая ссылка шарфа GREAT SCHEMA

module.exports = { CATALOG, PRODUCTS, USD_RATE };
