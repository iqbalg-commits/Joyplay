// api/me.js — identitas profil dari cookie sesi, atau mode terbuka bila env belum diset.
const { getAuthConfig, getSession, sendJson } = require('./_auth');
const { touchSession, isRevoked } = require('./_sessions');

module.exports = async (req, res) => {
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
    return;
  }

  const config = getAuthConfig();
  if (!config.configured) {
    sendJson(res, 200, { username: null, open: true });
    return;
  }
  if (!config.valid) {
    sendJson(res, 503, {
      username: null,
      error: 'Konfigurasi akses Joyplay belum valid. Periksa JOYPLAY_USERS di Vercel lalu redeploy.',
    });
    return;
  }

  const session = getSession(req, config);
  const username = session ? session.username : null;
  if (session && session.sid && await isRevoked(session.sid)) {
    sendJson(res, 401, { username: null, error: 'Sesi dikeluarkan dari perangkat lain.' });
    return;
  }
  if (session && session.sid) touchSession(session.sid);
  if (!username) {
    sendJson(res, 401, { username: null, error: 'Silakan masuk terlebih dahulu.' });
    return;
  }
  sendJson(res, 200, { username });
};
