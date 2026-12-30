// api/me.js — identitas profil dari cookie sesi, atau mode terbuka bila env belum diset.
const { getAuthConfig, getSession, sendJson } = require('./_auth');
const { touchSession, isRevoked } = require('./_sessions');
const { getAdminState, accountState, isBlocked, forceUpdateBlock, FORCE_UPDATE_ERROR } = require('./_adminstate');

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
  // Paksa update dicek sebelum login: app di bawah versi minimum menerima
  // 426 + data forceUpdate/announcement agar layar blokirnya tampil dengan
  // tombol Perbarui, tidak bisa masuk dulu. Pengumuman hanya untuk sesi valid.
  const state = await getAdminState();
  const block = forceUpdateBlock(req, state);
  if (block) {
    sendJson(res, 426, { ok: false, username: username || null,
      error: FORCE_UPDATE_ERROR, forceUpdate: block.forceUpdate,
      announcement: username ? state.announcement : { text: '', updatedAt: 0 } });
    return;
  }
  if (session && session.sid && await isRevoked(session.sid)) {
    sendJson(res, 401, { username: null, error: 'Sesi dikeluarkan dari perangkat lain.' });
    return;
  }
  if (username && await isBlocked(username)) {
    sendJson(res, 403, { username: null, error: 'Akun ini diblokir pemilik Joyplay.' });
    return;
  }
  if (session && session.sid) touchSession(session.sid, {
    deviceId: String(req.headers['x-joyplay-device-id'] || '').slice(0, 100),
    appVersion: String(req.headers['x-joyplay-version-name'] || '').slice(0, 30),
    platform: String(req.headers['x-joyplay-platform'] || '').slice(0, 40),
  });
  if (!username) {
    sendJson(res, 401, { username: null, error: 'Silakan masuk terlebih dahulu.' });
    return;
  }
  const acct = accountState(state, username);
  sendJson(res, 200, { username,
    announcement: state.announcement, forceUpdate: state.forceUpdate,
    addonPin: acct.addonPin ? { salt: acct.addonPin.salt, hash: acct.addonPin.hash } : null,
    disabledProfiles: acct.disabledProfiles });
};
