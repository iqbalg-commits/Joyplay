// api/sessions.js — sesi login akun sendiri: GET daftar, DELETE ?sid= keluarkan.
const { getAuthConfig, getSession, readJsonBody, sendJson } = require('./_auth');
const { listSessions, revokeSession } = require('./_sessions');
module.exports = async (req, res) => {
  const session = getSession(req, getAuthConfig());
  if (!session) { sendJson(res, 401, { ok: false, error: 'Silakan masuk terlebih dahulu.' }); return; }
  try {
    if (req.method === 'GET') {
      const all = await listSessions();
      sendJson(res, 200, { ok: true, sessions: all.filter(s => s.username === session.username)
        .map(s => ({ ...s, current: s.sid === session.sid })) });
      return;
    }
    if (req.method === 'DELETE') {
      const body = await readJsonBody(req).catch(() => ({}));
      const sid = String(body.sid || '');
      const all = await listSessions();
      const target = all.find(s => s.sid === sid);
      if (!target || target.username !== session.username) {
        sendJson(res, 404, { ok: false, error: 'Sesi tidak ditemukan.' }); return;
      }
      await revokeSession(sid);
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
  } catch (e) { sendJson(res, 503, { ok: false, error: 'Pencatatan sesi belum tersedia.' }); }
};
