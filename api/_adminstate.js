// api/_adminstate.js — state Pengaturan Pusat (admin) di KV.
// joyplay:admin:state = { accounts:{<user>:{blocked,deviceLimit,disabledProfiles[],
//   addonPin:{salt,hash,pin}}}, announcement:{text,updatedAt},
//   forceUpdate:{androidMinVersionCode,tvMinVersionCode,notes} }
// joyplay:blocked = set username terblokir (dicek middleware edge).
const crypto = require('crypto');
const { kv } = require('./_sessions');
const STATE_KEY = 'joyplay:admin:state';
const BLOCKED_KEY = 'joyplay:blocked';

// Versi minimum yang boleh dipakai = rilis terbaru. Di bawah ini wajib
// update dulu sebelum masuk (layar blokir di app, login/sync ditolak di
// server untuk app lama yang belum punya layar blokir). Naikkan angka ini
// setiap rilis baru; nilai tersimpan di Pengaturan Pusat tidak bisa lebih
// rendah dari lantai ini, hanya bisa lebih tinggi.
const FORCE_UPDATE_FLOOR = { androidMinVersionCode: 48, tvMinVersionCode: 21 };
const FORCE_UPDATE_MESSAGE =
  'Wajib Update ya, karena ada pembaruan sistem dan memperbaiki bug';
const FORCE_UPDATE_ANNOUNCEMENT_AT = Date.parse('2026-12-30T23:13:46+07:00');
function normalizeForceUpdate(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  return {
    androidMinVersionCode: Math.max(FORCE_UPDATE_FLOOR.androidMinVersionCode,
      parseInt(f.androidMinVersionCode, 10) || 0),
    tvMinVersionCode: Math.max(FORCE_UPDATE_FLOOR.tvMinVersionCode,
      parseInt(f.tvMinVersionCode, 10) || 0),
    notes: FORCE_UPDATE_MESSAGE,
  };
}
function emptyState() {
  return { accounts: {},
    announcement: { text: FORCE_UPDATE_MESSAGE, updatedAt: FORCE_UPDATE_ANNOUNCEMENT_AT },
    forceUpdate: normalizeForceUpdate(null) };
}

// Apakah request ini dari app di bawah versi minimum?
// App baru mengirim header x-joyplay-platform + x-joyplay-version-code.
// App lama tidak mengirim apa-apa; dikenali dari User-Agent okhttp (web
// memakai UA browser) atau platform android/tv di body login tanpa header
// versi. Web tidak pernah diblokir (selalu versi terbaru).
// Mengembalikan null bila boleh lewat, atau {platform, minVersionCode,
// notes, legacy} bila wajib update. legacy=true: app lama tanpa layar
// blokir, penolakan harus membuatnya keluar ke layar login.
function forceUpdateBlock(req, state, bodyPlatform) {
  const force = normalizeForceUpdate(state && state.forceUpdate);
  const headers = (req && req.headers) || {};
  const headerPlatform = String(headers['x-joyplay-platform'] || '').toLowerCase();
  const headerVersion = parseInt(headers['x-joyplay-version-code'], 10) || 0;
  const ua = String(headers['user-agent'] || '');
  let platform = '';
  let legacy = false;
  if (headerPlatform === 'android' || headerPlatform === 'tv') {
    platform = headerPlatform;
  } else if (headerPlatform === 'web') {
    return null;
  } else if (/^okhttp\//i.test(ua)) {
    platform = (bodyPlatform === 'tv') ? 'tv' : 'android';
    legacy = true;
  } else if (bodyPlatform === 'android' || bodyPlatform === 'tv') {
    platform = bodyPlatform;
    legacy = true;
  } else {
    return null; // web / klien lain
  }
  const minVersionCode = platform === 'tv'
    ? force.tvMinVersionCode : force.androidMinVersionCode;
  if (!legacy && headerVersion >= minVersionCode) return null;
  return { platform, minVersionCode, notes: force.notes, legacy,
    forceUpdate: force };
}
const FORCE_UPDATE_ERROR = FORCE_UPDATE_MESSAGE;
async function getAdminState() {
  try {
    const raw = await kv(['GET', STATE_KEY]);
    if (!raw) return emptyState();
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const state = emptyState();
    if (parsed && typeof parsed === 'object') {
      if (parsed.accounts && typeof parsed.accounts === 'object') state.accounts = parsed.accounts;
      if (parsed.announcement &&
          Number(parsed.announcement.updatedAt || 0) > FORCE_UPDATE_ANNOUNCEMENT_AT) {
        state.announcement = parsed.announcement;
      }
      state.forceUpdate = normalizeForceUpdate(parsed.forceUpdate);
    }
    return state;
  } catch (e) { return emptyState(); }
}
async function saveAdminState(state) {
  await kv(['SET', STATE_KEY, JSON.stringify(state)]);
}
function accountState(state, username) {
  if (!state.accounts[username]) {
    state.accounts[username] = { blocked: false, deviceLimit: 0, disabledProfiles: [], addonPin: null };
  }
  const a = state.accounts[username];
  if (!Array.isArray(a.disabledProfiles)) a.disabledProfiles = [];
  return a;
}
async function isBlocked(username) {
  try { return (await kv(['SISMEMBER', BLOCKED_KEY, username])) === 1; }
  catch (e) { return false; }
}
async function setBlocked(username, blocked) {
  if (blocked) await kv(['SADD', BLOCKED_KEY, username]);
  else await kv(['SREM', BLOCKED_KEY, username]);
}
function pinHash(pin, salt) {
  return crypto.createHash('sha256').update(salt + ':' + pin).digest('hex');
}
function newSalt() { return crypto.randomBytes(16).toString('hex'); }
// PIN profil hanya 4 angka dan tersimpan hash+salt; pemilik bisa melihatnya
// dengan mencocokkan 0000-9999. Hanya dipanggil di balik auth admin.
function recoverPin(salt, hash) {
  if (!salt || !hash) return null;
  for (let i = 0; i < 10000; i++) {
    const pin = String(i).padStart(4, '0');
    if (pinHash(pin, salt) === hash) return pin;
  }
  return null;
}
module.exports = { getAdminState, saveAdminState, accountState, isBlocked, setBlocked, pinHash, newSalt, recoverPin, normalizeForceUpdate, forceUpdateBlock, FORCE_UPDATE_ERROR, FORCE_UPDATE_MESSAGE, FORCE_UPDATE_FLOOR };
