// api/_adminstate.js — state Pengaturan Pusat (admin) di KV.
// joyplay:admin:state = { accounts:{<user>:{blocked,deviceLimit,disabledProfiles[],
//   addonPin:{salt,hash,pin}}}, announcement:{text,updatedAt},
//   forceUpdate:{androidMinVersionCode,tvMinVersionCode,notes} }
// joyplay:blocked = set username terblokir (dicek middleware edge).
const crypto = require('crypto');
const { kv } = require('./_sessions');
const STATE_KEY = 'joyplay:admin:state';
const BLOCKED_KEY = 'joyplay:blocked';

function emptyState() {
  return { accounts: {}, announcement: { text: '', updatedAt: 0 },
    forceUpdate: { androidMinVersionCode: 0, tvMinVersionCode: 0, notes: '' } };
}
async function getAdminState() {
  try {
    const raw = await kv(['GET', STATE_KEY]);
    if (!raw) return emptyState();
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const state = emptyState();
    if (parsed && typeof parsed === 'object') {
      if (parsed.accounts && typeof parsed.accounts === 'object') state.accounts = parsed.accounts;
      if (parsed.announcement) state.announcement = parsed.announcement;
      if (parsed.forceUpdate) state.forceUpdate = parsed.forceUpdate;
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
module.exports = { getAdminState, saveAdminState, accountState, isBlocked, setBlocked, pinHash, newSalt, recoverPin };
