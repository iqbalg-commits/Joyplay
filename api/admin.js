// api/admin.js — Pengaturan Pusat /settingcenter. Password admin TIDAK plaintext:
// env JOYPLAY_ADMIN_HASH = sha256 hex. POST {password} -> cookie admin 1 jam.
// GET (admin): semua akun+profil(+PIN), sesi, add-on (host saja, URL kunci tidak
// pernah dikirim), riwayat, state admin. POST {action,...} (admin): kontrol penuh.
const crypto = require('crypto');
const { getAuthConfig, getSession, readJsonBody, sendJson, signPayload, parseCookies, verifyPassword, normalizeUsername } = require('./_auth');
const { kv, listSessions, revokeSession } = require('./_sessions');
const { getAdminState, saveAdminState, accountState, setBlocked, pinHash, newSalt, recoverPin } = require('./_adminstate');
const ADMIN_COOKIE = 'joyplay_admin';
const MAX_DEVICE_LIMIT = 8;

function adminConfigured() {
  const h = String(process.env.JOYPLAY_ADMIN_HASH || '').trim();
  return /^[0-9a-f]{64}$/i.test(h.replace(/^sha256:/i, ''));
}
function isAdmin(req, config) {
  const token = parseCookies(req)[ADMIN_COOKIE] || '';
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expiry, sig] = parts;
  if (!/^\d+$/.test(expiry) || Number(expiry) <= Math.floor(Date.now() / 1000)) return false;
  return sig === signPayload('admin.' + expiry, config.raw);
}
async function kvJson(key, fallback) {
  try {
    const raw = await kv(['GET', key]);
    if (raw == null) return fallback;
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) { return fallback; }
}
function recentHistory(slice) {
  if (!slice || typeof slice !== 'object') return [];
  const out = [];
  const progress = slice.progress && typeof slice.progress === 'object' ? slice.progress : {};
  for (const p of Object.values(progress)) {
    if (p && typeof p === 'object') out.push({
      name: String(p.name || p.id || ''), type: String(p.type || ''),
      season: p.season != null ? p.season : null, episode: p.episode != null ? p.episode : null,
      episodeTitle: String(p.episodeTitle || ''), at: Number(p.updatedAt) || 0, kind: 'progress' });
  }
  const watched = slice.watched && typeof slice.watched === 'object' ? slice.watched : {};
  for (const w of Object.values(watched)) {
    if (w && typeof w === 'object') out.push({
      name: String(w.name || w.id || ''), type: String(w.type || ''),
      season: w.season != null ? w.season : null, episode: w.episode != null ? w.episode : null,
      episodeTitle: '', at: Number(w.at) || 0, kind: 'watched' });
  }
  return out.filter(h => h.name).sort((a, b) => b.at - a.at).slice(0, 10);
}
function maskedAddons(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => {
    const urlText = typeof item === 'string' ? item : (item && item.url) || '';
    let host = '';
    try { host = new URL(urlText).host; } catch (e) {}
    // URL add-on bisa membawa kunci: hanya host yang dikirim ke panel.
    return { index, host: host || '(tidak valid)', disabled: !!(item && item.disabled) };
  });
}
async function buildOverview(config, session) {
  const state = await getAdminState();
  const sessions = await listSessions();
  const accounts = [];
  for (const username of Object.keys(config.users).sort()) {
    const acct = accountState(state, username);
    const userdata = await kvJson('joyplay:userdata:' + username, null);
    const addons = await kvJson('joyplay:addons:' + username, []);
    const profilesRaw = userdata && Array.isArray(userdata.profiles) ? userdata.profiles : [];
    const profileData = userdata && userdata.profileData && typeof userdata.profileData === 'object'
      ? userdata.profileData : {};
    const profiles = profilesRaw.slice(0, 5).map(p => ({
      id: String(p.id || ''), name: String(p.name || 'Profil'), avatar: Number(p.avatar) || 0,
      pin: recoverPin(p.pinSalt, p.pinHash), hasPin: !!p.pinHash,
      disabled: acct.disabledProfiles.includes(String(p.id || '')) || !!p.disabled,
      history: recentHistory(profileData[p.id]),
    }));
    accounts.push({
      username,
      blocked: !!acct.blocked,
      deviceLimit: Math.min(MAX_DEVICE_LIMIT, Number(acct.deviceLimit) || MAX_DEVICE_LIMIT),
      addonPin: acct.addonPin ? acct.addonPin.pin : null,
      profiles,
      accountHistory: profiles.length ? [] : recentHistory(userdata),
      addons: maskedAddons(addons),
      sessions: sessions.filter(s => s.username === username)
        .map(s => {
          // Nama profil selalu dari daftar profil terbaru (ikut rename),
          // cadangan nama tersimpan di sesi saat terakhir sinkron.
          const prof = profiles.find(p => p.id && p.id === s.profileId);
          return { ...s, current: s.sid === session.sid,
            profileName: prof ? prof.name : (s.profileName || null) };
        }),
    });
  }
  return { ok: true, accounts, announcement: state.announcement, forceUpdate: state.forceUpdate,
    maxDeviceLimit: MAX_DEVICE_LIMIT };
}

async function mutateUserdata(username, fn) {
  const key = 'joyplay:userdata:' + username;
  const userdata = await kvJson(key, null);
  if (!userdata || typeof userdata !== 'object') throw new Error('Data akun belum ada.');
  fn(userdata);
  userdata.updatedAt = Date.now();
  await kv(['SET', key, JSON.stringify(userdata)]);
}
function findProfile(userdata, profileId) {
  const list = Array.isArray(userdata.profiles) ? userdata.profiles : [];
  const profile = list.find(p => String(p.id) === String(profileId));
  if (!profile) throw new Error('Profil tidak ditemukan.');
  return profile;
}

async function handleAction(body, config) {
  const action = String(body.action || '');
  const username = normalizeUsername(body.username);
  const state = await getAdminState();
  const needUser = () => {
    if (!username || !Object.prototype.hasOwnProperty.call(config.users, username)) {
      throw new Error('Akun tidak ditemukan.');
    }
    return accountState(state, username);
  };
  switch (action) {
    case 'renameProfile': {
      needUser();
      const name = String(body.name || '').trim().slice(0, 40);
      if (!name) throw new Error('Nama kosong.');
      await mutateUserdata(username, ud => { findProfile(ud, body.profileId).name = name; });
      break;
    }
    case 'setProfilePin': {
      needUser();
      const pin = String(body.pin || '');
      if (!/^\d{4}$/.test(pin)) throw new Error('PIN harus 4 angka.');
      await mutateUserdata(username, ud => {
        const p = findProfile(ud, body.profileId);
        p.pinSalt = newSalt(); p.pinHash = pinHash(pin, p.pinSalt);
      });
      break;
    }
    case 'removeProfilePin': {
      needUser();
      await mutateUserdata(username, ud => {
        const p = findProfile(ud, body.profileId);
        p.pinSalt = null; p.pinHash = null;
      });
      break;
    }
    case 'disableProfile': {
      const acct = needUser();
      const pid = String(body.profileId || '');
      const disabled = !!body.disabled;
      acct.disabledProfiles = disabled
        ? Array.from(new Set([...acct.disabledProfiles, pid]))
        : acct.disabledProfiles.filter(id => id !== pid);
      await saveAdminState(state);
      await mutateUserdata(username, ud => { findProfile(ud, pid).disabled = disabled; })
        .catch(() => {});
      break;
    }
    case 'kick': {
      await revokeSession(String(body.sid || ''));
      break;
    }
    case 'kickAll': {
      needUser();
      const sessions = await listSessions();
      for (const s of sessions.filter(x => x.username === username)) await revokeSession(s.sid);
      break;
    }
    case 'blockAccount': {
      const acct = needUser();
      acct.blocked = !!body.blocked;
      await saveAdminState(state);
      await setBlocked(username, acct.blocked);
      if (acct.blocked) {
        const sessions = await listSessions();
        for (const s of sessions.filter(x => x.username === username)) await revokeSession(s.sid);
      }
      break;
    }
    case 'setDeviceLimit': {
      const acct = needUser();
      const limit = Math.max(1, Math.min(MAX_DEVICE_LIMIT, parseInt(body.limit, 10) || MAX_DEVICE_LIMIT));
      acct.deviceLimit = limit;
      await saveAdminState(state);
      break;
    }
    case 'toggleAddon': {
      needUser();
      const key = 'joyplay:addons:' + username;
      const list = await kvJson(key, []);
      if (!Array.isArray(list) || !list[body.index]) throw new Error('Add-on tidak ditemukan.');
      const item = list[body.index];
      list[body.index] = typeof item === 'string'
        ? { url: item, disabled: !!body.disabled }
        : { ...item, disabled: !!body.disabled };
      await kv(['SET', key, JSON.stringify(list)]);
      break;
    }
    case 'setAddonPin': {
      const acct = needUser();
      const pin = String(body.pin || '');
      if (pin === '') acct.addonPin = null;
      else {
        if (!/^\d{4}$/.test(pin)) throw new Error('PIN harus 4 angka.');
        const salt = newSalt();
        acct.addonPin = { salt, hash: pinHash(pin, salt), pin };
      }
      await saveAdminState(state);
      break;
    }
    case 'setAnnouncement': {
      state.announcement = { text: String(body.text || '').slice(0, 500), updatedAt: Date.now() };
      await saveAdminState(state);
      break;
    }
    case 'setForceUpdate': {
      state.forceUpdate = {
        androidMinVersionCode: Math.max(0, parseInt(body.androidMinVersionCode, 10) || 0),
        tvMinVersionCode: Math.max(0, parseInt(body.tvMinVersionCode, 10) || 0),
        notes: String(body.notes || '').slice(0, 500),
      };
      await saveAdminState(state);
      break;
    }
    default:
      throw new Error('Aksi tidak dikenal.');
  }
}

module.exports = async (req, res) => {
  const config = getAuthConfig();
  const session = getSession(req, config);
  if (!session) { sendJson(res, 401, { ok: false, error: 'Silakan masuk terlebih dahulu.' }); return; }
  if (!adminConfigured()) {
    sendJson(res, 503, { ok: false, setup: true,
      error: 'Pengaturan Pusat belum diaktifkan. Atur JOYPLAY_ADMIN_HASH (sha256 password) di Vercel lalu redeploy.' });
    return;
  }
  try {
    if (req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (body && body.action) {
        if (!isAdmin(req, config)) { sendJson(res, 403, { ok: false, locked: true, error: 'Pengaturan Pusat terkunci.' }); return; }
        await handleAction(body, config);
        sendJson(res, 200, await buildOverview(config, session));
        return;
      }
      const stored = 'sha256:' + String(process.env.JOYPLAY_ADMIN_HASH).trim().replace(/^sha256:/i, '');
      if (!verifyPassword(String(body.password || ''), stored)) {
        sendJson(res, 401, { ok: false, error: 'Password Pengaturan Pusat salah.' }); return;
      }
      const expiry = Math.floor(Date.now() / 1000) + 3600;
      const token = expiry + '.' + signPayload('admin.' + expiry, config.raw);
      res.setHeader('Set-Cookie', ADMIN_COOKIE + '=' + token + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=3600');
      sendJson(res, 200, { ok: true });
      return;
    }
    if (!isAdmin(req, config)) { sendJson(res, 403, { ok: false, locked: true, error: 'Pengaturan Pusat terkunci.' }); return; }
    if (req.method === 'GET') {
      sendJson(res, 200, await buildOverview(config, session));
      return;
    }
    if (req.method === 'DELETE') {
      const body = await readJsonBody(req).catch(() => ({}));
      await revokeSession(String(body.sid || ''));
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
  } catch (e) {
    sendJson(res, 400, { ok: false, error: String(e && e.message || 'Pengaturan Pusat belum tersedia.') });
  }
};
