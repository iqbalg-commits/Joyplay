// api/session-profile.js — app Android/TV melaporkan profil aktif saat
// dibuka dan saat ganti profil, tanpa menunggu perubahan userdata.
const { getAuthConfig, getSession, readJsonBody, sendJson } = require('./_auth');
const {
  updateSessionProfile, removeDuplicateSessions, isRevoked,
} = require('./_sessions');
const {
  getAdminState, isBlocked, forceUpdateBlock, FORCE_UPDATE_ERROR,
} = require('./_adminstate');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
    return;
  }
  const config = getAuthConfig();
  const session = config.valid ? getSession(req, config) : null;
  if (!session || !session.sid) {
    sendJson(res, 401, { ok: false, error: 'Silakan masuk terlebih dahulu.' });
    return;
  }
  const block = forceUpdateBlock(req, await getAdminState());
  if (block) {
    sendJson(res, 426, { ok: false, error: FORCE_UPDATE_ERROR, forceUpdate: block.forceUpdate });
    return;
  }
  if (await isRevoked(session.sid) || await isBlocked(session.username)) {
    sendJson(res, 401, { ok: false, error: 'Sesi tidak berlaku.' });
    return;
  }
  let body;
  try { body = await readJsonBody(req); } catch (e) {
    sendJson(res, 400, { ok: false, error: 'Data profil tidak valid.' });
    return;
  }
  const profileId = String(body.profileId || '').slice(0, 100);
  const profileName = String(body.profileName || 'Profil').slice(0, 80);
  const meta = {
    deviceId: String(body.deviceId || req.headers['x-joyplay-device-id'] || '').slice(0, 100),
    device: String(body.device || '').slice(0, 80),
    appVersion: String(body.appVersion || req.headers['x-joyplay-version-name'] || '').slice(0, 30),
    platform: String(body.platform || req.headers['x-joyplay-platform'] || '').slice(0, 40),
  };
  if (!profileId) {
    sendJson(res, 400, { ok: false, error: 'Profil wajib diisi.' });
    return;
  }
  await updateSessionProfile(session.sid, profileId, profileName, meta);
  if (meta.deviceId) {
    await removeDuplicateSessions(session.username, meta.deviceId, meta.device, session.sid);
  }
  sendJson(res, 200, { ok: true });
};
