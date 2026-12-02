// api/badge.js — картинка-плашка для заказа в боте: /api/badge?s=track|sent&t=НОМЕР
const { renderBadge } = require('./_badge');

module.exports = function handler(req, res) {
  const q = req.query || {};
  const s = q.s === 'sent' ? 'sent' : 'track';
  const t = String(q.t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  const png = renderBadge(s, t);
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.status(200).send(png);
};
