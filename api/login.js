// api/login.js — POST {username, password}; sukses memasang cookie sesi HttpOnly.
const {
  getAuthConfig,
  normalizeUsername,
  verifyPassword,
  createSessionToken,
  sessionCookie,
  readJsonBody,
  sendJson,
} = require('./_auth');
const crypto = require('crypto');
const { recordSession, deviceFromUa, listSessions, removeDuplicateSessions } = require('./_sessions');
const { getAdminState, accountState, forceUpdateBlock, FORCE_UPDATE_ERROR } = require('./_adminstate');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
    return;
  }

  const config = getAuthConfig();
  if (!config.configured) {
    sendJson(res, 503, {
      ok: false,
      error: 'Perlindungan Joyplay belum diaktifkan. Atur JOYPLAY_USERS di Vercel lalu redeploy.',
    });
    return;
  }
  if (!config.valid) {
    sendJson(res, 503, {
      ok: false,
      error: 'Konfigurasi akses Joyplay belum valid. Periksa JOYPLAY_USERS di Vercel lalu redeploy.',
    });
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    sendJson(res, 400, { ok: false, error: 'Data login tidak valid.' });
    return;
  }

  // App di bawah versi minimum tidak boleh masuk sama sekali, wajib update
  // dulu. App lama (tanpa header versi) dikenali dari platform body/UA.
  const loginBlock = forceUpdateBlock(req, await getAdminState(),
    body && typeof body.platform === 'string' ? body.platform.toLowerCase() : '');
  if (loginBlock) {
    sendJson(res, 426, { ok: false, error: FORCE_UPDATE_ERROR,
      forceUpdate: loginBlock.forceUpdate });
    return;
  }

  const username = normalizeUsername(body && body.username);
  const password = body && typeof body.password === 'string' ? body.password : '';
  const stored = Object.prototype.hasOwnProperty.call(config.users, username)
    ? config.users[username]
    : 'joyplay-unknown-user-dummy-password';

  if (!username || !verifyPassword(password, stored) ||
      !Object.prototype.hasOwnProperty.call(config.users, username)) {
    sendJson(res, 401, { ok: false, error: 'Username atau password salah.' });
    return;
  }

  const adminState = await getAdminState();
  const acct = accountState(adminState, username);
  if (acct.blocked) {
    sendJson(res, 403, { ok: false, error: 'Akun ini diblokir pemilik Joyplay.' });
    return;
  }
  const deviceLimit = Math.max(1, parseInt(acct.deviceLimit, 10) || 8);
  const deviceId = String(body.deviceId || '').slice(0, 100);
  const deviceName = String(body.device || '').slice(0, 80) ||
    deviceFromUa(req.headers['user-agent']);
  // Login ulang perangkat yang sama mengganti sesi lamanya, bukan
  // menambah baris baru dan bukan memakan batas perangkat lagi.
  if (deviceId) await removeDuplicateSessions(username, deviceId, deviceName, '');
  const activeSessions = (await listSessions().catch(() => []))
    .filter((s) => s.username === username);
  if (activeSessions.length >= deviceLimit) {
    sendJson(res, 403, { ok: false,
      error: 'Batas perangkat tercapai (maksimal ' + deviceLimit + ' perangkat per akun). Keluarkan perangkat lain dulu.' });
    return;
  }

  const sid = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  await recordSession(sid, {
    username,
    device: deviceName,
    deviceId: deviceId || undefined,
    appVersion: String(body.appVersion || '').slice(0, 30) || undefined,
    platform: String(body.platform || '').slice(0, 40) || 'web',
    loginAt: now,
    lastActive: now,
  });
  const token = createSessionToken(username, config.raw, sid);
  res.setHeader('Set-Cookie', sessionCookie(token));
  sendJson(res, 200, { ok: true, username });
};
