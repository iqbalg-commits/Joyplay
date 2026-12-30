// api/userdata.js — sinkron data pengguna (pustaka, progres, ditonton, pengaturan)
// per akun via Vercel KV/Upstash Redis REST.
// Value Redis: JSON objek {library:[], progress:{}, watched:{}, settings:{}}
// (field tambahan seperti updatedAt/settingsUpdatedAt diperbolehkan),
// key joyplay:userdata:<username>.
const {
  getAuthConfig,
  getSession,
  getSessionUsername,
  sendJson,
} = require('./_auth');
const { updateSessionProfile } = require('./_sessions');
const { isBlocked, getAdminState, accountState, forceUpdateBlock, FORCE_UPDATE_ERROR } = require('./_adminstate');

const MAX_USERDATA_BYTES = 512 * 1024;
// Batas body sedikit di atas batas userdata untuk memberi ruang pembungkus
// {"userdata": ...}. readJsonBody di _auth.js hanya mengizinkan 16384 karakter,
// jadi endpoint ini membaca body sendiri.
const MAX_BODY_BYTES = MAX_USERDATA_BYTES + 16384;

function getKvConfig() {
  let url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
  let token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  if (!url.trim() || !token.trim()) {
    // Integrasi storage Vercel bisa memberi prefix pada nama variabel,
    // mis. JOYPLAY_KV_REST_API_URL. Cari pasangan *_KV_REST_API_URL/TOKEN apa pun.
    for (const key of Object.keys(process.env)) {
      const m = key.match(/^(.*_)KV_REST_API_URL$/);
      if (!m) continue;
      const candidateUrl = process.env[key] || '';
      const candidateToken = process.env[m[1] + 'KV_REST_API_TOKEN'] || '';
      if (candidateUrl.trim() && candidateToken.trim()) {
        url = candidateUrl;
        token = candidateToken;
        break;
      }
    }
  }
  if (!url.trim() || !token.trim()) return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { url: parsed.toString().replace(/\/+$/, ''), token: token.trim() };
  } catch (e) {
    return null;
  }
}

async function kvCommand(kv, command) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(kv.url, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: 'Bearer ' + kv.token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
    });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok || !data || data.error) {
      throw new Error('KV request failed');
    }
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Bentuk dasar saja: library array; progress/watched/settings objek.
// Field tambahan (mis. updatedAt, settingsUpdatedAt) dibiarkan apa adanya.
// Mengembalikan string JSON siap simpan, atau null bila tidak valid/terlalu besar.
function validateUserdata(value) {
  if (!isPlainObject(value)) return null;
  if (!Array.isArray(value.library)) return null;
  if (!isPlainObject(value.progress)) return null;
  if (!isPlainObject(value.watched)) return null;
  if (!isPlainObject(value.settings)) return null;
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch (e) {
    return null;
  }
  if (typeof serialized !== 'string') return null;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_USERDATA_BYTES) return null;
  return serialized;
}

async function readJsonBodyLarge(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (!req.body.trim()) return {};
    if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) {
      throw new Error('Body terlalu besar.');
    }
    return JSON.parse(req.body);
  }
  if (req && typeof req[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buffer.length;
      if (total > MAX_BODY_BYTES) throw new Error('Body terlalu besar.');
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text.trim()) return {};
    return JSON.parse(text);
  }
  return {};
}

module.exports = async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'PUT') {
    sendJson(res, 405, { ok: false, error: 'Metode tidak didukung.' });
    return;
  }

  const auth = getAuthConfig();
  if (!auth.configured) {
    sendJson(res, 503, {
      ok: false,
      error: 'Penyimpanan sinkron belum diaktifkan. Data pengguna sementara hanya tersimpan di perangkat ini.',
    });
    return;
  }

  const username = auth.valid ? getSessionUsername(req, auth) : null;
  if (!username) {
    sendJson(res, 401, { ok: false, error: 'Silakan masuk terlebih dahulu.' });
    return;
  }

  if (await isBlocked(username)) {
    sendJson(res, 403, { ok: false, error: 'Akun ini diblokir pemilik Joyplay.' });
    return;
  }
  const block = forceUpdateBlock(req, await getAdminState());
  if (block) {
    sendJson(res, block.legacy ? 401 : 426,
      { ok: false, error: FORCE_UPDATE_ERROR, forceUpdate: block.forceUpdate });
    return;
  }
  const kv = getKvConfig();
  if (!kv) {
    sendJson(res, 503, {
      ok: false,
      error: 'Penyimpanan sinkron belum diaktifkan. Data pengguna sementara hanya tersimpan di perangkat ini.',
    });
    return;
  }

  const key = 'joyplay:userdata:' + username;

  try {
    if (req.method === 'GET') {
      const result = await kvCommand(kv, ['GET', key]);
      if (result === null || result === undefined) {
        sendJson(res, 200, { ok: true, userdata: null, exists: false });
        return;
      }
      let parsed = result;
      if (typeof result === 'string') {
        try { parsed = JSON.parse(result); } catch (e) { parsed = null; }
      }
      if (!isPlainObject(parsed)) {
        sendJson(res, 502, { ok: false, error: 'Data pengguna tersimpan tidak valid.' });
        return;
      }
      sendJson(res, 200, { ok: true, userdata: parsed, exists: true });
      return;
    }

    let body;
    try {
      body = await readJsonBodyLarge(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'Data pengguna tidak valid.' });
      return;
    }
    if (body && body.userdata && Array.isArray(body.userdata.profiles)) {
      const acct = accountState(await getAdminState(), username);
      body.userdata.profiles.forEach((profile) => {
        if (profile && typeof profile === 'object') {
          profile.disabled = acct.disabledProfiles.includes(String(profile.id || ''));
        }
      });
    }
    const serialized = validateUserdata(body && body.userdata);
    if (!serialized) {
      sendJson(res, 400, {
        ok: false,
        error: 'Data pengguna tidak valid. Bentuk data harus sesuai dan ukuran maksimal 512KB.',
      });
      return;
    }

    await kvCommand(kv, ['SET', key, serialized]);
    // Catat profil aktif perangkat pengirim ke sesinya, supaya panel
    // /settingcenter tahu perangkat ini masuk profil yang mana.
    // Hanya bila activeProfileId cocok dengan profil yang ada (web
    // tanpa profil tidak mengirimnya, sesi web tetap tanpa profil).
    try {
      const session = getSession(req, auth);
      const ud = body && body.userdata;
      const pid = ud && typeof ud.activeProfileId === 'string' ? ud.activeProfileId : '';
      const prof = pid && Array.isArray(ud.profiles)
        ? ud.profiles.find((x) => x && String(x.id) === pid) : null;
      if (session && session.sid && prof) {
        await updateSessionProfile(session.sid, pid, String(prof.name || 'Profil'), {
          deviceId: String(req.headers['x-joyplay-device-id'] || '').slice(0, 100),
          appVersion: String(req.headers['x-joyplay-version-name'] || '').slice(0, 30),
          platform: String(req.headers['x-joyplay-platform'] || '').slice(0, 40),
        });
      }
    } catch (e) {}
    sendJson(res, 200, { ok: true });
  } catch (e) {
    sendJson(res, 502, {
      ok: false,
      error: 'Penyimpanan sinkron sedang tidak bisa dijangkau. Data pengguna tetap tersimpan di perangkat ini.',
    });
  }
};
