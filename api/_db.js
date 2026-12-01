// api/_db.js — маленький клиент Upstash Redis через REST (без зависимостей).
// Переменные создаёт интеграция Vercel ↔ Upstash: KV_REST_API_URL / KV_REST_API_TOKEN
// (или UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN).

const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

const enabled = () => Boolean(URL_ && TOKEN);

async function cmd(...args) {
  if (!enabled()) throw new Error('database is not configured');
  const r = await fetch(URL_, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args.map(a => (typeof a === 'number' ? String(a) : a)))
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || `redis ${r.status}`);
  return j.result;
}

async function pipeline(commands) {
  if (!enabled()) throw new Error('database is not configured');
  if (!commands.length) return [];
  const r = await fetch(URL_.replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands.map(c => c.map(a => (typeof a === 'number' ? String(a) : a))))
  });
  const j = await r.json().catch(() => []);
  if (!r.ok || !Array.isArray(j)) throw new Error(`redis pipeline ${r.status}`);
  return j.map(x => x.result);
}

// HGETALL отдаёт плоский массив [k1, v1, k2, v2…] — превращаем в объект
function toObj(arr) {
  const o = {};
  if (!Array.isArray(arr)) return o;
  for (let i = 0; i + 1 < arr.length; i += 2) o[arr[i]] = arr[i + 1];
  return o;
}

async function hgetall(key) { return toObj(await cmd('HGETALL', key)); }

module.exports = { enabled, cmd, pipeline, hgetall, toObj };
