// api/admin.js — Pengaturan Pusat. Password admin TIDAK disimpan plaintext:
// env JOYPLAY_ADMIN_HASH = sha256 hex dari password (atau "sha256:<hex>").
// POST {password} -> cookie admin 1 jam. GET daftar semua sesi. DELETE {sid} kick.
const crypto = require('crypto');
const { getAuthConfig, getSession, readJsonBody, sendJson, signPayload, parseCookies, verifyPassword } = require('./_auth');
const { listSessions, revokeSession } = require('./_sessions');
const ADMIN_COOKIE = 'joyplay_admin';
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
  const expected = signPayload('admin.' + expiry, config.raw);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig.padEnd(expected.length).slice(0, expected.length))) && sig === expected;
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
      const sessions = (await listSessions()).map(s => ({ ...s, current: s.sid === session.sid }));
      sendJson(res, 200, { ok: true, sessions });
      return;
    }
    if (req.method === 'DELETE') {
      const body = await readJsonBody(req).catch(() => ({}));
      await revokeSession(String(body.sid || ''));
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
  } catch (e) { sendJson(res, 503, { ok: false, error: 'Pengaturan Pusat belum tersedia.' }); }
};
