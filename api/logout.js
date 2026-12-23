// api/logout.js — menghapus cookie sesi Joyplay.
const { clearedSessionCookie, sendJson } = require('./_auth');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
    return;
  }
  res.setHeader('Set-Cookie', clearedSessionCookie());
  sendJson(res, 200, { ok: true });
};
