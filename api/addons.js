// api/addons.js — sinkron daftar URL manifest add-on per akun via Vercel KV/Upstash Redis REST.
// Value Redis: JSON array berisi {url, disabled} (format lama string URL tetap diterima), key joyplay:addons:<username>.
const {
  getAuthConfig,
  getSessionUsername,
  readJsonBody,
  sendJson,
} = require('./_auth');
const { isBlocked, getAdminState, forceUpdateBlock, FORCE_UPDATE_ERROR } = require('./_adminstate');

const MAX_ADDONS = 50;
const MAX_URL_LENGTH = 2048;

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

function validateAddons(value) {
  if (!Array.isArray(value) || value.length > MAX_ADDONS) return null;
  const seen = new Set();
  const addons = [];
  for (const item of value) {
    const rawUrl = typeof item === 'string' ? item : item && item.url;
    if (typeof rawUrl !== 'string') return null;
    const urlText = rawUrl.trim();
    if (!urlText || urlText.length > MAX_URL_LENGTH) return null;
    let url;
    try {
      url = new URL(urlText);
    } catch (e) {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!seen.has(urlText)) {
      seen.add(urlText);
      addons.push({ url: urlText, disabled: !!(item && item.disabled) });
    }
  }
  return addons;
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
      error: 'Penyimpanan sinkron belum diaktifkan. Daftar add-on sementara hanya tersimpan di perangkat ini.',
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
    // App lama: 401 agar app keluar ke layar login (login lalu ditolak
    // wajib update). App baru di bawah minimum: 426, layar blokir tampil.
    sendJson(res, block.legacy ? 401 : 426,
      { ok: false, error: FORCE_UPDATE_ERROR, forceUpdate: block.forceUpdate });
    return;
  }
  const kv = getKvConfig();
  if (!kv) {
    sendJson(res, 503, {
      ok: false,
      error: 'Penyimpanan sinkron belum diaktifkan. Daftar add-on sementara hanya tersimpan di perangkat ini.',
    });
    return;
  }

  const key = 'joyplay:addons:' + username;

  try {
    if (req.method === 'GET') {
      const result = await kvCommand(kv, ['GET', key]);
      if (result === null || result === undefined) {
        sendJson(res, 200, { ok: true, addons: [], exists: false });
        return;
      }
      let parsed = result;
      if (typeof result === 'string') {
        try { parsed = JSON.parse(result); } catch (e) { parsed = null; }
      }
      const addons = validateAddons(parsed);
      if (!addons) {
        sendJson(res, 502, { ok: false, error: 'Data add-on tersimpan tidak valid.' });
        return;
      }
      sendJson(res, 200, { ok: true, addons, exists: true });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: 'Daftar add-on tidak valid.' });
      return;
    }
    const addons = validateAddons(body && body.addons);
    if (!addons) {
      sendJson(res, 400, {
        ok: false,
        error: 'Daftar add-on tidak valid. Maksimal 50 URL manifest http/https.',
      });
      return;
    }

    await kvCommand(kv, ['SET', key, JSON.stringify(addons)]);
    sendJson(res, 200, { ok: true, addons });
  } catch (e) {
    sendJson(res, 502, {
      ok: false,
      error: 'Penyimpanan sinkron sedang tidak bisa dijangkau. Daftar add-on tetap tersimpan di perangkat ini.',
    });
  }
};
