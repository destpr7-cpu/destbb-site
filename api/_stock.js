// api/_stock.js — остатки по размерам в Redis (hash "stock", поле "<id>|<размер>" → количество).
// Нет поля = остаток не учитывается (продаём без ограничения).
const db = require('./_db');

const KEY = 'stock';
// Размер, который делаем из другого (sizeNotes[].from в products.json: S = M с укороченными рукавами), списывается с него
const FROM = {};
for (const p of require('../data/products.json').products || []) for (const n of p.sizeNotes || []) if (n && n.size && n.from && n.size !== n.from) FROM[`${p.id}|${n.size}`] = `${p.id}|${n.from}`;
const field = (id, size) => FROM[`${id}|${size}`] || `${id}|${size}`;

// Проверить и списать всё одним атомарным действием (Lua выполняется в Redis целиком).
// Если чего-то не хватает — ничего не списывается.
const RESERVE = `
for i = 1, #ARGV, 2 do
  local v = redis.call('HGET', KEYS[1], ARGV[i])
  if v and tonumber(v) < tonumber(ARGV[i + 1]) then return {'short', ARGV[i], v} end
end
local out = {'ok'}
for i = 1, #ARGV, 2 do
  if redis.call('HEXISTS', KEYS[1], ARGV[i]) == 1 then
    local n = redis.call('HINCRBY', KEYS[1], ARGV[i], -tonumber(ARGV[i + 1]))
    table.insert(out, ARGV[i]); table.insert(out, tostring(n))
  end
end
return out`;

// items: [{id, size, qty}] → { ok:true, taken:{field:qty}, left:{field:n} } | { ok:false, field, left }
async function reserve(items) {
  const need = {};
  for (const i of items) need[field(i.id, i.size)] = (need[field(i.id, i.size)] || 0) + i.qty;
  const args = Object.entries(need).flatMap(([f, q]) => [f, String(q)]);
  const r = await db.cmd('EVAL', RESERVE, '1', KEY, ...args);
  if (r[0] === 'short') return { ok: false, field: r[1], left: Math.max(0, Number(r[2]) || 0) };
  const left = {}, taken = {};
  for (let k = 1; k + 1 < r.length; k += 2) { left[r[k]] = Number(r[k + 1]); taken[r[k]] = need[r[k]]; }
  return { ok: true, taken, left };
}

// Вернуть списанное (если заказ не ушёл)
async function release(taken) {
  const cmds = Object.entries(taken || {}).map(([f, q]) => ['HINCRBY', KEY, f, String(q)]);
  if (cmds.length) await db.pipeline(cmds);
}

async function getAll() {
  const o = await db.hgetall(KEY), out = {};
  for (const [k, v] of Object.entries(o)) out[k] = Math.max(0, Number(v) || 0);
  for (const [k, src] of Object.entries(FROM)) { if (src in out) out[k] = out[src]; else delete out[k]; }
  return out;
}

module.exports = { KEY, field, reserve, release, getAll };
