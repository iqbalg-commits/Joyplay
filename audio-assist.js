/*
 * Bantuan audio AC3/EAC3/DTS untuk Joyplay.
 *
 * Jalur prototipe yang dipilih setelah uji lokal:
 * parser EBML/Matroska sendiri (range request) + @audio/decode-eac3
 * (FFmpeg eac3 decoder WASM) / @audio/decode-dts (libdca WASM)
 * + Web Audio API.
 *
 * Video tetap diputar native oleh browser dalam keadaan mute.
 * Modul ini membongkar trek AC3/EAC3/DTS dari file MKV yang sama, memilih
 * trek bahasa dari metadata, mendekodenya, lalu menjadwalkan PCM
 * mengikuti jam elemen <video>.
 */

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackUID: 0x73c5,
  TrackType: 0x83,
  FlagEnabled: 0xb9,
  FlagDefault: 0x88,
  FlagForced: 0x55aa,
  Name: 0x536e,
  Language: 0x22b59c,
  LanguageIETF: 0x22b59d,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  CodecDelay: 0x56aa,
  SeekPreRoll: 0x56bb,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  ContentEncodings: 0x6d80,
  ContentEncoding: 0x6240,
  ContentCompression: 0x5034,
  ContentCompAlgo: 0x4254,
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
  BlockDuration: 0x9b,
  Cues: 0x1c53bb6b,
  CuePoint: 0xbb,
  CueTime: 0xb3,
  CueTrackPositions: 0xb7,
  CueTrack: 0xf7,
  CueClusterPosition: 0xf1,
  CueRelativePosition: 0xf0,
  CueDuration: 0xb2,
  Void: 0xec,
  CRC32: 0xbf
};

const MASTER_IDS = new Set([
  ID.EBML, ID.Segment, ID.SeekHead, ID.Seek, ID.Info, ID.Tracks,
  ID.TrackEntry, ID.Audio, ID.ContentEncodings, ID.ContentEncoding,
  ID.ContentCompression, ID.Cluster, ID.BlockGroup, ID.Cues,
  ID.CuePoint, ID.CueTrackPositions
]);

const TOP_LEVEL_IDS = new Set([
  ID.SeekHead, ID.Info, ID.Tracks, ID.Cluster, ID.Cues,
  0x1941a469, // Attachments
  0x1043a770, // Chapters
  0x1254c367, // Tags
  ID.Void, ID.CRC32
]);

const LANG_GROUPS = {
  id: 'ind', ind: 'ind',
  en: 'eng', eng: 'eng',
  ms: 'msa', may: 'msa', msa: 'msa',
  ar: 'ara', ara: 'ara',
  es: 'spa', spa: 'spa',
  pt: 'por', por: 'por', pob: 'por', pb: 'por',
  fr: 'fra', fre: 'fra', fra: 'fra',
  de: 'deu', ger: 'deu', deu: 'deu',
  it: 'ita', ita: 'ita',
  nl: 'nld', dut: 'nld', nld: 'nld',
  ru: 'rus', rus: 'rus',
  hi: 'hin', hin: 'hin',
  th: 'tha', tha: 'tha',
  vi: 'vie', vie: 'vie',
  ja: 'jpn', jpn: 'jpn',
  ko: 'kor', kor: 'kor',
  zh: 'zho', chi: 'zho', zho: 'zho',
  tl: 'tgl', tgl: 'tgl', fil: 'tgl',
  tr: 'tur', tur: 'tur',
  pl: 'pol', pol: 'pol',
  sv: 'swe', swe: 'swe',
  da: 'dan', dan: 'dan',
  no: 'nor', nor: 'nor',
  fi: 'fin', fin: 'fin',
  cs: 'ces', ces: 'ces',
  el: 'ell', ell: 'ell',
  he: 'heb', heb: 'heb',
  uk: 'ukr', ukr: 'ukr',
  ro: 'ron', ron: 'ron',
  hu: 'hun', hun: 'hun'
};

export function normalizeLanguage(lang) {
  const code = String(lang || '').trim().toLowerCase().split('-')[0];
  return LANG_GROUPS[code] || code;
}

/**
 * Error bantuan audio dengan kode alasan spesifik. `userMessage`
 * adalah kalimat bahasa Indonesia yang ditampilkan ke pemilik di
 * toast/pill player, jadi kegagalan probe tidak lagi tampil sebagai
 * toast bisu generik tanpa sebab.
 */
export function assistError(code, userMessage, extra) {
  const error = new Error(userMessage);
  error.code = code;
  error.userMessage = userMessage;
  if (extra) Object.assign(error, extra);
  return error;
}

export function audioAssistFailureMessage(error) {
  if (!error) return 'Audio dibantu gagal tanpa alasan yang terbaca.';
  if (error.userMessage) return error.userMessage;
  if (error.code === 'unsupported-audio-codec') {
    const codecs = (error.codecs || []).join('/');
    return 'Audio ' + (codecs || 'di file ini') +
      ' belum bisa dibantu di browser.';
  }
  return error.message || 'Audio dibantu gagal tanpa alasan yang terbaca.';
}

// Header yang boleh diteruskan dari deklarasi stream
// (behaviorHints.proxyHeaders) ke server file lewat proxy kita.
// Cookie/Authorization dan header hop-by-hop tidak pernah diteruskan,
// baik dari stream maupun dari klien.
const PROXY_HEADER_ALLOWLIST = new Set([
  'referer', 'origin', 'user-agent', 'accept', 'accept-language', 'dnt'
]);

export function sanitizeProxyHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (count >= 12) break;
    const name = String(rawName || '').trim().toLowerCase();
    const value = String(rawValue == null ? '' : rawValue).trim();
    if (!name || !value || value.length > 1024) continue;
    if (/[\r\n]/.test(value)) continue;
    const custom = /^x-[a-z0-9][a-z0-9-]*$/.test(name) &&
      !name.startsWith('x-forwarded-') && name !== 'x-real-ip' &&
      !name.startsWith('x-vercel-') && !name.startsWith('x-joyplay-');
    if (!PROXY_HEADER_ALLOWLIST.has(name) && !custom) continue;
    out[name] = value;
    count++;
  }
  return out;
}

/**
 * Ambil header khusus yang dinyatakan stream Stremio sendiri:
 * behaviorHints.proxyHeaders.request (bentuk resmi), bentuk datar
 * proxyHeaders, atau behaviorHints.headers. Hasilnya sudah disaring
 * daftar putih; header ini hanya dipakai jalur proxy, bukan direct,
 * karena browser melarang halaman mengatur Referer/User-Agent.
 */
export function streamProxyHeaders(stream) {
  const hints = (stream && stream.behaviorHints) || {};
  const declared = hints.proxyHeaders || hints.headers || null;
  if (!declared || typeof declared !== 'object') return {};
  const request = declared.request && typeof declared.request === 'object'
    ? declared.request
    : declared;
  return sanitizeProxyHeaders(request);
}

function encodeProxyHeaders(headers) {
  const json = JSON.stringify(headers);
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function isDubbedText(text) {
  return /\b(dubbed|dubbing|dub)\b/i.test(String(text || ''));
}

function isOriginalText(text) {
  return /\b(original|orig|default)\b/i.test(String(text || ''));
}

export function supportedAudioCodec(track) {
  const codec = String((track && track.codec) || '');
  return codec === 'A_AC3' || codec === 'A_EAC3' || codec === 'A_DTS' ||
    codec.startsWith('A_AC3/');
}

export function unsupportedAudioCodecs(tracks) {
  const names = {
    A_TRUEHD: 'TrueHD',
    A_DTS: 'DTS',
    A_AC3: 'AC3',
    A_EAC3: 'EAC3',
    A_AAC: 'AAC',
    'A_MPEG/L1': 'MP1',
    'A_MPEG/L2': 'MP2',
    'A_MPEG/L3': 'MP3',
    A_VORBIS: 'Vorbis',
    A_OPUS: 'Opus',
    A_FLAC: 'FLAC',
    A_PCM: 'PCM',
    'A_PCM/INT/LIT': 'PCM',
    'A_PCM/INT/BIG': 'PCM',
    'A_PCM/FLOAT/IEEE': 'PCM',
    'A_MS/ACM': 'ACM'
  };
  const found = [];
  for (const track of tracks || []) {
    if (!track || track.type !== 2 || track.enabled === false) continue;
    const codec = String(track.codec || '');
    const name = names[codec] ||
      (codec.startsWith('A_AC3/') ? 'AC3' : '') ||
      (codec ? codec.replace(/^A_/, '') : '');
    if (name && !found.includes(name)) found.push(name);
  }
  return found;
}

export function unsupportedAudioError(tracks) {
  const audioTracks = (tracks || []).filter((track) =>
    track && track.type === 2 && track.enabled !== false);
  if (!audioTracks.length) {
    return assistError('no-audio-track',
      'File ini tidak punya trek audio, jadi tidak ada yang bisa dibantu.',
      { codecs: [] });
  }
  const codecs = unsupportedAudioCodecs(tracks);
  const onlyTrueHd = codecs.length === 1 && codecs[0] === 'TrueHD';
  return assistError('unsupported-audio-codec',
    onlyTrueHd
      ? 'Audio di file ini TrueHD, dan TrueHD belum bisa dibantu di browser.'
      : 'Trek audio yang bisa dibantu (AC3/EAC3/DTS) tidak ditemukan; ' +
        'isi file ini ' + (codecs.join('/') || 'codec tidak dikenal') + '.',
    { codecs });
}

/**
 * Pilih trek AC3/EAC3/DTS berdasarkan preferensi dubbing.
 * prefs contoh: ['original', ''] atau ['ind', 'eng'].
 * Metadata kosong: trek yang bisa dibantu pertama.
 */
export function chooseAudioTrack(tracks, prefs) {
  const candidates = (tracks || []).filter((track) =>
    track && track.type === 2 && track.enabled !== false &&
    supportedAudioCodec(track));
  if (!candidates.length) return null;

  const preferences = (prefs || []).filter(Boolean);
  for (const pref of preferences) {
    if (pref === 'original') {
      const scored = candidates.map((track, index) => {
        const lang = normalizeLanguage(track.languageIETF || track.language);
        const label = `${track.name || ''} ${track.language || ''}`;
        let score = 0;
        if (isOriginalText(label)) score += 6;
        if (lang === 'eng') score += 4;
        if (track.default) score += 2;
        if (track.forced) score -= 1;
        if (isDubbedText(label)) score -= 6;
        // Trek bawaan file multi-audio sering Hindi. Untuk preferensi
        // "original", jangan biarkan flag default Hindi mengalahkan
        // trek English yang tersedia.
        if (lang === 'hin' && !isOriginalText(label)) score -= 5;
        return { track, index, score };
      }).sort((a, b) => b.score - a.score || a.index - b.index);
      if (scored.length) return scored[0].track;
    } else {
      const wanted = normalizeLanguage(pref);
      const found = candidates.find((track) =>
        normalizeLanguage(track.languageIETF || track.language) === wanted);
      if (found) return found;
    }
  }
  return candidates[0];
}

export function syncDecision(driftSeconds, threshold = 0.22) {
  if (!Number.isFinite(driftSeconds)) return 'resync';
  return Math.abs(driftSeconds) > threshold ? 'resync' : 'keep';
}

export function downmixToStereo(channelData) {
  if (!channelData || !channelData.length || !channelData[0].length) {
    return [new Float32Array(0), new Float32Array(0)];
  }
  const length = channelData[0].length;
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const ch = channelData.length;

  if (ch === 1) {
    left.set(channelData[0]);
    right.set(channelData[0]);
    return [left, right];
  }
  if (ch === 2) {
    left.set(channelData[0]);
    right.set(channelData[1]);
    return [left, right];
  }

  // Urutan WAV dari decoder: FL, FR, FC, LFE, BL/SL, BR/SR, ...
  for (let i = 0; i < length; i++) {
    const fl = channelData[0][i] || 0;
    const fr = channelData[1][i] || 0;
    const fc = channelData[2] ? channelData[2][i] : 0;
    const lfe = channelData[3] ? channelData[3][i] : 0;
    const bl = channelData[4] ? channelData[4][i] : 0;
    const br = channelData[5] ? channelData[5][i] : 0;
    const extraL = channelData[6] ? channelData[6][i] : 0;
    const extraR = channelData[7] ? channelData[7][i] : 0;
    left[i] = Math.max(-1, Math.min(1,
      fl + 0.7071 * fc + 0.5 * bl + 0.35 * extraL + 0.25 * lfe));
    right[i] = Math.max(-1, Math.min(1,
      fr + 0.7071 * fc + 0.5 * br + 0.35 * extraR + 0.25 * lfe));
  }
  return [left, right];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function concatBytes(parts, totalLength) {
  const total = totalLength == null
    ? parts.reduce((sum, part) => sum + part.length, 0)
    : totalLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part.subarray(0, Math.min(part.length, total - offset)), offset);
    offset += part.length;
    if (offset >= total) break;
  }
  return out;
}

/**
 * Range reader HTTP dengan cache potongan.
 * Mencoba langsung dulu; bila CORS/jaringan menghalangi, memakai
 * proxy Joyplay yang meneruskan Range.
 */
export class HttpRangeReader {
  constructor(url, options = {}) {
    this.url = url;
    this.proxyUrl = options.proxyUrl || ('/api/proxy?url=' + encodeURIComponent(url));
    this.proxyHeaders = sanitizeProxyHeaders(options.proxyHeaders);
    // Potongan cache 1 MiB: cukup besar untuk audio, cukup ringan
    // untuk fungsi serverless proxy. Probe header MKV memakai
    // potongan lebih kecil lagi (lihat AudioAssist.start).
    this.chunkSize = options.chunkSize || 1024 * 1024;
    this.maxChunks = options.maxChunks || 6;
    // Jumlah potongan berikutnya yang diunduh paralel mendahului
    // kebutuhan demuxer. Audio MKV tersebar di antara blok video,
    // jadi demuxer menyentuh hampir semua byte file; unduhan
    // sekuensial satu-satu lewat proxy kalah cepat dari posisi
    // putar (video juga lewat proxy, berebut bandwidth/fungsi),
    // buffer kelaparan, lalu senyap permanen. Prefetch paralel
    // menaikkan throughput efektif tanpa mengubah urutan baca.
    this.prefetchCount = options.prefetchCount || 0;
    // Batas ukuran satu permintaan HTTP; diturunkan permanen bila
    // potongan kecil terbukti berhasil setelah kegagalan 5xx.
    this.maxRequestSize = null;
    this.retryLadderDone = false;
    this.timeoutMs = options.timeoutMs || 30000;
    this.length = null;
    // Stream yang menyatakan header khusus (Referer/User-Agent wajib)
    // hanya bisa diambil lewat proxy: browser melarang halaman
    // mengatur header itu pada fetch direct.
    this.mode = Object.keys(this.proxyHeaders).length ? 'proxy' : 'direct';
    this.cache = new Map();
    this.pending = new Map();
    this.controllers = new Set();
    this.destroyed = false;
    this.lastDirectError = null;
  }

  abortPending() {
    for (const controller of this.controllers) {
      try { controller.abort(); } catch (e) { /* abaikan */ }
    }
    this.controllers.clear();
    this.pending.clear();
  }

  destroy() {
    this.destroyed = true;
    this.abortPending();
    this.cache.clear();
  }

  // Ganti ukuran potongan cache (probe kecil → putar normal).
  // Cache dibuang karena indeks potongan berubah arti.
  setChunkSize(chunkSize) {
    if (!chunkSize || chunkSize === this.chunkSize) return;
    this.chunkSize = chunkSize;
    this.cache.clear();
  }

  async read(offset, size) {
    if (this.destroyed) throw assistError('aborted', 'Unduhan per potongan dibatalkan.');
    if (size <= 0) return new Uint8Array(0);
    if (this.length != null) {
      if (offset >= this.length) return new Uint8Array(0);
      size = Math.min(size, this.length - offset);
    }

    // Permintaan besar yang tidak sejajar chunk dibaca persis saja,
    // supaya tidak mengisi cache dengan blok video besar.
    if (size > this.chunkSize) return this.fetchRange(offset, size);

    const firstChunk = Math.floor(offset / this.chunkSize);
    const lastChunk = Math.floor((offset + size - 1) / this.chunkSize);
    const parts = [];
    for (let chunk = firstChunk; chunk <= lastChunk; chunk++) {
      const data = await this.readChunk(chunk);
      const chunkStart = chunk * this.chunkSize;
      const from = Math.max(offset, chunkStart) - chunkStart;
      const to = Math.min(offset + size, chunkStart + data.length) - chunkStart;
      if (to > from) parts.push(data.subarray(from, to));
      if (data.length < this.chunkSize) break;
    }
    return concatBytes(parts);
  }

  async readChunk(index, isPrefetch) {
    if (this.cache.has(index)) {
      const data = this.cache.get(index);
      this.cache.delete(index);
      this.cache.set(index, data);
      if (!isPrefetch) this.prefetchAhead(index);
      return data;
    }
    if (this.pending.has(index)) {
      if (!isPrefetch) this.prefetchAhead(index);
      return this.pending.get(index);
    }

    const offset = index * this.chunkSize;
    let size = this.chunkSize;
    if (this.length != null) size = Math.min(size, this.length - offset);
    if (size <= 0) return new Uint8Array(0);

    const promise = this.fetchRange(offset, size).then((data) => {
      this.pending.delete(index);
      this.cache.set(index, data);
      while (this.cache.size > this.maxChunks) {
        const oldest = this.cache.keys().next().value;
        this.cache.delete(oldest);
      }
      return data;
    }, (error) => {
      this.pending.delete(index);
      throw error;
    });
    this.pending.set(index, promise);
    if (!isPrefetch) this.prefetchAhead(index);
    return promise;
  }

  // Unduh potongan berikutnya secara paralel di latar belakang.
  // Kegagalan prefetch ditelan: potongan yang sama akan diminta
  // ulang sebagai permintaan nyata saat demuxer sampai di sana,
  // dan di situlah alasan gagalnya dilaporkan.
  prefetchAhead(index) {
    if (!this.prefetchCount || this.destroyed) return;
    for (let i = 1; i <= this.prefetchCount; i++) {
      const next = index + i;
      if (this.length != null && next * this.chunkSize >= this.length) break;
      if (this.cache.has(next) || this.pending.has(next)) continue;
      this.readChunk(next, true).catch(() => {});
    }
  }

  async fetchRange(offset, size) {
    // Server boleh mengembalikan potongan lebih pendek dari yang
    // diminta; lanjutkan meminta sisanya sampai ukuran tercapai
    // atau file benar-benar habis.
    const parts = [];
    let got = 0;
    let guard = 0;
    while (got < size) {
      if (++guard > 64) {
        throw assistError('short-read',
          'Server file mengirim potongan terlalu pendek berulang kali.');
      }
      const part = await this.fetchRangeAttempt(offset + got, size - got);
      if (!part.length) break;
      parts.push(part);
      got += part.length;
      if (this.length != null && offset + got >= this.length) break;
    }
    return concatBytes(parts, got);
  }

  async fetchRangeAttempt(offset, size) {
    try {
      return await this.fetchRangeOnce(this.mode, offset, size);
    } catch (error) {
      if (this.destroyed || (error && error.code === 'aborted')) throw error;
      // Kegagalan direct apa pun (CORS, HTTP 403 hotlink, Range
      // ditolak, timeout) dicoba sekali lewat proxy, yang bisa
      // meneruskan header khusus stream.
      if (this.mode === 'direct') {
        this.lastDirectError = error;
        this.mode = 'proxy';
        try {
          return await this.fetchRangeOnce('proxy', offset, size);
        } catch (proxyError) {
          if (proxyError && !proxyError.directError) {
            proxyError.directError = error;
          }
          error = proxyError;
        }
      }
      // Proxy membalas 5xx (server file membalas 5xx, proxy error,
      // atau platform membunuh fungsi): tangga percobaan terbatas.
      if (error && error.mode === 'proxy' && error.status >= 500 &&
          !this.retryLadderDone) {
        return this.retryProxy5xx(offset, size, error);
      }
      throw error;
    }
  }

  // Tangga retry terbatas untuk 5xx jalur proxy, dijalankan sekali
  // per reader. Varian yang berhasil menempel permanen:
  // 1. potongan lebih kecil (512 KiB) — ringan untuk serverless dan
  //    untuk server file yang menolak range besar;
  // 2. header khusus dipangkas ke Referer/User-Agent saja — header
  //    x-* / Origin / Accept aneh dari deklarasi stream kadang
  //    membuat server file membalas 500;
  // 3. ambil langsung dari browser — tautan file yang terikat IP
  //    pemilik menolak diambil dari IP proxy, tapi bisa diambil
  //    dari perangkat pemilik sendiri bila CORS mengizinkan.
  async retryProxy5xx(offset, size, firstError) {
    this.retryLadderDone = true;
    const small = 512 * 1024;
    const variants = [
      { label: 'potongan-kecil', mode: 'proxy', maxSize: small }
    ];
    const stripped = {};
    for (const name of Object.keys(this.proxyHeaders)) {
      if (/^(referer|user-agent)$/i.test(name)) {
        stripped[name] = this.proxyHeaders[name];
      }
    }
    if (Object.keys(stripped).length <
        Object.keys(this.proxyHeaders).length) {
      variants.push({
        label: 'header-dipangkas', mode: 'proxy',
        maxSize: small, proxyHeaders: stripped
      });
    }
    if (!this.lastDirectError) {
      variants.push({ label: 'langsung', mode: 'direct', maxSize: small });
    }

    let lastError = firstError;
    for (const variant of variants) {
      if (this.destroyed) break;
      try {
        const data = await this.fetchRangeOnce(
          variant.mode, offset, size, variant);
        // Varian berhasil: kunci pengaturannya untuk sisa putaran.
        this.maxRequestSize = small;
        if (variant.proxyHeaders) this.proxyHeaders = variant.proxyHeaders;
        if (variant.mode === 'direct') this.mode = 'direct';
        return data;
      } catch (error) {
        if (error && error.code === 'aborted') throw error;
        lastError = error;
      }
    }
    // Semua varian gagal: laporkan error proxy pertama, yang paling
    // mewakili sumber masalahnya (server file membalas 5xx / proxy
    // error / proxy tanpa penanda), bukan error varian terakhir.
    if (firstError && !firstError.retryError) {
      firstError.retryError = lastError;
    }
    throw firstError;
  }

  async fetchRangeOnce(mode, offset, size, variant = {}) {
    const cap = variant.maxSize || this.maxRequestSize || size;
    const requestSize = Math.min(size, cap);
    const declaredHeaders = variant.proxyHeaders || this.proxyHeaders;
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const via = mode === 'proxy' ? 'lewat proxy' : 'langsung';
    try {
      const target = mode === 'proxy' ? this.proxyUrl : this.url;
      const headers = {
        Range: `bytes=${offset}-${offset + requestSize - 1}`
      };
      if (mode === 'proxy' && Object.keys(declaredHeaders).length) {
        headers['X-Joyplay-Proxy-Headers'] =
          encodeProxyHeaders(declaredHeaders);
      }
      let response;
      try {
        response = await fetch(target, {
          method: 'GET',
          headers,
          signal: controller.signal,
          credentials: mode === 'proxy' ? 'same-origin' : 'omit',
          cache: 'no-store'
        });
      } catch (error) {
        if (timedOut) {
          throw assistError('timeout',
            'Unduhan per potongan ' + via + ' timeout setelah ' +
            Math.round(this.timeoutMs / 1000) + ' detik.',
            { mode });
        }
        if (error && error.name === 'AbortError') {
          throw assistError('aborted', 'Unduhan per potongan dibatalkan.', { mode });
        }
        throw assistError('network',
          mode === 'proxy'
            ? 'Proxy gagal mengambil file dari server (jaringan/CORS).'
            : 'Browser gagal mengambil file langsung (jaringan/CORS).',
          { mode, cause: error });
      }

      if (response.status === 416) {
        const range = response.headers.get('content-range') || '';
        const match = /\/(\d+)\s*$/.exec(range);
        if (match) this.length = Number(match[1]);
        if (offset === 0) {
          throw assistError('range-unsatisfiable',
            'Server file menolak unduhan per potongan (HTTP 416).',
            { mode, status: 416 });
        }
        return new Uint8Array(0);
      }
      if (!response.ok && response.status !== 206) {
        const proxyCode = response.headers.get('x-joyplay-error-code') || '';
        let detail = '';
        try {
          const text = await response.text();
          const parsed = JSON.parse(text);
          if (parsed && parsed.error) detail = String(parsed.error);
        } catch (e) { /* body bukan JSON, abaikan */ }
        if (proxyCode === 'range-unsupported') {
          throw assistError('range-unsupported',
            'Server file tidak mendukung unduhan per potongan (Range), ' +
            'jadi audio tidak bisa dibongkar dari file ini.',
            { mode, status: response.status, rangeUnsupported: true });
        }
        if (proxyCode === 'upstream-timeout') {
          throw assistError('timeout',
            'Server file tidak menjawab unduhan per potongan (timeout lewat proxy).',
            { mode, status: response.status });
        }
        // Bedakan sumber 5xx: penanda upstream berarti server file
        // yang membalas; proxy-internal berarti proxy Joyplay yang
        // error; 5xx proxy tanpa penanda apa pun berarti fungsi
        // proxy dibunuh platform (timeout/memori) sebelum sempat
        // menandai responsnya.
        const upstreamStatus = Number(
          response.headers.get('x-joyplay-upstream-status')) || null;
        if (mode === 'proxy' && proxyCode === 'proxy-internal') {
          throw assistError('proxy-internal',
            'Proxy Joyplay error (HTTP ' + response.status +
            ') saat mengambil potongan file.',
            { mode, status: response.status, source: 'proxy' });
        }
        if (mode === 'proxy' && response.status >= 500 &&
            upstreamStatus == null && !proxyCode) {
          throw assistError('proxy-unmarked',
            'Proxy Joyplay membalas HTTP ' + response.status +
            ' tanpa penanda (fungsi proxy kemungkinan timeout ' +
            'atau kehabisan memori).',
            { mode, status: response.status, source: 'proxy' });
        }
        throw assistError('upstream-http',
          (mode === 'proxy'
            ? 'Server file membalas HTTP ' + response.status +
              ' untuk unduhan per potongan lewat proxy'
            : 'Server file menolak unduhan per potongan langsung ' +
              '(HTTP ' + response.status + ')') +
          (detail && mode === 'proxy' && !upstreamStatus
            ? ': ' + detail : '') + '.',
          { mode, status: response.status, source: 'upstream' });
      }

      const readBody = async () => {
        try {
          return new Uint8Array(await response.arrayBuffer());
        } catch (error) {
          if (timedOut) {
            throw assistError('timeout',
              'Unduhan per potongan ' + via + ' timeout setelah ' +
              Math.round(this.timeoutMs / 1000) + ' detik.',
              { mode });
          }
          if (error && error.name === 'AbortError') {
            throw assistError('aborted', 'Unduhan per potongan dibatalkan.', { mode });
          }
          throw assistError('network',
            'Koneksi putus saat mengunduh potongan file ' + via + '.',
            { mode, cause: error });
        }
      };

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        try { await response.body?.cancel(); } catch (e) { /* abaikan */ }
        throw assistError('upstream-html',
          'Server file mengembalikan halaman web, bukan file film ' +
          '(tautan mungkin kedaluwarsa atau butuh header khusus).',
          { mode, status: response.status });
      }

      const contentRange = response.headers.get('content-range') || '';
      const rangeMatch = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(contentRange);
      if (response.status === 206) {
        if (!rangeMatch) {
          try { await response.body?.cancel(); } catch (e) { /* abaikan */ }
          throw assistError('range-mismatch',
            'Server file membalas potongan tanpa Content-Range yang valid.',
            { mode, status: 206 });
        }
        const start = Number(rangeMatch[1]);
        const end = Number(rangeMatch[2]);
        if (start !== offset || end < start) {
          try { await response.body?.cancel(); } catch (e) { /* abaikan */ }
          throw assistError('range-mismatch',
            'Server file mengembalikan potongan pada posisi yang salah ' +
            '(diminta byte ' + offset + ', dibalas ' + start + ').',
            { mode, status: 206 });
        }
        if (rangeMatch[3] !== '*') {
          const total = Number(rangeMatch[3]);
          if (this.length != null && total !== this.length) {
            try { await response.body?.cancel(); } catch (e) { /* abaikan */ }
            throw assistError('range-mismatch',
              'Ukuran file berubah di tengah unduhan (' + this.length +
              ' menjadi ' + total + ' byte).',
              { mode, status: 206 });
          }
          this.length = total;
        }
        const buffer = await readBody();
        return buffer.subarray(0, requestSize);
      }

      // Server mengabaikan Range. Hanya terima bila file memang kecil;
      // untuk film besar ini akan mengunduh seluruh file berulang kali.
      const contentLength = Number(response.headers.get('content-length')) || 0;
      if (contentLength && contentLength <= 32 * 1024 * 1024) {
        this.length = contentLength;
        const buffer = await readBody();
        return buffer.subarray(offset, offset + requestSize);
      }
      try { await response.body?.cancel(); } catch (e) { /* abaikan */ }
      throw assistError('range-unsupported',
        'Server file tidak mendukung unduhan per potongan (Range), ' +
        'jadi audio tidak bisa dibongkar dari file ini.',
        { mode, status: response.status, rangeUnsupported: true });
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }
}

function readVint(bytes, pos, keepMarker) {
  if (pos >= bytes.length) return null;
  const first = bytes[pos];
  if (!first) return null;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && !(first & mask)) {
    length++;
    mask >>= 1;
  }
  if (length > 8 || pos + length > bytes.length) return null;
  let value = keepMarker ? first : (first & (mask - 1));
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[pos + i];
  }
  const unknown = !keepMarker &&
    value === Math.pow(2, 7 * length) - 1;
  return { value: unknown ? -1 : value, length };
}

function bytesToUint(bytes) {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

function bytesToInt(bytes) {
  if (!bytes.length) return 0;
  let value = bytes[0] & 0x80 ? -1 : 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

function bytesToFloat(bytes) {
  if (bytes.length === 4) {
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getFloat32(0);
  }
  if (bytes.length === 8) {
    return new DataView(bytes.buffer, bytes.byteOffset, 8).getFloat64(0);
  }
  return 0;
}

function bytesToString(bytes) {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end));
}

export class MatroskaDemuxer {
  constructor(reader) {
    this.reader = reader;
    this.segmentDataStart = 0;
    this.segmentEnd = null;
    this.timestampScale = 1000000;
    this.duration = 0;
    this.tracks = [];
    this.cues = [];
    this.seekEntries = [];
    this.firstClusterOffset = null;
    this.firstClusterTime = 0;
    this.initialized = false;
  }

  ticksToSeconds(ticks) {
    return ticks * this.timestampScale / 1e9;
  }

  async readHeader(offset, parentEnd) {
    const limit = parentEnd == null ? offset + 16 : Math.min(parentEnd, offset + 16);
    if (limit <= offset) return null;
    const bytes = await this.reader.read(offset, limit - offset);
    if (bytes.length < 2) return null;
    const idPart = readVint(bytes, 0, true);
    if (!idPart) return null;
    const sizePart = readVint(bytes, idPart.length, false);
    if (!sizePart) return null;
    const headerSize = idPart.length + sizePart.length;
    const dataStart = offset + headerSize;
    const size = sizePart.value;
    const end = size < 0
      ? (parentEnd == null ? null : parentEnd)
      : dataStart + size;
    return {
      id: idPart.value,
      size,
      headerSize,
      offset,
      dataStart,
      end,
      unknownSize: size < 0
    };
  }

  async readValue(element) {
    if (element.size < 0) throw assistError('mkv-parse', 'Struktur MKV file ini tidak bisa dibaca (elemen tanpa ukuran).');
    if (element.size > 16 * 1024 * 1024) {
      throw assistError('mkv-parse', 'Metadata MKV file ini terlalu besar untuk dibaca.');
    }
    return this.reader.read(element.dataStart, element.size);
  }

  async parseChildren(start, end, handler) {
    let offset = start;
    let guard = 0;
    while (end == null || offset < end) {
      if (++guard > 200000) throw assistError('mkv-parse', 'Struktur MKV file ini terlalu rumit untuk dibaca.');
      const element = await this.readHeader(offset, end);
      if (!element) break;
      const next = await handler(element);
      if (next === false) return offset;
      if (typeof next === 'number') {
        if (next <= offset) break;
        offset = next;
        continue;
      }
      if (element.end == null) break;
      if (element.end <= offset) break;
      offset = element.end;
    }
    return offset;
  }

  async init() {
    if (this.initialized) return this;
    const ebml = await this.readHeader(0, null);
    if (!ebml || ebml.id !== ID.EBML) {
      throw assistError('not-mkv', 'File dari server ini bukan MKV, jadi trek audionya tidak bisa dibongkar.');
    }
    const segmentOffset = ebml.end;
    const segment = await this.readHeader(segmentOffset, null);
    if (!segment || segment.id !== ID.Segment) {
      throw assistError('not-mkv', 'File dari server ini bukan MKV yang valid (segment tidak ditemukan).');
    }
    this.segmentDataStart = segment.dataStart;
    this.segmentEnd = segment.unknownSize
      ? (this.reader.length || null)
      : segment.end;

    let stoppedAtCluster = false;
    await this.parseChildren(this.segmentDataStart, this.segmentEnd, async (element) => {
      if (element.id === ID.SeekHead) {
        await this.parseSeekHead(element);
      } else if (element.id === ID.Info) {
        await this.parseInfo(element);
      } else if (element.id === ID.Tracks) {
        await this.parseTracks(element);
      } else if (element.id === ID.Cues) {
        await this.parseCues(element);
      } else if (element.id === ID.Cluster) {
        if (this.firstClusterOffset == null) {
          this.firstClusterOffset = element.offset;
          this.firstClusterTime = await this.readClusterTimestamp(element);
        }
        if (this.tracks.length) {
          stoppedAtCluster = true;
          return false;
        }
      }
      return undefined;
    });

    // Metadata yang diletakkan sesudah cluster biasanya ditunjuk SeekHead.
    for (const entry of this.seekEntries) {
      const offset = this.segmentDataStart + entry.position;
      if (entry.id === ID.Tracks && !this.tracks.length) {
        const element = await this.readHeader(offset, this.segmentEnd);
        if (element && element.id === ID.Tracks) await this.parseTracks(element);
      } else if (entry.id === ID.Info && !this.duration) {
        const element = await this.readHeader(offset, this.segmentEnd);
        if (element && element.id === ID.Info) await this.parseInfo(element);
      } else if (entry.id === ID.Cues && !this.cues.length) {
        const element = await this.readHeader(offset, this.segmentEnd);
        if (element && element.id === ID.Cues) await this.parseCues(element);
      }
    }

    if (!this.tracks.length) {
      throw assistError('no-tracks', 'Daftar trek di file MKV ini tidak ditemukan.');
    }
    if (this.firstClusterOffset == null) {
      throw assistError('no-cluster', 'Isi media di file MKV ini tidak ditemukan.');
    }
    this.initialized = true;
    return this;
  }

  async parseSeekHead(element) {
    await this.parseChildren(element.dataStart, element.end, async (child) => {
      if (child.id !== ID.Seek) return undefined;
      let seekId = null;
      let position = null;
      await this.parseChildren(child.dataStart, child.end, async (part) => {
        const bytes = await this.readValue(part);
        if (part.id === ID.SeekID) seekId = bytesToUint(bytes);
        if (part.id === ID.SeekPosition) position = bytesToUint(bytes);
        return undefined;
      });
      if (seekId != null && position != null) {
        this.seekEntries.push({ id: seekId, position });
      }
      return undefined;
    });
  }

  async parseInfo(element) {
    await this.parseChildren(element.dataStart, element.end, async (child) => {
      if (child.id === ID.TimestampScale || child.id === ID.Duration) {
        const bytes = await this.readValue(child);
        if (child.id === ID.TimestampScale) {
          this.timestampScale = bytesToUint(bytes) || 1000000;
        } else {
          const ticks = child.size === 4 || child.size === 8
            ? bytesToFloat(bytes)
            : bytesToUint(bytes);
          this.duration = this.ticksToSeconds(ticks);
        }
      }
      return undefined;
    });
  }

  async parseTracks(element) {
    const tracks = [];
    await this.parseChildren(element.dataStart, element.end, async (child) => {
      if (child.id !== ID.TrackEntry) return undefined;
      const track = {
        number: 0,
        uid: 0,
        type: 0,
        enabled: true,
        // FlagDefault Matroska bernilai bawaan 1 bila elemennya absen.
        default: true,
        forced: false,
        name: '',
        language: '',
        languageIETF: '',
        codec: '',
        codecPrivate: null,
        defaultDuration: 0,
        codecDelay: 0,
        seekPreRoll: 0,
        sampleRate: 0,
        channels: 0,
        compression: null
      };
      await this.parseChildren(child.dataStart, child.end, async (part) => {
        if (part.id === ID.Audio) {
          await this.parseChildren(part.dataStart, part.end, async (audioPart) => {
            const bytes = await this.readValue(audioPart);
            if (audioPart.id === ID.SamplingFrequency) {
              track.sampleRate = bytesToFloat(bytes);
            } else if (audioPart.id === ID.Channels) {
              track.channels = bytesToUint(bytes);
            }
            return undefined;
          });
          return undefined;
        }
        if (part.id === ID.ContentEncodings) {
          await this.parseChildren(part.dataStart, part.end, async (encoding) => {
            if (encoding.id !== ID.ContentEncoding) return undefined;
            await this.parseChildren(encoding.dataStart, encoding.end, async (encPart) => {
              if (encPart.id === ID.ContentCompression) {
                await this.parseChildren(encPart.dataStart, encPart.end, async (compPart) => {
                  if (compPart.id === ID.ContentCompAlgo) {
                    track.compression = bytesToUint(await this.readValue(compPart));
                  }
                  return undefined;
                });
              }
              return undefined;
            });
            return undefined;
          });
          return undefined;
        }
        if (!MASTER_IDS.has(part.id)) {
          const bytes = await this.readValue(part);
          switch (part.id) {
            case ID.TrackNumber: track.number = bytesToUint(bytes); break;
            case ID.TrackUID: track.uid = bytesToUint(bytes); break;
            case ID.TrackType: track.type = bytesToUint(bytes); break;
            case ID.FlagEnabled: track.enabled = bytesToUint(bytes) !== 0; break;
            case ID.FlagDefault: track.default = bytesToUint(bytes) !== 0; break;
            case ID.FlagForced: track.forced = bytesToUint(bytes) !== 0; break;
            case ID.Name: track.name = bytesToString(bytes); break;
            case ID.Language: track.language = bytesToString(bytes); break;
            case ID.LanguageIETF: track.languageIETF = bytesToString(bytes); break;
            case ID.CodecID: track.codec = bytesToString(bytes); break;
            case ID.CodecPrivate: track.codecPrivate = bytes; break;
            case ID.DefaultDuration: track.defaultDuration = bytesToUint(bytes); break;
            case ID.CodecDelay: track.codecDelay = bytesToUint(bytes); break;
            case ID.SeekPreRoll: track.seekPreRoll = bytesToUint(bytes); break;
            default: break;
          }
        }
        return undefined;
      });
      if (track.number) tracks.push(track);
      return undefined;
    });
    this.tracks = tracks;
  }

  async parseCues(element) {
    const cues = [];
    await this.parseChildren(element.dataStart, element.end, async (child) => {
      if (child.id !== ID.CuePoint) return undefined;
      let timeTicks = 0;
      const positions = [];
      await this.parseChildren(child.dataStart, child.end, async (part) => {
        if (part.id === ID.CueTime) {
          timeTicks = bytesToUint(await this.readValue(part));
        } else if (part.id === ID.CueTrackPositions) {
          const position = { track: 0, clusterPosition: null, relativePosition: null };
          await this.parseChildren(part.dataStart, part.end, async (posPart) => {
            const bytes = await this.readValue(posPart);
            if (posPart.id === ID.CueTrack) position.track = bytesToUint(bytes);
            if (posPart.id === ID.CueClusterPosition) {
              position.clusterPosition = bytesToUint(bytes);
            }
            if (posPart.id === ID.CueRelativePosition) {
              position.relativePosition = bytesToUint(bytes);
            }
            return undefined;
          });
          positions.push(position);
        }
        return undefined;
      });
      for (const position of positions) {
        if (position.clusterPosition != null) {
          cues.push({
            time: this.ticksToSeconds(timeTicks),
            track: position.track,
            clusterOffset: this.segmentDataStart + position.clusterPosition,
            relativePosition: position.relativePosition
          });
        }
      }
      return undefined;
    });
    cues.sort((a, b) => a.time - b.time);
    this.cues = cues;
  }

  async readClusterTimestamp(cluster) {
    let timestamp = 0;
    const scanEnd = cluster.unknownSize
      ? Math.min(cluster.dataStart + 1024 * 1024, this.segmentEnd || Infinity)
      : cluster.end;
    await this.parseChildren(cluster.dataStart, scanEnd, async (child) => {
      if (child.id === ID.Timestamp) {
        timestamp = this.ticksToSeconds(bytesToUint(await this.readValue(child)));
        return false;
      }
      if (child.id === ID.SimpleBlock || child.id === ID.BlockGroup) return false;
      return undefined;
    });
    return timestamp;
  }

  findStartCluster(startTime, trackNumber) {
    if (!this.cues.length || startTime <= this.firstClusterTime + 0.05) {
      return { offset: this.firstClusterOffset, time: this.firstClusterTime };
    }
    const relevant = this.cues.filter((cue) => !cue.track || cue.track === trackNumber);
    const pool = relevant.length ? relevant : this.cues;
    let chosen = pool[0];
    for (const cue of pool) {
      if (cue.time <= startTime + 0.001) chosen = cue;
      else break;
    }
    return { offset: chosen.clusterOffset, time: chosen.time };
  }

  // Nomor trek dari kepala blok tanpa membaca badannya.
  async blockTrackNumber(element) {
    if (!element || element.size < 1) return null;
    const head = await this.reader.read(
      element.dataStart, Math.min(element.size, 8));
    const part = readVint(head, 0, false);
    return part ? part.value : null;
  }

  parseBlockFrames(bytes, clusterTime, track, blockDurationTicks) {
    const trackPart = readVint(bytes, 0, false);
    if (!trackPart || trackPart.value !== track.number) return [];
    if (bytes.length < trackPart.length + 3) return [];
    const timecode = (bytes[trackPart.length] << 8) | bytes[trackPart.length + 1];
    const signedTimecode = timecode & 0x8000 ? timecode - 0x10000 : timecode;
    const flags = bytes[trackPart.length + 2];
    const lacing = (flags >> 1) & 0x03;
    let pos = trackPart.length + 3;
    const sizes = [];

    if (!lacing) {
      sizes.push(bytes.length - pos);
    } else {
      if (pos >= bytes.length) return [];
      const frameCount = bytes[pos++] + 1;
      if (lacing === 1) { // Xiph
        for (let i = 0; i < frameCount - 1; i++) {
          let size = 0;
          while (pos < bytes.length && bytes[pos] === 255) {
            size += 255;
            pos++;
          }
          if (pos >= bytes.length) return [];
          size += bytes[pos++];
          sizes.push(size);
        }
      } else if (lacing === 3) { // EBML
        const first = readVint(bytes, pos, false);
        if (!first) return [];
        sizes.push(first.value);
        pos += first.length;
        for (let i = 1; i < frameCount - 1; i++) {
          const part = readVint(bytes, pos, false);
          if (!part) return [];
          const bias = Math.pow(2, 7 * part.length - 1) - 1;
          sizes.push(sizes[i - 1] + part.value - bias);
          pos += part.length;
        }
      } else if (lacing === 2) { // fixed
        const each = Math.floor((bytes.length - pos) / frameCount);
        for (let i = 0; i < frameCount - 1; i++) sizes.push(each);
      }
      const used = sizes.reduce((sum, size) => sum + size, 0);
      sizes.push(bytes.length - pos - used);
    }

    const blockTime = clusterTime + this.ticksToSeconds(signedTimecode);
    let frameDuration = track.defaultDuration
      ? track.defaultDuration / 1e9
      : 1536 / (track.sampleRate || 48000);
    if (blockDurationTicks && sizes.length) {
      frameDuration = this.ticksToSeconds(blockDurationTicks) / sizes.length;
    }
    if (!Number.isFinite(frameDuration) || frameDuration <= 0) {
      frameDuration = 1536 / 48000;
    }

    const frames = [];
    let dataPos = pos;
    for (let i = 0; i < sizes.length; i++) {
      const size = sizes[i];
      if (size < 0 || dataPos + size > bytes.length) break;
      frames.push({
        timestamp: blockTime + i * frameDuration,
        duration: frameDuration,
        data: bytes.slice(dataPos, dataPos + size),
        trackNumber: track.number
      });
      dataPos += size;
    }
    return frames;
  }

  async *frames(track, startTime = 0, options = {}) {
    await this.init();
    if (track.compression != null && track.compression !== 0) {
      throw assistError('track-compressed', 'Trek audio di file ini terkompresi dan belum bisa dibantu.');
    }
    const shouldStop = options.shouldStop || (() => false);
    const start = this.findStartCluster(startTime, track.number);
    let offset = start.offset;
    let guard = 0;

    while (offset != null && (this.segmentEnd == null || offset < this.segmentEnd)) {
      if (shouldStop()) return;
      if (++guard > 100000) throw assistError('mkv-parse', 'Struktur MKV file ini terlalu rumit untuk dibaca.');
      const element = await this.readHeader(offset, this.segmentEnd);
      if (!element) return;

      if (element.id !== ID.Cluster) {
        if (element.end == null || element.end <= offset) return;
        offset = element.end;
        continue;
      }

      let clusterTime = start.time || 0;
      let clusterEnd = element.end;
      let nextOffset = element.end;
      const queued = [];

      const demuxer = this;
      const parseClusterChildren = async function* () {
        let childOffset = element.dataStart;
        let childGuard = 0;
        while (clusterEnd == null || childOffset < clusterEnd) {
          if (shouldStop()) return;
          if (++childGuard > 500000) throw assistError('mkv-parse', 'Struktur MKV file ini terlalu rumit untuk dibaca.');
          const child = await demuxer.readHeader(childOffset, clusterEnd);
          if (!child) {
            nextOffset = clusterEnd;
            return;
          }
          if (element.unknownSize && TOP_LEVEL_IDS.has(child.id) &&
              child.id !== ID.SimpleBlock && child.id !== ID.BlockGroup &&
              child.id !== ID.Timestamp) {
            nextOffset = child.offset;
            clusterEnd = child.offset;
            return;
          }
          if (child.id === ID.Timestamp) {
            clusterTime = demuxer.ticksToSeconds(bytesToUint(await demuxer.readValue(child)));
          } else if (child.id === ID.SimpleBlock) {
            if (child.size > 8 * 1024 * 1024) {
              throw assistError('mkv-parse', 'Blok audio di file MKV ini terlalu besar untuk dibaca.');
            }
            // Intip nomor trek dulu: blok video/subtitle tidak perlu
            // dibaca badannya. Membaca semua blok utuh membuang
            // bandwidth dan waktu proses yang dibutuhkan pipa audio.
            if (await demuxer.blockTrackNumber(child) === track.number) {
              const bytes = await demuxer.readValue(child);
              queued.push(...demuxer.parseBlockFrames(bytes, clusterTime, track, 0));
            }
          } else if (child.id === ID.BlockGroup) {
            let blockElement = null;
            let blockDuration = 0;
            await demuxer.parseChildren(child.dataStart, child.end, async (part) => {
              if (part.id === ID.Block) blockElement = part;
              if (part.id === ID.BlockDuration) {
                blockDuration = bytesToUint(await demuxer.readValue(part));
              }
              return undefined;
            });
            if (blockElement &&
                await demuxer.blockTrackNumber(blockElement) === track.number) {
              const bytes = await demuxer.readValue(blockElement);
              queued.push(...demuxer.parseBlockFrames(bytes, clusterTime, track, blockDuration));
            }
          }
          if (child.end == null || child.end <= childOffset) {
            nextOffset = child.end;
            return;
          }
          childOffset = child.end;

          // Yield berkala supaya generator tidak menahan satu cluster
          // besar seluruhnya sebelum audio pertama keluar.
          while (queued.length) {
            const frame = queued.shift();
            if (frame.timestamp + frame.duration >= startTime - 0.05) {
              yield frame;
              if (shouldStop()) return;
            }
          }
        }
        nextOffset = clusterEnd;
      };

      yield* parseClusterChildren();
      if (shouldStop()) return;
      if (nextOffset == null || nextOffset <= offset) return;
      offset = nextOffset;
    }
  }
}

export function pcmEnergy(channelData) {
  if (!channelData || !channelData.length) return 0;
  let peak = 0;
  let sum = 0;
  let count = 0;
  for (const channel of channelData) {
    if (!channel) continue;
    // Sampel berkala saja: cukup untuk membedakan senyap dari bunyi.
    for (let i = 0; i < channel.length; i += 16) {
      const value = Math.abs(channel[i] || 0);
      if (value > peak) peak = value;
      sum += value * value;
      count++;
    }
  }
  return count ? Math.max(peak, Math.sqrt(sum / count)) : 0;
}

// Satu AudioContext bersama untuk seluruh aplikasi. Konteks yang
// dibuat async setelah probe selesai bisa tertahan kebijakan
// autoplay (suspended) dan tidak pernah bunyi; konteks yang
// dibuat/dibuka sinkron di gestur klik Putar/pilih server mulai
// dalam keadaan running dan dipakai ulang oleh bantuan audio.
let sharedAudioContext = null;

export function primeSharedAudioContext() {
  if (typeof window === 'undefined') return null;
  if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    try {
      sharedAudioContext = new AudioContextClass({ latencyHint: 'interactive' });
    } catch (e) {
      return null;
    }
  }
  if (sharedAudioContext.state === 'suspended') {
    // Buffer senyap satu sampel: membuka jalur keluaran di dalam
    // gestur yang sama, pola unlock Web Audio yang baku.
    try {
      const source = sharedAudioContext.createBufferSource();
      source.buffer = sharedAudioContext.createBuffer(
        1, 1, sharedAudioContext.sampleRate);
      source.connect(sharedAudioContext.destination);
      source.start(0);
    } catch (e) { /* abaikan */ }
    const resumed = sharedAudioContext.resume();
    if (resumed && resumed.catch) resumed.catch(() => {});
  }
  return sharedAudioContext;
}

export function getSharedAudioContext() {
  return sharedAudioContext && sharedAudioContext.state !== 'closed'
    ? sharedAudioContext
    : null;
}

export class AudioAssist {
  constructor(options) {
    this.video = options.video;
    this.url = options.url;
    this.prefs = options.prefs || ['original'];
    this.onStatus = options.onStatus || (() => {});
    this.onError = options.onError || (() => {});
    this.proxyUrl = options.proxyUrl;
    this.proxyHeaders = sanitizeProxyHeaders(options.proxyHeaders);
    this.failure = null;
    this.state = 'idle';
    this.generation = 0;
    this.reader = null;
    this.demuxer = null;
    this.track = null;
    this.decoder = null;
    this.decoderFactory = null;
    this.audioContext = options.audioContext || null;
    this.ownsAudioContext = false;
    this.gain = null;
    this.analyser = null;
    this.analyserData = null;
    this.lastPcmEnergy = 0;
    this.silentChecks = 0;
    this.silentResyncDone = false;
    this.silentReported = false;
    this.lastResyncAt = 0;
    this.lastStarvedResyncAt = 0;
    this.autoPausedForRefill = false;
    this.refillTimer = null;
    this.contextStateHandler = null;
    this.sources = new Set();
    this.anchorMedia = null;
    this.anchorContext = null;
    this.scheduledUntil = 0;
    this.volume = 1;
    this.muted = false;
    this.driftTimer = null;
    this.seekTimer = null;
    this.watchdogTimer = null;
    this.bound = null;
    this.unlockHandler = null;
    this.failed = false;
    this.disabled = false;
    this.destroyed = false;
  }

  setStatus(state, detail) {
    this.state = state;
    this.onStatus(state, detail || {});
  }

  async start() {
    if (this.destroyed || this.disabled || this.state === 'loading' || this.state === 'active') return;
    this.setStatus('loading');
    try {
      // Probe header MKV cukup potongan kecil: permintaan pertama
      // tidak perlu mengunduh 1-2 MiB hanya untuk membaca metadata,
      // dan potongan kecil lebih ringan untuk proxy serverless.
      this.reader = new HttpRangeReader(this.url, {
        proxyUrl: this.proxyUrl,
        proxyHeaders: this.proxyHeaders,
        chunkSize: 256 * 1024,
        maxChunks: 16,
        prefetchCount: 4
      });
      this.demuxer = new MatroskaDemuxer(this.reader);
      await this.demuxer.init();
      // Probe terbukti jalan: potongan 512 KiB untuk putaran normal.
      // Lebih kecil dari 1 MiB supaya potongan pertama yang berisi
      // audio tiba lebih cepat, dan prefetch paralel menutup
      // kebutuhan throughput-nya.
      this.reader.setChunkSize(512 * 1024);
      this.track = chooseAudioTrack(this.demuxer.tracks, this.prefs);
      if (!this.track) {
        // Isi file penentu akhir: Atmos berinti EAC3/DTS sampai di
        // sini sebagai A_EAC3/A_DTS dan dibantu; yang tersisa hanya
        // TrueHD (atau codec lain) gagal spesifik supaya toast di
        // player bisa menyebut codec-nya dengan benar.
        throw unsupportedAudioError(this.demuxer.tracks);
      }
      let module;
      try {
        module = this.track.codec === 'A_DTS'
          ? await import('./vendor/decode-dts/decode-dts.js?v=20261224-31')
          : await import('./vendor/decode-eac3/decode-eac3.js?v=20261224-31');
      } catch (error) {
        throw assistError('decoder-load',
          'Dekoder audio gagal dimuat di browser ini.', { cause: error });
      }
      this.decoderFactory = module.decoder;
      // Pakai konteks bersama yang dibuka di gestur klik bila ada;
      // konteks baru yang dibuat async di sini rawan tertahan
      // kebijakan autoplay dan aktif tapi bisu.
      if (!this.audioContext || this.audioContext.state === 'closed') {
        this.audioContext = getSharedAudioContext();
      }
      if (!this.audioContext) {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) throw assistError('webaudio-unavailable', 'Web Audio API tidak tersedia di browser ini.');
        this.audioContext = new AudioContextClass({ latencyHint: 'interactive' });
        this.ownsAudioContext = true;
      }
      this.gain = this.audioContext.createGain();
      this.gain.gain.value = this.muted ? 0 : this.volume;
      // Analyser di jalur keluaran untuk deteksi senyap: bantuan
      // aktif + konteks running + PCM berenergi tapi level keluaran
      // nol berarti jalur keluarannya yang bermasalah.
      // destGain memisahkan keluaran speaker dari tap PiP: saat PiP,
      // speaker halaman dibisukan dan suara hanya keluar dari
      // jendela PiP, tanpa mematikan tap-nya.
      this.destGain = this.audioContext.createGain();
      this.destGain.connect(this.audioContext.destination);
      if (this.audioContext.createAnalyser) {
        this.analyser = this.audioContext.createAnalyser();
        this.analyser.fftSize = 2048;
        this.analyserData = new Float32Array(this.analyser.fftSize);
        this.gain.connect(this.analyser);
        this.analyser.connect(this.destGain);
      } else {
        this.gain.connect(this.destGain);
      }
      this.bindContextState();
      this.bindVideoEvents();
      this.bindUnlock();
      this.video.muted = true;
      this.setStatus('active', {
        track: this.track,
        contextState: this.audioContext.state
      });
      this.startDriftWatch();
      this.startWatchdog();
      this.resync(this.video.currentTime || 0, 'start');
      if (!this.video.paused) {
        // Jangan await: resume tanpa gestur bisa menggantung.
        this.unlock();
      }
    } catch (error) {
      this.fail(error);
    }
  }

  bindContextState() {
    if (!this.audioContext || this.contextStateHandler) return;
    this.contextStateHandler = () => {
      if (this.state !== 'active') return;
      this.onStatus('active', {
        track: this.track,
        contextState: this.audioContext.state
      });
      if (this.audioContext.state === 'running') this.checkDrift(true);
    };
    if (this.audioContext.addEventListener) {
      this.audioContext.addEventListener('statechange', this.contextStateHandler);
    }
  }

  unbindContextState() {
    if (this.audioContext && this.contextStateHandler &&
        this.audioContext.removeEventListener) {
      this.audioContext.removeEventListener(
        'statechange', this.contextStateHandler);
    }
    this.contextStateHandler = null;
  }

  // Buka konteks dari gestur pengguna (ketukan player/pill/tombol
  // play). Dipanggil app pada setiap ketukan, bukan hanya saat
  // konteks terlihat suspended, supaya keadaan tertahan selalu
  // punya jalan keluar yang terlihat pemilik.
  // Tap audio bantuan untuk PiP canvas: suara Inggris hasil dekode
  // ikut ke jendela PiP. Speaker halaman dibisukan lewat
  // setSpeakerMuted selama PiP supaya tidak dobel.
  mediaStream() {
    if (!this.audioContext || !this.gain) return null;
    if (!this.pipDestination) {
      this.pipDestination = this.audioContext.createMediaStreamDestination();
      (this.analyser || this.gain).connect(this.pipDestination);
    }
    return this.pipDestination.stream;
  }

  setSpeakerMuted(muted) {
    if (this.destGain) this.destGain.gain.value = muted ? 0 : 1;
  }

  unlock() {
    if (!this.audioContext || this.destroyed || this.disabled) return;
    if (this.gain) {
      this.gain.gain.value = this.muted ? 0 : this.volume;
    }
    if (this.audioContext.state === 'suspended') {
      try {
        const source = this.audioContext.createBufferSource();
        source.buffer = this.audioContext.createBuffer(
          1, 1, this.audioContext.sampleRate);
        source.connect(this.audioContext.destination);
        source.start(0);
      } catch (e) { /* abaikan */ }
      const resumed = this.audioContext.resume();
      if (resumed && resumed.then) {
        resumed.then(() => {
          this.silentChecks = 0;
          this.checkDrift(true);
        }).catch(() => {});
      }
    }
  }

  bindUnlock() {
    if (this.unlockHandler || typeof document === 'undefined') return;
    this.unlockHandler = () => {
      if (!this.video.paused && !this.video.ended) this.unlock();
    };
    document.addEventListener('pointerdown', this.unlockHandler, true);
    document.addEventListener('keydown', this.unlockHandler, true);
  }

  unbindUnlock() {
    if (!this.unlockHandler || typeof document === 'undefined') return;
    document.removeEventListener('pointerdown', this.unlockHandler, true);
    document.removeEventListener('keydown', this.unlockHandler, true);
    this.unlockHandler = null;
  }

  startWatchdog() {
    clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => {
      if (this.destroyed || this.disabled || this.failed) return;
      if (!this.scheduledUntil && !this.video.paused && !this.video.ended &&
          this.video.currentTime > 2) {
        this.fail(assistError('no-sound-timeout',
          'Audio dibantu tidak menghasilkan suara dalam 30 detik.'));
      }
    }, 30000);
  }

  bindVideoEvents() {
    if (this.bound) return;
    const assist = this;
    this.bound = {
      play() {
        // Pemilik menekan play saat isi ulang otomatis: hormati,
        // batalkan isi ulang dan jangan jeda lagi untuk episode ini.
        if (assist.autoPausedForRefill) assist.endRefill(false);
        assist.unlock();
        assist.checkDrift(true);
      },
      pause() {
        if (assist.audioContext && assist.audioContext.state === 'running') {
          assist.audioContext.suspend().catch(() => {});
        }
      },
      waiting() {
        if (assist.audioContext && assist.audioContext.state === 'running') {
          assist.audioContext.suspend().catch(() => {});
        }
      },
      playing() {
        if (!assist.video.paused) assist.unlock();
        assist.checkDrift(true);
      },
      seeking() {
        clearTimeout(assist.seekTimer);
        assist.seekTimer = setTimeout(() => {
          assist.resync(assist.video.currentTime || 0, 'seek');
        }, 120);
      },
      ratechange() {
        assist.resync(assist.video.currentTime || 0, 'ratechange');
      },
      ended() {
        assist.stopSources();
        if (assist.audioContext && assist.audioContext.state === 'running') {
          assist.audioContext.suspend().catch(() => {});
        }
      }
    };
    for (const [event, handler] of Object.entries(this.bound)) {
      this.video.addEventListener(event, handler);
    }
  }

  unbindVideoEvents() {
    if (!this.bound) return;
    for (const [event, handler] of Object.entries(this.bound)) {
      this.video.removeEventListener(event, handler);
    }
    this.bound = null;
  }

  setVolume(volume, muted) {
    this.volume = Math.max(0, Math.min(1, Number(volume) || 0));
    this.muted = !!muted;
    if (this.gain && this.audioContext) {
      const target = this.muted ? 0 : this.volume;
      // Nilai langsung dulu supaya gain tidak pernah tertinggal nol
      // oleh ramp yang dijadwalkan saat konteks tertahan, lalu ramp
      // halus untuk perubahan berikutnya.
      this.gain.gain.value = target;
      if (this.gain.gain.setTargetAtTime) {
        this.gain.gain.setTargetAtTime(
          target, this.audioContext.currentTime, 0.015);
      }
    }
  }

  outputLevel() {
    if (!this.analyser || !this.analyserData) return null;
    if (this.analyser.getFloatTimeDomainData) {
      this.analyser.getFloatTimeDomainData(this.analyserData);
    } else if (this.analyser.getByteTimeDomainData) {
      const bytes = new Uint8Array(this.analyser.fftSize);
      this.analyser.getByteTimeDomainData(bytes);
      for (let i = 0; i < bytes.length; i++) {
        this.analyserData[i] = (bytes[i] - 128) / 128;
      }
    } else {
      return null;
    }
    let peak = 0;
    for (let i = 0; i < this.analyserData.length; i += 8) {
      const value = Math.abs(this.analyserData[i] || 0);
      if (value > peak) peak = value;
    }
    return peak;
  }

  startDriftWatch() {
    clearInterval(this.driftTimer);
    this.driftTimer = setInterval(() => this.checkDrift(false), 500);
  }

  checkDrift(force) {
    if (this.state !== 'active' || !this.audioContext) return;
    if (this.autoPausedForRefill) {
      this.checkRefill();
      return;
    }
    if (this.video.paused || this.video.ended) return;
    const videoNow = this.video.currentTime || 0;
    if (this.audioContext.state !== 'running') {
      // Aktif tapi tertahan autoplay: pill harus bilang begitu,
      // bukan diam bisu. Ketukan berikutnya membuka konteks.
      this.onStatus('active', {
        track: this.track,
        contextState: this.audioContext.state,
        needsUnlock: true
      });
      return;
    }

    // Kelaparan buffer: tidak ada audio terjadwal di depan posisi
    // putar. Inilah pola "bunyi setelah seek lalu hilang": pasokan
    // unduhan kalah cepat, frame terlambat dibuang, dan jam anchor
    // tetap terlihat sinkron sehingga tidak ada pemulihan.
    // Resync lembut melompat ke posisi sekarang lewat Cues tanpa
    // membatalkan unduhan potongan yang sedang jalan.
    const starved = this.scheduledUntil < videoNow + 0.4;
    if (starved) {
      const nowMs = Date.now();
      if (nowMs - this.lastStarvedResyncAt < 4000 &&
          nowMs - this.lastResyncAt < 4000) return;
      this.lastStarvedResyncAt = nowMs;
      this.starvedCount = (nowMs - (this.starvedWindowStart || 0) < 30000)
        ? (this.starvedCount || 0) + 1
        : 1;
      this.starvedWindowStart = this.starvedCount === 1
        ? nowMs
        : this.starvedWindowStart;
      if (this.starvedCount >= 3) {
        // Kelaparan berulang: pasokan memang di bawah realtime.
        // Jeda video sebentar untuk isi ulang buffer beberapa
        // detik di depan, dengan indikator, daripada senyap.
        this.beginRefill();
        return;
      }
      this.resync(videoNow, 'underrun');
      return;
    }
    this.checkSilentOutput(videoNow);

    if (this.anchorContext == null) return;
    const rate = this.video.playbackRate || 1;
    const audioPosition = this.anchorMedia +
      (this.audioContext.currentTime - this.anchorContext) * rate;
    const drift = audioPosition - videoNow;
    if (syncDecision(drift, force ? 0.3 : 0.22) !== 'resync') return;
    if (Math.abs(drift) <= 1.5 && this.scheduledUntil > videoNow + 1) {
      // Drift kecil dengan buffer sehat di depan: cukup geser
      // anchor untuk frame berikutnya. Flush penuh + batal unduhan
      // berulang justru membuat pipa kelaparan dan senyap.
      this.anchorMedia -= drift;
      return;
    }
    if (!force && Date.now() - this.lastResyncAt < 3000) return;
    this.resync(videoNow, 'drift');
  }

  checkSilentOutput(videoNow) {
    if (this.muted || this.volume <= 0) return;
    if (this.scheduledUntil < videoNow + 0.5) return;
    if (this.lastPcmEnergy <= 0.001) return;
    const level = this.outputLevel();
    if (level == null) return;
    if (level >= 0.0005) {
      this.silentChecks = 0;
      if (this.silentReported) {
        this.silentReported = false;
        this.silentResyncDone = false;
        this.onStatus('active', {
          track: this.track,
          contextState: this.audioContext.state
        });
      }
      return;
    }
    // PCM hasil dekode berenergi dan buffer terjadwal, tapi level
    // keluaran nol berkelanjutan: jalur keluarannya yang senyap.
    if (++this.silentChecks < 6) return;
    this.silentChecks = 0;
    if (!this.silentResyncDone) {
      this.silentResyncDone = true;
      this.unlock();
      this.resync(videoNow, 'silent-output');
    } else if (!this.silentReported) {
      this.silentReported = true;
      this.onStatus('active', {
        track: this.track,
        contextState: this.audioContext.state,
        silent: true
      });
    }
  }

  beginRefill() {
    if (this.autoPausedForRefill || this.video.paused) return;
    this.autoPausedForRefill = true;
    this.refillStartedAt = Date.now();
    this.onStatus('active', {
      track: this.track,
      contextState: this.audioContext.state,
      refilling: true
    });
    // Konteks ikut tertahan lewat handler pause, jadi buffer yang
    // dijadwalkan selama isi ulang tidak bunyi mendahului video.
    try { this.video.pause(); } catch (e) { /* abaikan */ }
    this.resync(this.video.currentTime || 0, 'refill');
  }

  checkRefill() {
    const videoNow = this.video.currentTime || 0;
    const filled = this.scheduledUntil >= videoNow + 4;
    const timedOut = Date.now() - (this.refillStartedAt || 0) > 8000;
    if (!filled && !timedOut) return;
    this.endRefill(true);
  }

  endRefill(resume) {
    if (!this.autoPausedForRefill) return;
    this.autoPausedForRefill = false;
    this.starvedCount = 0;
    this.onStatus('active', {
      track: this.track,
      contextState: this.audioContext ? this.audioContext.state : ''
    });
    if (resume && this.video.paused && !this.video.ended) {
      const played = this.video.play();
      if (played && played.catch) played.catch(() => {});
      this.unlock();
    }
  }

  stopSources() {
    for (const source of this.sources) {
      try { source.onended = null; source.stop(); } catch (e) { /* sudah berhenti */ }
      try { source.disconnect(); } catch (e) { /* abaikan */ }
    }
    this.sources.clear();
    this.anchorMedia = null;
    this.anchorContext = null;
    this.scheduledUntil = 0;
  }

  resync(startTime, reason) {
    if (this.destroyed || this.disabled || this.failed || !this.demuxer || !this.track) return;
    const generation = ++this.generation;
    this.lastResyncAt = Date.now();
    this.stopSources();
    // Hanya seek/kecepatan yang membatalkan unduhan potongan:
    // resync drift/underrun/senyap memakai potongan yang sama,
    // membatalkannya membuang bandwidth dan memperparah kelaparan.
    if (this.reader && (reason === 'seek' || reason === 'ratechange')) {
      this.reader.abortPending();
    }
    this.pump(generation, Math.max(0, startTime || 0), reason).catch((error) => {
      if (generation === this.generation && !this.destroyed && !this.disabled) {
        this.fail(error);
      }
    });
  }

  async resetDecoder() {
    if (this.decoder) {
      try { this.decoder.free(); } catch (e) { /* abaikan */ }
      this.decoder = null;
    }
    this.decoder = await this.decoderFactory();
  }

  async pump(generation, startTime) {
    await this.resetDecoder();
    if (generation !== this.generation) return;
    const iterator = this.demuxer.frames(this.track, startTime, {
      shouldStop: () => generation !== this.generation || this.destroyed || this.disabled
    });
    let scheduledAny = false;

    for await (const frame of iterator) {
      if (generation !== this.generation) return;

      // Lewati frame yang sudah lewat jauh dari posisi putar,
      // SEBELUM dekode, dan selalu (bukan hanya sebelum frame
      // pertama terjadwal). Pola lama: sekali pump tertinggal
      // pasokan, frame terlambat terus didekode lalu dibuang di
      // penjadwalan, pump tidak pernah mengejar, senyap permanen
      // padahal pill aktif. Frame AC3/EAC3/DTS berdiri sendiri,
      // melewati dekodenya aman. Saat jeda/isi ulang frame tidak
      // dilewati: itu justru buffer yang sedang diisi.
      if (!this.video.paused && !this.autoPausedForRefill &&
          frame.timestamp + frame.duration < this.video.currentTime - 0.35) {
        continue;
      }

      // Dekode mendahului posisi putar sampai ~12 detik, termasuk
      // saat jeda/isi ulang, tapi tidak tanpa batas.
      while (generation === this.generation &&
             this.scheduledUntil > this.video.currentTime + 12) {
        await sleep(250);
      }
      if (generation !== this.generation) return;

      let decoded;
      try {
        decoded = this.decoder.decode(frame.data);
      } catch (error) {
        throw assistError('decode-failed',
          'Dekoder gagal membaca trek audio file ini.', { cause: error });
      }
      if (!decoded || !decoded.channelData || !decoded.channelData.length ||
          !decoded.channelData[0].length) {
        continue;
      }
      const energy = pcmEnergy(decoded.channelData);
      if (energy > 0) this.lastPcmEnergy = energy;
      if (this.schedule(decoded, frame)) scheduledAny = true;
    }

    if (generation === this.generation && !scheduledAny &&
        !this.video.ended && this.video.currentTime > 1) {
      throw assistError('no-audio-frames', 'Audio yang dibantu tidak ditemukan pada posisi ini.');
    }
  }

  schedule(decoded, frame) {
    if (!this.audioContext || !this.gain) return false;
    const [left, right] = downmixToStereo(decoded.channelData);
    if (!left.length) return false;
    const sampleRate = decoded.sampleRate || this.track.sampleRate || 48000;
    const duration = left.length / sampleRate;
    const rate = this.video.playbackRate || 1;
    const now = this.audioContext.currentTime;

    let startAt;
    let offsetSeconds = 0;
    if (this.anchorContext == null) {
      const videoNow = this.video.currentTime || 0;
      if (frame.timestamp >= videoNow) {
        startAt = now + 0.15 + (frame.timestamp - videoNow) / rate;
        this.anchorMedia = frame.timestamp;
        this.anchorContext = startAt;
      } else {
        offsetSeconds = videoNow - frame.timestamp;
        if (offsetSeconds >= duration) return false;
        startAt = now + 0.08;
        this.anchorMedia = videoNow;
        this.anchorContext = startAt;
      }
    } else {
      startAt = this.anchorContext + (frame.timestamp - this.anchorMedia) / rate;
      if (startAt < now + 0.02) {
        offsetSeconds = (now + 0.02 - startAt) * rate;
        if (offsetSeconds >= duration) return false;
        startAt = now + 0.02;
        // Re-anchor ke frame yang dipotong ini. Tanpa ini anchor
        // basi membuat semua frame berikutnya ikut terlambat dan
        // dibuang satu-satu: bunyi sebentar lalu senyap permanen.
        this.anchorMedia = frame.timestamp + offsetSeconds;
        this.anchorContext = startAt;
      } else if (startAt > now + 30) {
        // Anchor tertinggal jauh di masa depan (konteks tertahan
        // lama/seek): sejajarkan ulang ke posisi video sekarang.
        const videoNow = this.video.currentTime || 0;
        startAt = now + 0.15 + Math.max(0, frame.timestamp - videoNow) / rate;
        this.anchorMedia = frame.timestamp;
        this.anchorContext = startAt;
      }
    }

    const buffer = this.audioContext.createBuffer(2, left.length, sampleRate);
    buffer.copyToChannel(left, 0);
    buffer.copyToChannel(right, 1);
    const source = this.audioContext.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = rate;
    source.connect(this.gain);
    source.onended = () => {
      this.sources.delete(source);
      try { source.disconnect(); } catch (e) { /* abaikan */ }
    };
    this.sources.add(source);
    source.start(startAt, offsetSeconds);
    this.scheduledUntil = Math.max(
      this.scheduledUntil,
      frame.timestamp + duration
    );
    return true;
  }

  disable() {
    if (this.destroyed) return;
    this.disabled = true;
    this.generation++;
    clearInterval(this.driftTimer);
    clearTimeout(this.seekTimer);
    clearTimeout(this.watchdogTimer);
    this.stopSources();
    this.unbindVideoEvents();
    this.unbindUnlock();
    this.unbindContextState();
    if (this.reader) this.reader.abortPending();
    if (this.audioContext && this.audioContext.state === 'running') {
      this.audioContext.suspend().catch(() => {});
    }
    this.endRefill(true);
    this.video.muted = this.muted;
    this.setStatus('off');
  }

  fail(error) {
    if (this.destroyed || this.disabled || this.failed) return;
    this.failed = true;
    this.failure = error || null;
    this.generation++;
    clearInterval(this.driftTimer);
    clearTimeout(this.seekTimer);
    clearTimeout(this.watchdogTimer);
    this.stopSources();
    this.unbindVideoEvents();
    this.unbindUnlock();
    this.unbindContextState();
    if (this.reader) this.reader.abortPending();
    if (this.audioContext && this.audioContext.state === 'running') {
      this.audioContext.suspend().catch(() => {});
    }
    this.endRefill(true);
    this.video.muted = this.muted;
    this.setStatus('failed', { error });
    this.onError(error);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.generation++;
    clearInterval(this.driftTimer);
    clearTimeout(this.seekTimer);
    clearTimeout(this.watchdogTimer);
    this.stopSources();
    this.unbindVideoEvents();
    this.unbindUnlock();
    this.unbindContextState();
    this.autoPausedForRefill = false;
    if (this.decoder) {
      try { this.decoder.free(); } catch (e) { /* abaikan */ }
      this.decoder = null;
    }
    if (this.reader) this.reader.destroy();
    if (this.gain) {
      try { this.gain.disconnect(); } catch (e) { /* abaikan */ }
      this.gain = null;
    }
    if (this.analyser) {
      try { this.analyser.disconnect(); } catch (e) { /* abaikan */ }
      this.analyser = null;
    }
    if (this.audioContext) {
      // Konteks bersama tidak ditutup: dipakai ulang putaran
      // berikutnya dan sudah terbuka oleh gestur pemilik.
      if (this.ownsAudioContext) {
        this.audioContext.close().catch(() => {});
      } else if (this.audioContext.state === 'running') {
        this.audioContext.suspend().catch(() => {});
      }
      this.audioContext = null;
    }
  }
}
