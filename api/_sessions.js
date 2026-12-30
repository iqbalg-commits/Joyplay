// api/_sessions.js — pencatatan sesi login (perangkat, login, terakhir aktif, kick).
function getKvConfig() {
  let url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  let token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url.trim() || !token.trim()) {
    for (const key of Object.keys(process.env)) {
      const m = key.match(/^(.*_)KV_REST_API_URL$/);
      if (!m) continue;
      const u = process.env[key] || ''; const t = process.env[m[1] + 'KV_REST_API_TOKEN'] || '';
      if (u.trim() && t.trim()) { url = u; token = t; break; }
    }
  }
  if (!url.trim() || !token.trim()) return null;
  try { const p = new URL(url.trim()); return { url: p.toString().replace(/\/+$/, ''), token: token.trim() }; }
  catch (e) { return null; }
}
async function kv(command) {
  const cfg = getKvConfig(); if (!cfg) return null;
  const res = await fetch(cfg.url, { method: 'POST',
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(command) });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) throw new Error('KV gagal');
  return data.result;
}
const SESSIONS_KEY = 'joyplay:sessions';
const REVOKED_KEY = 'joyplay:sessions:revoked';
async function recordSession(sid, info) {
  try { await kv(['HSET', SESSIONS_KEY, sid, JSON.stringify(info)]); } catch (e) {}
}
async function touchSession(sid, meta) {
  if (!sid) return;
  try {
    const raw = await kv(['HGET', SESSIONS_KEY, sid]);
    if (!raw) return;
    const info = JSON.parse(raw);
    let changed = false;
    if (meta && meta.deviceId && info.deviceId !== meta.deviceId) { info.deviceId = meta.deviceId; changed = true; }
    if (meta && meta.appVersion && info.appVersion !== meta.appVersion) { info.appVersion = meta.appVersion; changed = true; }
    if (meta && meta.platform && info.platform !== meta.platform) { info.platform = meta.platform; changed = true; }
    if (!changed && Date.now() - (info.lastActive || 0) < 5 * 60 * 1000) return;
    info.lastActive = Date.now();
    await kv(['HSET', SESSIONS_KEY, sid, JSON.stringify(info)]);
  } catch (e) {}
}
async function removeDuplicateSessions(username, deviceId, deviceName, keepSid) {
  if (!username || !deviceId) return 0;
  const sessions = await listSessions().catch(() => []);
  let removed = 0;
  for (const s of sessions) {
    if (s.username !== username || s.sid === keepSid) continue;
    const sameDevice = s.deviceId && s.deviceId === deviceId;
    // Migrasi sesi lama: app lama tidak punya deviceId dan wajib update;
    // sesi nama perangkat yang sama diganti sesi baru agar tidak dobel.
    const legacySameName = !s.deviceId && deviceName && s.device === deviceName;
    if (sameDevice || legacySameName) {
      await revokeSession(s.sid).catch(() => {});
      removed++;
    }
  }
  return removed;
}
// Profil aktif terakhir perangkat ini (dari sinkron userdata Android/TV:
// userdata.activeProfileId + nama di profiles). Web tanpa profil tidak
// mengirim activeProfileId, jadi sesinya tetap tanpa profil.
async function updateSessionProfile(sid, profileId, profileName, meta) {
  if (!sid || !profileId) return;
  try {
    const raw = await kv(['HGET', SESSIONS_KEY, sid]);
    if (!raw) return;
    const info = JSON.parse(raw);
    if (meta && meta.deviceId) info.deviceId = meta.deviceId;
    if (meta && meta.appVersion) info.appVersion = meta.appVersion;
    if (meta && meta.platform) info.platform = meta.platform;
    if (meta && meta.device) info.device = meta.device;
    info.profileId = profileId;
    info.profileName = profileName;
    info.profileAt = Date.now();
    info.lastActive = Date.now();
    await kv(['HSET', SESSIONS_KEY, sid, JSON.stringify(info)]);
  } catch (e) {}
}
async function listSessions() {
  const flat = await kv(['HGETALL', SESSIONS_KEY]);
  const out = [];
  if (Array.isArray(flat)) {
    for (let i = 0; i + 1 < flat.length; i += 2) {
      try { out.push(Object.assign({ sid: flat[i] }, JSON.parse(flat[i + 1]))); } catch (e) {}
    }
  } else if (flat && typeof flat === 'object') {
    for (const [sid, raw] of Object.entries(flat)) {
      try { out.push(Object.assign({ sid }, JSON.parse(raw))); } catch (e) {}
    }
  }
  return out.sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
}
async function revokeSession(sid) {
  await kv(['HDEL', SESSIONS_KEY, sid]);
  await kv(['SADD', REVOKED_KEY, sid]);
}
async function isRevoked(sid) {
  if (!sid) return false;
  try { return (await kv(['SISMEMBER', REVOKED_KEY, sid])) === 1; } catch (e) { return false; }
}
function deviceFromUa(ua) {
  ua = String(ua || '');
  if (/Android TV|SmartTV|BRAVIA|Chromecast/i.test(ua)) return 'TV Android';
  const m = ua.match(/Android [^;)]*;\s*([^;)]+)/);
  if (m) return m[1].trim();
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'Perangkat web';
}
module.exports = { kv, recordSession, touchSession, updateSessionProfile, removeDuplicateSessions, listSessions, revokeSession, isRevoked, deviceFromUa, getKvConfig };
