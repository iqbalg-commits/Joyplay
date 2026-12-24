// api/proxy.js — CORS proxy untuk add-on dan potongan file media.
// Dipakai frontend sebagai fallback ketika fetch langsung gagal, dan
// oleh bantuan audio AC3 bila host file menolak CORS.
// Hanya meneruskan GET/HEAD ke http/https. Header Range diteruskan;
// bila upstream mengabaikannya, respons 200 dipotong di sini menjadi
// 206 untuk range tunggal yang diminta. Body selalu dialirkan
// (streaming), tidak dimuat seluruhnya ke memori.
// Bila JOYPLAY_USERS diset, cookie sesi valid wajib ada (lapis kedua
// selain middleware).
//
// Header khusus yang dinyatakan stream sendiri
// (behaviorHints.proxyHeaders, mis. Referer/User-Agent wajib) dikirim
// klien lewat header X-Joyplay-Proxy-Headers (JSON base64url) atau
// parameter query h, lalu diteruskan ke upstream setelah disaring
// daftar putih di sini. Cookie/Authorization klien tidak pernah
// diteruskan. Kegagalan proxy sendiri ditandai header
// X-Joyplay-Error-Code supaya klien bisa menampilkan alasan spesifik.
//
// Mode media (query media=1, dipakai elemen <video> yang host-nya
// mewajibkan header khusus atau menolak muatan langsung): Range
// dari elemen video diteruskan apa adanya, tapi satu respons
// dibatasi MAX_MEDIA_CHUNK byte supaya satu invokasi fungsi
// serverless tidak mengalirkan file film utuh; elemen video akan
// meminta potongan berikutnya sendiri, seek tetap bekerja.

const { getAuthConfig, getSessionUsername } = require('./_auth');

const PROXY_HEADER_ALLOWLIST = new Set([
  'referer', 'origin', 'user-agent', 'accept', 'accept-language', 'dnt'
]);

function sanitizeProxyHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (count >= 12) break;
    const name = String(rawName || '').trim().toLowerCase();
    const value = String(rawValue == null ? '' : rawValue).trim();
    if (!name || !value || value.length > 1024) continue;
    // Nilai header harus ByteString (latin-1) dan tanpa kontrol;
    // karakter aneh dari deklarasi stream membuat fetch/undici
    // melempar TypeError, jadi buang headernya, bukan permintaannya.
    if (/[^\x20-\x7e\x80-\xff]/.test(value)) continue;
    const custom = /^x-[a-z0-9][a-z0-9-]*$/.test(name) &&
      !name.startsWith('x-forwarded-') && name !== 'x-real-ip' &&
      !name.startsWith('x-vercel-') && !name.startsWith('x-joyplay-');
    if (!PROXY_HEADER_ALLOWLIST.has(name) && !custom) continue;
    // Nama kanonik untuk header yang dikenal fetch/undici.
    const canonical = {
      referer: 'Referer', origin: 'Origin', 'user-agent': 'User-Agent',
      accept: 'Accept', 'accept-language': 'Accept-Language', dnt: 'DNT'
    }[name] || name;
    out[canonical] = value;
    count++;
  }
  return out;
}

function parseDeclaredProxyHeaders(req) {
  const encoded = (req.headers &&
    (req.headers['x-joyplay-proxy-headers'] ||
     req.headers['X-Joyplay-Proxy-Headers'])) ||
    (req.query && req.query.h);
  if (!encoded || typeof encoded !== 'string' || encoded.length > 8192) {
    return {};
  }
  try {
    const json = Buffer.from(
      encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64'
    ).toString('utf8');
    const parsed = JSON.parse(json);
    const request = parsed && parsed.request && typeof parsed.request === 'object'
      ? parsed.request
      : parsed;
    return sanitizeProxyHeaders(request);
  } catch (e) {
    return {};
  }
}

function parseSingleRange(header, totalLength) {
  if (!header || typeof header !== 'string') return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    if (!Number.isSafeInteger(totalLength) || totalLength <= 0) return null;
    return {
      start: Math.max(0, totalLength - suffix),
      end: totalLength - 1
    };
  }

  const start = Number(match[1]);
  let end = match[2] ? Number(match[2]) : null;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (end != null && (!Number.isSafeInteger(end) || end < start)) return null;
  if (Number.isSafeInteger(totalLength) && totalLength > 0) {
    if (start >= totalLength) return { unsatisfiable: true, totalLength };
    end = end == null ? totalLength - 1 : Math.min(end, totalLength - 1);
  }
  return { start, end };
}

const MAX_MEDIA_CHUNK = 8 * 1024 * 1024;

async function streamBody(upstream, res, slice, onActivity) {
  if (!upstream.body) {
    res.end();
    return;
  }
  const reader = upstream.body.getReader();
  let position = 0;
  let remaining = slice ? slice.end - slice.start + 1 : Infinity;
  let clientGone = false;
  const onClose = () => {
    clientGone = true;
    reader.cancel().catch(() => { /* abaikan */ });
  };
  if (typeof res.once === 'function') res.once('close', onClose);
  try {
    while (remaining > 0 && !clientGone) {
      const { done, value } = await reader.read();
      if (done) break;
      if (onActivity) onActivity();
      let chunk = Buffer.from(value);
      if (slice) {
        const chunkStart = position;
        const chunkEnd = position + chunk.length;
        position = chunkEnd;
        if (chunkEnd <= slice.start) continue;
        if (chunkStart < slice.start) {
          chunk = chunk.subarray(slice.start - chunkStart);
        }
        if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
      }
      if (chunk.length) {
        remaining -= chunk.length;
        if (!res.write(chunk)) {
          // Tunggu drain ATAU klien pergi; menunggu drain saja bisa
          // menggantung fungsi sampai timeout platform (500).
          // Kedua listener dibersihkan saat salah satu menang, kalau
          // tidak listener close menumpuk di streaming video panjang.
          await new Promise((resolve) => {
            const settle = () => {
              if (typeof res.removeListener === 'function') {
                res.removeListener('drain', settle);
                res.removeListener('close', settle);
              }
              resolve();
            };
            if (typeof res.once === 'function') {
              res.once('drain', settle);
              res.once('close', settle);
            } else {
              resolve();
            }
          });
        }
      }
    }
  } finally {
    if (typeof res.removeListener === 'function') {
      res.removeListener('close', onClose);
    }
    try { await reader.cancel(); } catch (e) { /* abaikan */ }
    try { reader.releaseLock(); } catch (e) { /* abaikan */ }
    if (!clientGone) {
      try { res.end(); } catch (e) { /* abaikan */ }
    }
  }
}

// Header respons upstream hanya diteruskan bila bentuknya valid;
// nilai aneh membuat res.setHeader melempar dan (di runtime Vercel)
// bisa berubah jadi 500 tanpa penanda.
function safeContentType(value) {
  if (!value || typeof value !== 'string') return null;
  const clean = value.trim();
  if (!clean || clean.length > 255 || /[^\x20-\x7e]/.test(clean)) return null;
  return clean;
}

function safeContentRange(value) {
  if (!value || typeof value !== 'string') return null;
  const clean = value.trim();
  return /^bytes\s+(\d+-\d+|\*)\/(\d+|\*)$/i.test(clean) ? clean : null;
}

// Host file sering membalas application/octet-stream untuk MKV;
// elemen video lebih yakin memuatnya bila Content-Type menyebut
// kontainernya. Hanya dipakai mode media dan hanya mengganti tipe
// generik/kosong, tidak menimpa tipe spesifik dari upstream.
function mediaContentType(url, upstreamType) {
  const generic = !upstreamType ||
    /^(application\/octet-stream|binary\/octet-stream|application\/x-download)\b/i
      .test(upstreamType);
  if (!generic) return upstreamType;
  const path = url.pathname.toLowerCase();
  if (path.endsWith('.mkv')) return 'video/x-matroska';
  if (path.endsWith('.mp4') || path.endsWith('.m4v')) return 'video/mp4';
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.mov')) return 'video/quicktime';
  return upstreamType;
}

// Batasi Range mode media ke MAX_MEDIA_CHUNK byte per respons.
// Range terbuka (bytes=N-, kebiasaan elemen video) dan range raksasa
// dipotong; range kecil (bantuan audio, diagnosis) diteruskan utuh.
// Tanpa Range sama sekali, sajikan potongan pertama sebagai 206
// supaya file utuh tidak mengalir lewat satu invokasi fungsi.
function capMediaRange(rangeHeader) {
  const parsed = parseSingleRange(rangeHeader, null);
  if (!parsed) {
    if (rangeHeader && /^bytes=-\d+$/.test(rangeHeader.trim())) {
      return rangeHeader; // suffix: total tidak diketahui, teruskan
    }
    return 'bytes=0-' + (MAX_MEDIA_CHUNK - 1);
  }
  const end = parsed.end == null
    ? parsed.start + MAX_MEDIA_CHUNK - 1
    : Math.min(parsed.end, parsed.start + MAX_MEDIA_CHUNK - 1);
  return 'bytes=' + parsed.start + '-' + end;
}

async function handleProxy(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-Range, X-Joyplay-Proxy-Headers');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type, ' +
    'X-Joyplay-Error-Code, X-Joyplay-Upstream-Status'
  );
  res.setHeader('Vary', 'Cookie, Range');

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
  if (req.method !== 'GET' && req.method !== 'HEAD') {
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

  const mediaMode = !!(req.query && String(req.query.media) === '1');
  let rangeHeader = req.headers && (req.headers.range || req.headers.Range);
  if (mediaMode && req.method === 'GET') {
    rangeHeader = capMediaRange(rangeHeader);
  }
  const ifRange = req.headers && (req.headers['if-range'] || req.headers['If-Range']);
  const controller = new AbortController();
  let timedOut = false;
  // Timer idle, bukan batas total: streaming video yang sehat boleh
  // berjalan lebih dari 30 detik, yang dibatalkan hanya upstream
  // yang diam 30 detik tanpa mengirim byte.
  let timer = null;
  let lastArm = 0;
  const armTimer = () => {
    const now = Date.now();
    if (timer && now - lastArm < 5000) return;
    lastArm = now;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30000);
  };
  armTimer();
  const abortUpstream = () => controller.abort();
  if (typeof req.once === 'function') req.once('close', abortUpstream);

  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (compatible; Joyplay/1.0)',
      Accept: '*/*',
      // Byte range harus menunjuk byte file asli; kompresi transport
      // akan menggeser offset dan merusak potongan.
      'Accept-Encoding': 'identity',
      ...parseDeclaredProxyHeaders(req)
    };
    if (rangeHeader) headers.Range = rangeHeader;
    if (ifRange) headers['If-Range'] = ifRange;

    const upstream = await fetch(url.toString(), {
      method: req.method,
      signal: controller.signal,
      redirect: 'follow',
      headers
    });

    // Timer idle tetap hidup selama body dialirkan dan di-arm ulang
    // tiap potongan tiba: upstream yang menggantung di tengah body
    // dibatalkan oleh kita (berpenanda), bukan dibunuh platform jadi
    // 500 polos, tapi streaming sehat tidak dipotong timer.

    // Penanda sumber status: klien bisa membedakan "server file
    // membalas HTTP 500" (ada penanda ini) dari "proxy Joyplay
    // sendiri yang error" (X-Joyplay-Error-Code: proxy-internal,
    // atau 5xx tanpa penanda apa pun dari platform).
    res.setHeader('X-Joyplay-Upstream-Status', String(upstream.status));

    let contentType = safeContentType(upstream.headers.get('content-type'));
    if (mediaMode) contentType = mediaContentType(url, contentType);
    if (contentType) res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'bytes');

    const upstreamLength = Number(upstream.headers.get('content-length')) || null;
    const upstreamRange = safeContentRange(upstream.headers.get('content-range'));

    if (upstream.status >= 400 && upstream.status !== 416) {
      // Body error upstream bisa berupa halaman HTML raksasa; jangan
      // dialirkan utuh. Status diteruskan apa adanya dengan penanda
      // upstream di atas, body diganti JSON ringkas.
      try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(upstream.status);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(JSON.stringify({
        error: 'Server file membalas HTTP ' + upstream.status + '.',
        upstreamStatus: upstream.status
      }));
      return;
    }

    if (upstream.status === 206 && !upstreamRange && rangeHeader &&
        req.method === 'GET') {
      // Upstream membalas 206 tanpa Content-Range; susun sendiri dari
      // Range yang diminta dan panjang body supaya klien tetap bisa
      // memvalidasi posisi potongan.
      const slice = parseSingleRange(rangeHeader, upstreamLength);
      if (slice && !slice.unsatisfiable && slice.end != null &&
          upstreamLength != null) {
        res.setHeader(
          'Content-Range',
          `bytes ${slice.start}-${slice.start + upstreamLength - 1}/*`
        );
        res.setHeader('Content-Length', upstreamLength);
        res.status(206);
        await streamBody(upstream, res, null, armTimer);
        return;
      }
    }

    if (upstream.status === 206 && upstreamRange) {
      res.setHeader('Content-Range', upstreamRange);
      if (upstreamLength != null) res.setHeader('Content-Length', upstreamLength);
      res.status(206);
      if (req.method === 'HEAD') {
        try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
        res.end();
        return;
      }
      await streamBody(upstream, res, null, armTimer);
      return;
    }

    if (upstream.status === 416) {
      if (upstreamRange) res.setHeader('Content-Range', upstreamRange);
      try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
      res.status(416).end();
      return;
    }

    if (rangeHeader && upstream.status === 200 && req.method === 'GET') {
      const slice = parseSingleRange(rangeHeader, upstreamLength);
      if (slice && slice.unsatisfiable) {
        try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
        res.setHeader('Content-Range', 'bytes */' + slice.totalLength);
        res.status(416).end();
        return;
      }
      if (slice && slice.end == null && upstreamLength) {
        slice.end = upstreamLength - 1;
      }
      if (slice && slice.end == null) {
        // Upstream mengabaikan Range dan tidak memberi Content-Length
        // (chunked): tetap potong aliran ke rentang yang diminta,
        // total ukuran tidak diketahui.
        const requested = parseSingleRange(rangeHeader, null);
        if (requested && requested.end != null) slice.end = requested.end;
      }
      if (slice && slice.end != null) {
        res.setHeader(
          'Content-Range',
          `bytes ${slice.start}-${slice.end}/${upstreamLength || '*'}`
        );
        // Bila total upstream tidak diketahui, body hasil potongan
        // bisa lebih pendek dari rentang yang diminta (EOF); jangan
        // deklarasikan Content-Length yang mungkin tidak terpenuhi.
        if (upstreamLength != null) {
          res.setHeader('Content-Length', slice.end - slice.start + 1);
        }
        res.status(206);
        await streamBody(upstream, res, slice, armTimer);
        return;
      }
      try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
      res.setHeader('X-Joyplay-Error-Code', 'range-unsupported');
      res.status(502).json({
        error: 'Server file tidak mendukung unduhan per potongan (Range).'
      });
      return;
    }

    if (upstreamLength != null) res.setHeader('Content-Length', upstreamLength);
    if (upstreamRange) res.setHeader('Content-Range', upstreamRange);
    res.status(upstream.status);
    if (req.method === 'HEAD') {
      try { await upstream.body?.cancel(); } catch (e) { /* abaikan */ }
      res.end();
      return;
    }
    await streamBody(upstream, res, null, armTimer);
  } catch (e) {
    clearTimeout(timer);
    if (!res.headersSent) {
      res.setHeader(
        'X-Joyplay-Error-Code',
        timedOut ? 'upstream-timeout' : 'upstream-network'
      );
      res.status(502).json({
        error: timedOut
          ? 'Server file tidak menjawab (timeout).'
          : 'Gagal mengambil URL tujuan.'
      });
    } else {
      try { res.end(); } catch (err) { /* abaikan */ }
    }
  } finally {
    clearTimeout(timer);
    if (typeof req.removeListener === 'function') {
      req.removeListener('close', abortUpstream);
    }
  }
}

// Pembungkus terakhir: kegagalan tak terduga di mana pun (termasuk
// sebelum blok try utama, mis. konfigurasi auth) harus keluar
// sebagai 500 berpenanda proxy-internal, bukan 500 polos platform
// yang tidak bisa dibedakan dari balasan server file.
module.exports = async (req, res) => {
  try {
    await handleProxy(req, res);
  } catch (e) {
    try {
      if (!res.headersSent) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader(
          'Access-Control-Expose-Headers',
          'X-Joyplay-Error-Code, X-Joyplay-Upstream-Status'
        );
        res.setHeader('X-Joyplay-Error-Code', 'proxy-internal');
        res.setHeader('Cache-Control', 'no-store');
        res.status(500).json({ error: 'Proxy Joyplay error.' });
      } else {
        res.end();
      }
    } catch (err) { /* respons sudah tidak bisa diselamatkan */ }
  }
};

module.exports.parseSingleRange = parseSingleRange;
module.exports.capMediaRange = capMediaRange;
module.exports.mediaContentType = mediaContentType;
module.exports.sanitizeProxyHeaders = sanitizeProxyHeaders;
module.exports.parseDeclaredProxyHeaders = parseDeclaredProxyHeaders;
