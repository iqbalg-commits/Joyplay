// api/me.js — identitas profil dari cookie sesi, atau mode terbuka bila env belum diset.
const { getAuthConfig, getSession, sendJson } = require('./_auth');
const { touchSession, isRevoked } = require('./_sessions');
const { getAdminState, accountState, isBlocked } = require('./_adminstate');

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
  if (username && await isBlocked(username)) {
    sendJson(res, 403, { username: null, error: 'Akun ini diblokir pemilik Joyplay.' });
    return;
  }
  if (session && session.sid) touchSession(session.sid);
  if (!username) {
    sendJson(res, 401, { username: null, error: 'Silakan masuk terlebih dahulu.' });
    return;
  }
  const state = await getAdminState();
  const acct = accountState(state, username);
  sendJson(res, 200, { username,
    announcement: state.announcement, forceUpdate: state.forceUpdate,
    addonPin: acct.addonPin ? { salt: acct.addonPin.salt, hash: acct.addonPin.hash } : null,
    disabledProfiles: acct.disabledProfiles });
};
