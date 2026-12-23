// api/proxy.js — CORS proxy untuk add-on yang tidak mengirim header CORS.
// Dipakai frontend hanya sebagai fallback ketika fetch langsung gagal.
// Hanya meneruskan GET ke http/https, mengembalikan body + content-type asli.
// Bila JOYPLAY_USERS diset, cookie sesi valid wajib ada (lapis kedua selain middleware).

const { getAuthConfig, getSessionUsername } = require('./_auth');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Cookie');

  const auth = getAuthConfig();
  if (auth.configured && (!auth.valid || !getSessionUsername(req, auth))) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(401).json({ error: 'Silakan masuk terlebih dahulu.' });
    return;
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Metode tidak didukung.' });
    return;
  }

  const target = req.query && req.query.url;
  if (!target) {
    res.status(400).json({ error: 'Parameter url wajib diisi.' });
    return;
  }

  let url;
  try {
    url = new URL(target);
  } catch (e) {
    res.status(400).json({ error: 'URL tidak valid.' });
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    res.status(400).json({ error: 'Hanya URL http/https yang diizinkan.' });
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const upstream = await fetch(url.toString(), {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Joyplay/1.0)',
        Accept: '*/*',
      },
    });
    const body = Buffer.from(await upstream.arrayBuffer());
    const contentType = upstream.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.status(upstream.status).send(body);
  } catch (e) {
    res.status(502).json({ error: 'Gagal mengambil URL tujuan.' });
  } finally {
    clearTimeout(timer);
  }
};
