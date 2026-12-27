/* Joyplay — shell media kosong ala Stremio.
   Semua isi datang dari add-on yang dipasang user (protokol add-on Stremio).
   Profil dilindungi cookie sesi server; daftar add-on per profil hanya di localStorage. */
(function () {
  'use strict';

  var LS_ADDONS = 'kosongan.addons.v1';
  var LS_SEEDED = 'kosongan.seeded.v1';
  var LS_SEEDED_SUBS = 'kosongan.seeded.subs.v1';
  var LS_PROFILE_MIGRATED = 'kosongan.profileMigration.v1';
  var DEFAULT_ADDON_URL = 'https://v3-cinemeta.strem.io/manifest.json';
  var DEFAULT_SUBS_URL = 'https://opensubtitles-v3.strem.io/manifest.json';

  var app = document.getElementById('app');
  var renderSeq = 0;
  /* Kartu yang sudah pernah tampil per konteks tampilan, supaya animasi
     masuk poster tidak berulang saat kembali/rerender data yang sama. */
  var posterEntranceSeen = Object.create(null);
  var playerState = null;
  var serverPickerState = null;
  var activeDetailPlayRefresh = null;
  var cleanupView = null;
  var streamRegistry = {};
  var streamCounter = 0;
  var currentUsername = null;
  var profileOpen = true;
  var appReady = false;
  var addons = [];
  var activeAddonKey = LS_ADDONS;
  var activeSeededKey = LS_SEEDED;
  var activeSeededSubsKey = LS_SEEDED_SUBS;

  /* Satu AudioContext bersama, dibuat/dibuka sinkron di gestur
     ketukan pertama (klik Putar/pilih server termasuk). Konteks
     yang dibuat async setelah probe bantuan audio selesai rawan
     tertahan kebijakan autoplay: bantuan aktif tapi bisu. */
  var sharedAudioContext = null;
  function primeSharedAudioContext() {
    if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
      var AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return null;
      try {
        sharedAudioContext = new AudioContextClass({ latencyHint: 'interactive' });
      } catch (e) {
        return null;
      }
    }
    if (sharedAudioContext.state === 'suspended') {
      try {
        var source = sharedAudioContext.createBufferSource();
        source.buffer = sharedAudioContext.createBuffer(
          1, 1, sharedAudioContext.sampleRate);
        source.connect(sharedAudioContext.destination);
        source.start(0);
      } catch (e) { /* abaikan */ }
      var resumed = sharedAudioContext.resume();
      if (resumed && resumed.catch) resumed.catch(function () {});
    }
    return sharedAudioContext;
  }
  document.addEventListener('pointerdown', primeSharedAudioContext, true);
  document.addEventListener('keydown', primeSharedAudioContext, true);

  /* ---------------- Util ---------------- */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function typeLabel(type) {
    if (type === 'movie') return 'Film';
    if (type === 'series') return 'Series';
    if (type === 'channel') return 'Channel';
    if (type === 'tv') return 'TV';
    return type || '';
  }

  var toastTimer = null;
  function toast(message, durationMs) {
    var el = document.getElementById('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); },
      durationMs || 3200);
  }

  /* ---------------- URL manifest & base ---------------- */

  function normalizeManifestUrl(input) {
    var raw = String(input || '').trim();
    if (!raw) return null;
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    var url;
    try { url = new URL(raw); } catch (e) { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    if (!/\.json$/i.test(url.pathname)) {
      url.pathname = url.pathname.replace(/\/+$/, '') + '/manifest.json';
    }
    return url.toString();
  }

  function baseOf(manifestUrl) {
    var url = new URL(manifestUrl);
    var path = url.pathname;
    if (/\/manifest\.json$/i.test(path)) {
      path = path.replace(/\/manifest\.json$/i, '');
    } else {
      path = path.replace(/\/[^/]*$/, '');
    }
    return url.origin + path;
  }

  /* ---------------- Manifest & kemampuan add-on ---------------- */

  function validateManifest(m) {
    return !!m && typeof m === 'object' &&
      typeof m.id === 'string' && typeof m.name === 'string' &&
      Array.isArray(m.resources);
  }

  function resourcesOf(manifest) {
    if (!manifest || !Array.isArray(manifest.resources)) return [];
    return manifest.resources.map(function (r) {
      if (typeof r === 'string') {
        return { name: r, types: manifest.types || [], idPrefixes: manifest.idPrefixes || null };
      }
      return {
        name: r.name,
        types: r.types || manifest.types || [],
        idPrefixes: r.idPrefixes || manifest.idPrefixes || null
      };
    });
  }

  function supports(addon, resource, type, id) {
    if (!addon.manifest || addon.disabled) return false;
    return resourcesOf(addon.manifest).some(function (r) {
      if (r.name !== resource) return false;
      if (type && r.types && r.types.length && r.types.indexOf(type) === -1) return false;
      // JANGAN difilter sama sekali: idPrefixes tidak mengeluarkan
      // add-on (katalog tmdb: tetap menanyakan add-on ber-prefix tt
      // dengan varian id IMDb, lihat candidateVideoIds).
      return true;
    });
  }


  // Semua add-on aktif ditanya, termasuk manifest gagal/belum termuat:
  // endpoint stream/subtitles ditanya langsung. Hanya yang terbukti
  // katalog/meta saja yang dilewati.
  function streamProviders(resource, type, id) {
    return addons.filter(function (a) {
      if (a.disabled) return false;
      if (!a.manifest) return true;
      var res = resourcesOf(a.manifest);
      if (res.some(function (r) { return r.name === resource; })) {
        return supports(a, resource, type, id);
      }
      return false;
    });
  }
  function addonName(a) {
    if (a.manifest && a.manifest.name) return a.manifest.name;
    try { return new URL(a.manifestUrl).hostname; } catch (e) { return 'Add-on'; }
  }

  /* Varian id untuk add-on stream/subtitle: katalog AIOMetadata
     memakai id tmdb:, add-on stream/subtitle mengharapkan tt...
     Tanpa konversi mereka tersaring/menjawab sedikit (S0E0). */
  var imdbIdCache = {};
  // Sistem Nuvio: id IMDb dicari di seluruh meta (links, ids,
  // defaultVideoId, id video), bukan cuma field imdb_id.
  function imdbIdOfMeta(meta) {
    if (!meta) return null;
    function scan(v, depth) {
      if (v == null || depth > 6) return null;
      if (typeof v === 'string') {
        var m = /tt\d{5,}/.exec(v);
        return m ? m[0] : null;
      }
      if (Array.isArray(v)) {
        for (var i = 0; i < v.length; i++) {
          var r = scan(v[i], depth + 1);
          if (r) return r;
        }
        return null;
      }
      if (typeof v === 'object') {
        var keys = Object.keys(v);
        for (var a = 0; a < keys.length; a++) {
          var ka = keys[a].toLowerCase();
          if (ka.indexOf('imdb') !== -1 || ka === 'defaultvideoid') {
            var ra = scan(v[keys[a]], depth + 1);
            if (ra) return ra;
          }
        }
        var nest = ['links', 'ids', 'videos', 'app_extras',
          'behaviorhints', 'extras', 'externalids', 'external_ids'];
        for (var b = 0; b < keys.length; b++) {
          if (nest.indexOf(keys[b].toLowerCase()) !== -1) {
            var rb = scan(v[keys[b]], depth + 1);
            if (rb) return rb;
          }
        }
      }
      return null;
    }
    if (meta.id && String(meta.id).indexOf('tt') === 0) {
      return String(meta.id).split(':')[0];
    }
    return scan(meta, 0);
  }
  function normalizeRootId(id) {
    var parts = String(id || '').split(':');
    if (parts[0].indexOf('tt') === 0) return parts[0];
    if (parts.length >= 3 &&
        /^\d+$/.test(parts[parts.length - 1]) &&
        /^\d+$/.test(parts[parts.length - 2])) {
      return parts.slice(0, -2).join(':');
    }
    return String(id || '');
  }
  async function resolveImdbId(type, videoId, meta) {
    if (String(videoId).indexOf('tt') === 0) return String(videoId).split(':')[0];
    var fromMeta = imdbIdOfMeta(meta);
    if (fromMeta) return fromMeta;
    var metaId = normalizeRootId((meta && meta.id) || videoId);
    if (imdbIdCache[metaId]) return imdbIdCache[metaId];
    var found = null;
    var providers = addons.filter(function (a) { return supports(a, 'meta', type, metaId); });
    for (var i = 0; i < providers.length && !found; i++) {
      try {
        var data = await fetchJSON(baseOf(providers[i].manifestUrl) +
          '/meta/' + type + '/' + encodeURIComponent(metaId).replace(/%3A/g, ':') + '.json');
        found = imdbIdOfMeta(data && data.meta);
      } catch (e) { /* coba add-on berikutnya */ }
    }
    if (found) imdbIdCache[metaId] = found; // gagal tidak di-cache
    return found;
  }
  async function candidateVideoIds(type, videoId, meta, episode) {
    // Hanya id IMDb bila ada (sistem Nuvio); id asli cadangan saja.
    var imdb = await resolveImdbId(type, videoId, meta);
    var parts = String(videoId).split(':');
    var season = episode && episode.season != null ? episode.season
      : Number(parts[parts.length - 2]);
    var ep = episode && episode.episode != null ? episode.episode
      : Number(parts[parts.length - 1]);
    var ids = [];
    function addId(x) { if (x && ids.indexOf(x) === -1) ids.push(x); }
    if (imdb) addId((type === 'series' && season > 0 && ep > 0)
      ? imdb + ':' + season + ':' + ep : imdb);
    addId(videoId);
    if (type === 'series' && season > 0 && ep > 0) {
      addId(normalizeRootId(videoId) + ':' + season + ':' + ep);
    }
    return ids;
  }
  async function fetchAllIds(addon, resource, type, ids) {
    var out = [];
    await Promise.all(ids.map(function (id) {
      return fetchJSON(baseOf(addon.manifestUrl) + '/' + resource + '/' +
        type + '/' + encodeURIComponent(id).replace(/%3A/g, ':') + '.json')
        .then(function (data) {
          ((data && data[resource]) || []).forEach(function (item) { out.push(item); });
        }).catch(function () { /* varian ini kosong/gagal */ });
    }));
    return out;
  }

  /* ---------------- Storage per profil + sinkron akun ---------------- */

  var syncStatus = 'local'; // local | syncing | synced
  var syncTimer = null;
  var syncPending = false;
  var syncChain = Promise.resolve();

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function storageSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* abaikan */ }
  }

  function parseAddonList(raw) {
    var list = [];
    try { list = raw ? JSON.parse(raw) : []; } catch (e) { list = []; }
    if (!Array.isArray(list)) return [];
    var seen = {};
    return list.filter(function (addon) {
      if (!addon || typeof addon.manifestUrl !== 'string' || !addon.manifestUrl) return false;
      if (seen[addon.manifestUrl]) return false;
      seen[addon.manifestUrl] = true;
      if (!addon.manifest || typeof addon.manifest !== 'object') addon.manifest = null;
      return true;
    });
  }

  function configureProfileStorage(username) {
    if (!username) {
      activeUserDataKey = LS_USERDATA;
      activeAddonKey = LS_ADDONS;
      activeSeededKey = LS_SEEDED;
      activeSeededSubsKey = LS_SEEDED_SUBS;
      return;
    }

    activeUserDataKey = LS_USERDATA + '.' + username;
    activeAddonKey = LS_ADDONS + '.' + username;
    activeSeededKey = LS_SEEDED + '.' + username;
    activeSeededSubsKey = LS_SEEDED_SUBS + '.' + username;

    // Daftar dan flag era sebelum profil hanya dimigrasikan ke profil pertama
    // yang login di browser ini. Kunci lama sengaja tidak dihapus.
    if (!storageGet(LS_PROFILE_MIGRATED)) {
      if (storageGet(activeAddonKey) === null) {
        var legacyAddons = storageGet(LS_ADDONS);
        if (legacyAddons !== null && legacyAddons !== '') {
          storageSet(activeAddonKey, legacyAddons);
        }
      }
      if (storageGet(activeSeededKey) === null && storageGet(LS_SEEDED) !== null) {
        storageSet(activeSeededKey, storageGet(LS_SEEDED));
      }
      if (storageGet(activeSeededSubsKey) === null && storageGet(LS_SEEDED_SUBS) !== null) {
        storageSet(activeSeededSubsKey, storageGet(LS_SEEDED_SUBS));
      }
      storageSet(LS_PROFILE_MIGRATED, username);
    }
  }

  function readLocalAddons() {
    return parseAddonList(storageGet(activeAddonKey));
  }

  function applyDefaultSeeds(list) {
    var changed = false;
    if (!storageGet(activeSeededKey)) {
      if (!list.some(function (a) { return a.manifestUrl === DEFAULT_ADDON_URL; })) {
        list.unshift({ manifestUrl: DEFAULT_ADDON_URL, manifest: null });
      }
      storageSet(activeSeededKey, '1');
      changed = true;
    }
    if (!storageGet(activeSeededSubsKey)) {
      if (!list.some(function (a) { return a.manifestUrl === DEFAULT_SUBS_URL; })) {
        list.push({ manifestUrl: DEFAULT_SUBS_URL, manifest: null });
      }
      storageSet(activeSeededSubsKey, '1');
      changed = true;
    }
    return changed;
  }

  function saveAddons() {
    storageSet(activeAddonKey, JSON.stringify(addons));
  }

  function loadLocalAddons() {
    var list = readLocalAddons();
    if (applyDefaultSeeds(list)) {
      addons = list;
      saveAddons();
    }
    return list;
  }

  function syncStatusText() {
    if (syncStatus === 'synced') return 'Tersinkron ke akun';
    if (syncStatus === 'syncing') return 'Menyinkronkan ke akun…';
    return 'Hanya tersimpan di perangkat ini';
  }

  function setSyncStatus(status) {
    syncStatus = status;
    var el = document.getElementById('sync-status');
    if (el) {
      el.textContent = syncStatusText();
      el.className = 'sync-status sync-' + status;
    }
  }

  function fetchWithTimeout(url, options, ms) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, ms || 10000);
    var opts = options || {};
    opts.signal = controller.signal;
    opts.credentials = 'same-origin';
    opts.cache = 'no-store';
    return fetch(url, opts).then(function (res) {
      clearTimeout(timer);
      return res;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function addonUrls() {
    return addons.map(function (addon) {
      return { url: addon.manifestUrl, disabled: !!addon.disabled };
    });
  }

  function pushAddonsToServer() {
    if (!currentUsername || profileOpen) {
      setSyncStatus('local');
      return Promise.resolve(false);
    }
    setSyncStatus('syncing');
    // Serialkan PUT supaya respons jaringan yang lambat tidak menimpa
    // daftar yang lebih baru dari perubahan berikutnya.
    syncChain = syncChain.catch(function () { return false; }).then(async function () {
      try {
        var res = await fetchWithTimeout('/api/addons', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addons: addonUrls() })
        }, 10000);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        setSyncStatus('synced');
        return true;
      } catch (e) {
        setSyncStatus('local');
        return false;
      }
    });
    return syncChain;
  }

  function queueAddonSync() {
    if (!currentUsername || profileOpen) {
      setSyncStatus('local');
      return;
    }
    syncPending = true;
    setSyncStatus('syncing');
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      syncTimer = null;
      syncPending = false;
      pushAddonsToServer();
    }, 500);
  }

  async function initializeAddons() {
    if (!currentUsername || profileOpen) {
      addons = loadLocalAddons();
      setSyncStatus('local');
      return;
    }

    var localList = readLocalAddons();
    try {
      var res = await fetchWithTimeout('/api/addons', { method: 'GET' }, 8000);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      if (!data || !Array.isArray(data.addons)) throw new Error('Respons sinkron tidak valid.');

      var seen = {};
      var serverEntries = [];
      data.addons.forEach(function (entry) {
        var url = typeof entry === 'string' ? entry : entry && entry.url;
        if (typeof url !== 'string' || !url || seen[url]) return;
        seen[url] = true;
        serverEntries.push({ url: url, disabled: !!(entry && entry.disabled) });
      });

      if (serverEntries.length || data.exists) {
        var localByUrl = {};
        localList.forEach(function (addon) { localByUrl[addon.manifestUrl] = addon; });
        addons = serverEntries.map(function (entry) {
          var addon = localByUrl[entry.url] || { manifestUrl: entry.url, manifest: null };
          addon.disabled = entry.disabled;
          return addon;
        });
        // Daftar server adalah sumber kebenaran; jangan hidupkan lagi bawaan
        // yang mungkin sudah dihapus akun ini di perangkat lain.
        storageSet(activeSeededKey, '1');
        storageSet(activeSeededSubsKey, '1');
        saveAddons();
        setSyncStatus('synced');
        return;
      }

      if (localList.length) {
        addons = localList;
        applyDefaultSeeds(addons);
      } else {
        addons = [];
        applyDefaultSeeds(addons);
      }
      saveAddons();
      await pushAddonsToServer();
    } catch (e) {
      addons = loadLocalAddons();
      setSyncStatus('local');
    }
  }

  function updateSidebarCount() {
    var active = addons.filter(function (a) { return !a.disabled; }).length;
    var el = document.getElementById('addon-count');
    if (el) {
      el.textContent = active + ' add-on aktif' +
        (active !== addons.length ? ' dari ' + addons.length : '');
    }
    var profileCount = document.getElementById('profile-addon-count');
    if (profileCount) {
      profileCount.textContent = addons.length + ' terpasang' +
        (active !== addons.length ? ' · ' + active + ' aktif' : '');
    }
  }

  /* ---------------- Data pengguna: pustaka, progres, pengaturan ---------------- */

  var LS_USERDATA = 'kosongan.userdata.v1';
  var activeUserDataKey = LS_USERDATA;
  var userdataSyncStatus = 'local';
  var userdataSyncTimer = null;
  var userdataSyncPending = false;
  var userdataSyncChain = Promise.resolve();

  var DEFAULT_SETTINGS = {
    spotlight: true,
    onlyPlayableStreams: true,
    subtitlePrimary: 'ind',
    subtitleSecondary: '',
    subtitleOnlyPreferred: false,
    subtitleSize: 100,
    subtitlePosition: 5,
    subtitleColor: '#ffffff',
    subtitleBackground: '#000000',
    subtitleBackgroundTransparent: true,
    subtitleBold: false,
    audioPrimary: 'original',
    audioSecondary: '',
    audioOnlyPreferred: false,
    autoplayNext: true,
    autoplayPopupSeconds: 10,
    skipMode: 'button',
    creditPrompt: true,
    nextServerMode: 'same',
    hiddenRows: [],
    searchHistory: [],
    appLanguage: 'id',
    seekSeconds: 10,
    seekShiftSeconds: 3
  };

  var SUBTITLE_LANGUAGES = [
    'ind', 'eng', 'msa', 'ara', 'spa', 'por', 'fra', 'deu', 'ita', 'nld',
    'rus', 'hin', 'tha', 'vie', 'jpn', 'kor', 'zho', 'tgl', 'tur', 'pol',
    'swe', 'dan', 'nor', 'fin', 'ces', 'ell', 'heb', 'ukr', 'ron', 'hun'
  ];

  var LANG_GROUPS = {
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
    tl: 'tgl', tgl: 'tgl', fil: 'tgl'
  };

  function langGroup(lang) {
    var code = String(lang || '').toLowerCase().split('-')[0];
    return LANG_GROUPS[code] || code;
  }

  // Nama bahasa Inggris yang biasa muncul di label stream add-on.
  var AUDIO_LANG_WORDS = {
    eng: ['english'], ind: ['indonesian', 'bahasa indonesia'], msa: ['malay'],
    ara: ['arabic'], spa: ['spanish'], por: ['portuguese'], fra: ['french'],
    deu: ['german'], ita: ['italian'], nld: ['dutch'], rus: ['russian'],
    hin: ['hindi'], tha: ['thai'], vie: ['vietnamese'], jpn: ['japanese'],
    kor: ['korean'], zho: ['chinese', 'mandarin'], tgl: ['tagalog', 'filipino'],
    tur: ['turkish'], pol: ['polish'], swe: ['swedish'], dan: ['danish'],
    nor: ['norwegian'], fin: ['finnish'], ces: ['czech'], ell: ['greek'],
    heb: ['hebrew'], ukr: ['ukrainian'], ron: ['romanian'], hun: ['hungarian']
  };

  function audioPrefs() {
    var cfg = settings();
    return [cfg.audioPrimary || 'original', cfg.audioSecondary || '']
      .filter(function (v, i, arr) { return v && arr.indexOf(v) === i; });
  }

  function isDubbedText(text) {
    return /\b(dubbed|dubbing|dub)\b/.test(String(text || '').toLowerCase());
  }

  function isOriginalText(text) {
    return /\b(original|orig|default)\b/.test(String(text || '').toLowerCase());
  }

  // Skor urutan server mengikuti bahasa dubbing pilihan:
  // original mengangkat stream original dan menurunkan yang dubbed.
  // Codec audio file yang sering bisu di Chrome Android: AC3/EAC3/DTS.
  // Cek dukungan browser ini sendiri, jangan menebak.
  var audioCodecSupport = {};
  function browserCanDecodeAudio(codec) {
    if (codec in audioCodecSupport) return audioCodecSupport[codec];
    var mime = {
      ac3: 'audio/mp4; codecs="ac-3"',
      eac3: 'audio/mp4; codecs="ec-3"',
      dts: 'audio/mp4; codecs="dtsc"',
      aac: 'audio/mp4; codecs="mp4a.40.2"'
    }[codec];
    // Atmos bukan codec inti: isinya bisa EAC3, DTS, atau TrueHD.
    // TrueHD juga tidak punya jalur dekode browser yang bisa diuji
    // lewat MediaSource di sini, jadi keduanya dianggap tidak bisa
    // didekode native dan ditentukan dari isi file saat probe.
    if (!mime) { audioCodecSupport[codec] = false; return false; }
    var ok = false;
    try {
      ok = !!(window.MediaSource && MediaSource.isTypeSupported(mime));
    } catch (e) { ok = false; }
    audioCodecSupport[codec] = ok;
    return ok;
  }

  function streamAudioCodec(text) {
    var lower = String(text || '').toLowerCase();
    // Label file sering menempelkan kanal ke codec (DDP5.1, AAC2.0),
    // jadi pola harus menerima akhiran 5.1/7.1/2.0 tanpa spasi.
    // Atmos saja ambigu: DDP Atmos intinya EAC3, DTS:X intinya DTS,
    // TrueHD Atmos intinya TrueHD. Token inti yang eksplisit menang;
    // Atmos tanpa token inti dikembalikan sebagai 'atmos' supaya
    // probe isi file yang menentukan, bukan label.
    if (/\b(e-?ac-?3|ddp(?:5\.1|7\.1|5|7)?|dd\+|dolby digital plus)\b/.test(lower)) return 'eac3';
    if (/\bdts(?:-hd|-x)?(?:5\.1|7\.1)?\b/.test(lower)) return 'dts';
    if (/\btruehd\b/.test(lower)) return 'truehd';
    if (/\batmos\b/.test(lower)) return 'atmos';
    if (/\b(ac-?3|dd(?:5\.1|7\.1|5|7)|dolby digital)\b/.test(lower)) return 'ac3';
    if (/\baac(?:2\.0|5\.1|2|5)?\b/.test(lower)) return 'aac';
    if (/\b(mp3|opus)\b/.test(lower)) return 'aac';
    return '';
  }

  // Seluruh teks stream yang boleh dibaca klasifikator/ranking.
  // Add-on gaya HDHub: name pendek ("HDHub 1080p"), nama file lengkap
  // berisi DDP5.1/H.264 ada di description atau behaviorHints.filename,
  // dan kadang hanya di URL. Membaca satu field saja membuat server
  // yang bisa dibantu terlihat tidak bisa diputar.
  function streamText(stream) {
    stream = stream || {};
    var hints = stream.behaviorHints || {};
    return [stream.name, stream.description, stream.title,
      hints.filename, stream.url]
      .filter(Boolean).join(' ');
  }

  // Header khusus yang dinyatakan stream sendiri
  // (behaviorHints.proxyHeaders). Elemen <video> tidak bisa membawa
  // header ini, jadi stream yang menyatakannya harus dimuat lewat
  // proxy kita; daftar putih sama seperti audio-assist.js dan
  // api/proxy.js (Cookie/Authorization tidak pernah diteruskan).
  function declaredProxyHeaders(stream) {
    var hints = (stream && stream.behaviorHints) || {};
    var declared = hints.proxyHeaders || hints.headers || null;
    if (!declared || typeof declared !== 'object') return {};
    var request = declared.request && typeof declared.request === 'object'
      ? declared.request
      : declared;
    var allow = {
      referer: 1, origin: 1, 'user-agent': 1, accept: 1,
      'accept-language': 1, dnt: 1
    };
    var out = {};
    var count = 0;
    Object.keys(request).forEach(function (rawName) {
      if (count >= 12) return;
      var name = String(rawName || '').trim().toLowerCase();
      var value = String(request[rawName] == null ? '' : request[rawName]).trim();
      if (!name || !value || value.length > 1024 || /[\r\n]/.test(value)) return;
      var custom = /^x-[a-z0-9][a-z0-9-]*$/.test(name) &&
        name.indexOf('x-forwarded-') !== 0 && name !== 'x-real-ip' &&
        name.indexOf('x-vercel-') !== 0 && name.indexOf('x-joyplay-') !== 0;
      if (!allow[name] && !custom) return;
      out[name] = value;
      count++;
    });
    return out;
  }

  function encodeProxyHeadersForQuery(headers) {
    var json = JSON.stringify(headers);
    var bytes = new TextEncoder().encode(json);
    var binary = '';
    bytes.forEach(function (byte) { binary += String.fromCharCode(byte); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_')
      .replace(/=+$/, '');
  }

  /* Keputusan sumber video file langsung: langsung atau lewat proxy.
     - Awal: stream berheader khusus wajib lewat proxy (elemen video
       tidak bisa membawa Referer/User-Agent deklarasi); tanpa header
       khusus coba langsung dulu supaya bandwidth fungsi serverless
       tidak dipakai tanpa alasan.
     - Error sebelum metadata/posisi maju: coba jalur satunya sekali
       (langsung gagal -> proxy dengan header khusus; proxy gagal ->
       langsung, siapa tahu host mengikat tautan ke IP pemilik).
     - Error setelah video terbukti jalan: bukan soal jalur muat,
       tampilkan error, jangan memutar ulang dari jalur lain. */
  function decideVideoSource(input) {
    input = input || {};
    if (input.isHls) return input.phase === 'error' ? 'error' : 'direct';
    if (input.phase !== 'error') {
      return input.hasProxyHeaders ? 'proxy' : 'direct';
    }
    if (input.errorCode === 1) return 'error'; // dibatalkan pengguna
    if (input.metadataLoaded && (input.position || 0) > 2.5) return 'error';
    if (input.usingProxy) return input.directAttempted ? 'error' : 'direct';
    return input.proxyAttempted ? 'error' : 'proxy';
  }

  /* Pesan kegagalan video yang membedakan sumbernya: host menolak,
     proxy Joyplay error, jaringan putus, atau format tidak didukung.
     upstreamStatus/proxyErrorCode berasal dari penanda api/proxy.js
     yang dibaca lewat permintaan diagnosis kecil setelah gagal. */
  function videoFailureMessage(input) {
    input = input || {};
    var suffix = ' Coba stream lain.';
    if (input.proxyErrorCode === 'proxy-internal') {
      return 'Proxy Joyplay error saat memuat video ini.' + suffix;
    }
    if (input.proxyErrorCode === 'upstream-timeout') {
      return 'Server file tidak menjawab saat video dimuat lewat proxy (timeout).' + suffix;
    }
    if (input.proxyErrorCode === 'upstream-network') {
      return 'Proxy Joyplay gagal menjangkau server file video ini.' + suffix;
    }
    if (input.proxyErrorCode === 'range-unsupported') {
      return 'Server file tidak mendukung unduhan per potongan, jadi video tidak bisa dimuat lewat proxy.' + suffix;
    }
    if (input.upstreamStatus && input.upstreamStatus >= 400) {
      return 'Server file menolak pemuatan video lewat proxy (HTTP ' +
        input.upstreamStatus + ').' + suffix;
    }
    if (input.errorCode === 2) {
      return 'Video tidak bisa dimuat: koneksi atau server file-nya bermasalah.' + suffix;
    }
    if (input.errorCode === 3) {
      return 'Format video ini tidak bisa didekode oleh browser.' + suffix;
    }
    if (input.diagnosisOk) {
      // Proxy berhasil mengambil byte file, tapi elemen video tetap
      // menolak: isinya yang tidak didukung browser ini.
      return 'Format stream ini tidak didukung browser (misalnya MKV/HEVC atau audio tertentu).' + suffix;
    }
    if (input.proxyAttempted) {
      return 'Video tidak bisa dimuat langsung maupun lewat proxy; server file-nya kemungkinan menolak akses dari browser.' + suffix;
    }
    return 'Format stream ini tidak didukung browser (misalnya MKV/HEVC atau audio tertentu).' + suffix;
  }

  function streamAudioScore(stream) {
    var text = streamText(stream);
    var lower = text.toLowerCase();
    var score = 0;
    // Urutan codec: AAC hampir selalu bunyi di browser. AC3/EAC3/DTS
    // sering bisu di Chrome Android, jadi turunkan jauh kalau browser
    // ini memang tidak bisa mendekodenya.
    var codec = streamAudioCodec(lower);
    // Label HDHub sering hanya "Multi.DDP5.1.H.264" tanpa token MKV
    // dan URL-nya tokenized tanpa ekstensi. Itu cukup untuk chip
    // Audio dibantu; probe isi file tetap penentu akhir saat diputar.
    var assisted = (codec === 'ac3' || codec === 'eac3' || codec === 'dts') &&
      /\b(h\.?264|x264|avc)\b/.test(lower) &&
      !/\.(mp4|webm|avi|wmv|mpd|m3u8)\b/.test(lower) &&
      !browserCanDecodeAudio(codec);
    var probePotential = codec === 'atmos' &&
      /\b(h\.?264|x264|avc)\b/.test(lower);
    if (codec === 'aac') score += 4;
    else if (assisted) score += 1;
    else if (probePotential) score += 0.5;
    else if (codec && !browserCanDecodeAudio(codec)) score -= 8;
    if (/\b(5\.1|7\.1)\b/.test(lower) && codec !== 'aac' && !assisted &&
        !probePotential) score -= 2;
    if (/\b(2\.0|stereo)\b/.test(lower)) score += 1;
    audioPrefs().forEach(function (pref, i) {
      var weight = i === 0 ? 3 : 1.5;
      if (pref === 'original') {
        if (isOriginalText(lower)) score += weight;
        if (/\benglish\b/.test(lower) && !/hindi/.test(lower)) score += weight;
        // File dual/multi-audio: browser Chrome tidak bisa mengganti trek
        // audio file, dan trek default-nya sering Hindi. Turunkan urutannya.
        // Bantuan audio memilih trek dari metadata, jadi multi-audio
        // tidak lagi seberisiko file langsung biasa.
        if (!assisted && !probePotential && /dual[ -]?audio|multi[ -]?audio|multi[ -]?language/.test(lower)) score -= weight;
        if (!assisted && !probePotential && /hindi/.test(lower)) score -= weight;
        if (isDubbedText(lower)) score -= weight;
      } else {
        var words = AUDIO_LANG_WORDS[langGroup(pref)] || [];
        if (words.some(function (w) { return lower.indexOf(w) !== -1; })) score += weight;
      }
    });
    return score;
  }

  // Skor urutan Pilih Server: yang paling bisa diputar di browser
  // ini paling atas. HLS paling andal, lalu file langsung ramah
  // browser, lalu audio dibantu, lalu belum tentu, terakhir yang
  // terbukti tidak bisa. Di dalam tingkat yang sama: audio sesuai
  // pilihan, resolusi lebih tinggi, tanpa header proxy lebih dulu.
  function streamRankScore(stream, cls) {
    var tier = 0;
    if (cls.category === 'playable') tier = cls.label === 'HLS' ? 100 : 90;
    else if (cls.category === 'assisted') tier = 70;
    else if (cls.category === 'unknown') tier = 50;
    var text = streamText(stream).toLowerCase();
    var quality = /\b(2160p|4k|uhd)\b/.test(text) ? 3
      : /\b1080p\b/.test(text) ? 2
      : /\b720p\b/.test(text) ? 1 : 0;
    var headers = declaredProxyHeaders(stream);
    var noProxy = headers && Object.keys(headers).length ? 0 : 2;
    return tier + streamAudioScore(stream) + quality + noProxy;
  }

  function sortStreamsByAudio(streams) {
    return (streams || []).map(function (stream, i) {
      return { stream: stream, i: i, score: streamAudioScore(stream) };
    }).sort(function (a, b) {
      return b.score - a.score || a.i - b.i;
    }).map(function (entry) { return entry.stream; });
  }

  /* Klasifikasi bisa-tidaknya stream diputar di browser ini.
     Konservatif: sembunyikan hanya atas bukti positif tidak bisa
     diputar. Metadata kosong bukan bukti, jadi tetap tampil
     berlabel peringatan. HEVC dan AC3/EAC3/DTS diuji ke kemampuan
     browser ini sendiri, bukan ditebak. */
  var videoCodecSupport = {};
  function browserCanDecodeVideo(codec) {
    if (codec in videoCodecSupport) return videoCodecSupport[codec];
    var mimes = codec === 'hevc'
      ? ['video/mp4; codecs="hvc1.1.6.L93.B0"',
         'video/mp4; codecs="hev1.1.6.L93.B0"',
         'video/mp4; codecs="hvc1"',
         'video/x-matroska; codecs="hev1.1.6.L93.B0"',
         'video/x-matroska; codecs="hvc1.1.6.L93.B0"',
         'video/x-matroska; codecs="hev1"',
         'video/x-matroska; codecs="hvc1"']
      : ['video/mp4; codecs="avc1.640028"'];
    var ok = false;
    try {
      ok = !!(window.MediaSource && mimes.some(function (mime) {
        return MediaSource.isTypeSupported(mime);
      }));
    } catch (e) { ok = false; }
    if (!ok) {
      try {
        var probe = document.createElement('video');
        ok = mimes.some(function (mime) {
          var verdict = probe.canPlayType(mime);
          return verdict === 'probably' || verdict === 'maybe';
        });
      } catch (e) { ok = false; }
    }
    videoCodecSupport[codec] = ok;
    return ok;
  }

  var streamCapsCache = null;
  function browserStreamCaps() {
    if (!streamCapsCache) {
      streamCapsCache = {
        hevc: browserCanDecodeVideo('hevc'),
        ac3: browserCanDecodeAudio('ac3'),
        eac3: browserCanDecodeAudio('eac3'),
        dts: browserCanDecodeAudio('dts'),
        truehd: false,
        atmos: false
      };
    }
    return streamCapsCache;
  }

  function onlyPlayableEnabled() {
    return false; // semua server tampil, jangan difilter sama sekali
  }

  // caps opsional untuk pengujian: { hevc, ac3, eac3, dts } boolean.
  function classifyStream(stream, caps) {
    stream = stream || {};
    caps = caps || browserStreamCaps();
    var hints = stream.behaviorHints || {};
    var url = String(stream.url || '');
    var text = ((stream.name || '') + ' ' + (stream.description || '') + ' ' +
      (stream.title || '') + ' ' + (hints.filename || '')).toLowerCase();

    function unplayable(reason, probeCandidate) {
      return {
        category: 'unplayable', label: 'Tidak bisa diputar di browser',
        reason: reason, probeCandidate: !!probeCandidate
      };
    }
    function playable(label, reason, probeCandidate) {
      return {
        category: 'playable', label: label, reason: reason,
        probeCandidate: !!probeCandidate
      };
    }
    function unknown(reason, label) {
      // Format/intinya tidak terbaca dari label (mis. "PenguPlay 1080p"
      // atau "x264 Atmos"): file-nya bisa saja MKV AC3/EAC3/DTS.
      // Tetap tampil dan jadi kandidat probe; bantuan hanya dimulai
      // bila runtime membuktikan videonya jalan tapi audionya bisu.
      return {
        category: 'unknown', label: label || 'Belum tentu bisa diputar',
        reason: reason, probeCandidate: true
      };
    }
    function assisted(reason) {
      return { category: 'assisted', label: 'Audio dibantu', reason: reason };
    }

    if (!url) {
      if (stream.externalUrl) return unplayable('tautan eksternal saja');
      if (stream.infoHash) return unplayable('torrent tanpa tautan langsung');
      return unplayable('tidak ada tautan putar langsung');
    }

    var urlPath = url.split(/[?#]/)[0];
    try { urlPath = decodeURIComponent(urlPath); } catch (e) { /* biarkan apa adanya */ }
    var urlScan = url;
    try { urlScan = decodeURIComponent(url); } catch (e) { /* biarkan apa adanya */ }
    var scan = text + ' ' + urlScan.toLowerCase();

    var extMatch = urlPath.toLowerCase().match(/\.([a-z0-9]{2,4})$/);
    var container = extMatch ? extMatch[1] : '';
    if (!container) {
      var labelExt = text.match(/\.(mkv|mp4|webm|avi|wmv|mpd|mov|m4v|m3u8)\b/);
      container = labelExt ? labelExt[1] : '';
    }
    var isHls = container === 'm3u8' || /\.m3u8(\?|#|$)/i.test(url) ||
      /\bhls\b/.test(text);
    var isYouTube = !!(stream.ytId ||
      /(^|\.)youtube\.com\/|(^|\.)youtu\.be\//i.test(url));
    // Probe runtime berlaku untuk semua file langsung non-HLS yang
    // videonya terbukti jalan tapi bisu, termasuk label HEVC/DTS/
    // Atmos. Label hanya untuk tampilan/urutan; isi file penentunya.
    var directProbe = !isHls && !isYouTube;

    if (isYouTube) return unplayable('YouTube');
    // behaviorHints.notWebReady TIDAK menimpa klasifikasi di bawah:
    // tanda itu untuk pemutar web Stremio (audio AC3/EAC3/DTS bisu di
    // sana), sedangkan bantuan audio kita memang jalan keluarnya.
    // Server HDHub menandai hampir semua stream-nya notWebReady,
    // termasuk H.264 + DDP yang bisa dibantu; menjadikannya chip
    // merah membuat semuanya terlihat tidak bisa diputar. Chip merah
    // hanya dari bukti video/kontainer memang tidak jalan di bawah.
    if (container === 'avi' || container === 'wmv' || container === 'mpd') {
      return unplayable('kontainer ' + container.toUpperCase(), directProbe);
    }

    var videoHevc = /\b(hevc|h\.?265|x265)\b/.test(scan);
    var videoH264 = /\b(h\.?264|x264|avc)\b/.test(scan);
    var audio = streamAudioCodec(scan);
    var explicitNonMatroska = /^(mp4|webm|avi|wmv|mpd)$/.test(container);
    var videoPlayableByLabel = videoH264 || (videoHevc && caps.hevc);

    // H.264/x264 + DDP/AC3/EAC3/DTS cukup untuk chip Audio dibantu,
    // walau label/URL tidak menyebut MKV (gaya HDHub:
    // "Multi.DDP5.1.H.264", URL tokenized tanpa ekstensi). Kontainer
    // eksplisit MP4/WebM dikecualikan; probe isi file tetap penentu
    // akhir saat diputar. HEVC yang browser ini sanggup juga dibantu.
    if (!isHls && !explicitNonMatroska && videoPlayableByLabel &&
        (audio === 'ac3' || audio === 'eac3' || audio === 'dts') &&
        !caps[audio]) {
      return assisted('video ramah browser dengan audio ' +
        audio.toUpperCase() + ' yang dibantu dekode di browser');
    }

    if (videoHevc && !caps.hevc) {
      // Jangan jadikan label HEVC penghalang probe: di perangkat
      // pemilik video HEVC tertentu nyatanya jalan. Bila runtime
      // membuktikan video maju tapi bisu, header file tetap di-probe.
      return unplayable('video HEVC/x265', directProbe);
    }

    if (audio === 'atmos' && !explicitNonMatroska) {
      // Atmos bisa berinti EAC3/DTS (bisa dibantu) atau TrueHD
      // (belum bisa). Label tidak cukup; tampilkan sebagai audio
      // yang akan diperiksa, bukan peringatan DTS yang menyesatkan.
      return unknown('audio Atmos, inti codec ditentukan dari isi file',
        'Audio diperiksa');
    }

    if ((audio === 'ac3' || audio === 'eac3' || audio === 'dts' ||
         audio === 'truehd' || audio === 'atmos') && !caps[audio]) {
      if (explicitNonMatroska) {
        return unplayable('audio ' + audio.toUpperCase(), directProbe);
      }
      if (audio === 'truehd' && videoPlayableByLabel) {
        // TrueHD eksplisit belum bisa dibantu, tapi tetap kandidat
        // probe: file bisa punya trek AC3/EAC3/DTS lain yang dipilih
        // dari metadata. Toast spesifik muncul bila hanya TrueHD.
        return unplayable('audio TrueHD', directProbe);
      }
      // Codec bisu terbaca tapi kontainer/video tidak: file aslinya
      // bisa saja MKV yang bisa dibantu. Metadata kosong bukan bukti
      // tidak bisa diputar, jadi tampil berlabel pemeriksaan audio.
      return unknown('audio ' + audio.toUpperCase() +
        ', format file ditentukan dari isi file', 'Audio diperiksa');
    }

    if (isHls) return playable('HLS', 'stream HLS');
    if (container === 'mp4' || container === 'webm') {
      // Kontainer terbaca ramah browser. Bila runtime membuktikan
      // bisu, file aslinya mungkin MKV menyamar; probe boleh dicoba.
      // Server AAC normal tidak pernah sampai ke probe karena byte
      // audio terdekodenya > 0.
      return playable('File langsung', 'kontainer ' + container.toUpperCase(),
        directProbe);
    }
    if (audio === 'aac' && videoPlayableByLabel) {
      return playable('File langsung', 'video dan audio AAC ramah browser',
        directProbe);
    }
    return unknown('format/codec tidak terbaca dari label');
  }

  // Pilih trek audio sesuai pilihan dubbing. 'original' = trek yang
  // ditandai original/default; kalau tidak ada tanda, trek pertama
  // yang bukan dubbed.
  function pickAudioTrack(tracks) {
    var prefs = audioPrefs();
    for (var i = 0; i < prefs.length; i++) {
      var pref = prefs[i];
      var found = null;
      if (pref === 'original') {
        found = tracks.filter(function (t) {
          return t.isDefault || isOriginalText(t.label);
        })[0] || tracks.filter(function (t) {
          return !isDubbedText(t.label);
        })[0];
      } else {
        found = tracks.filter(function (t) {
          return t.lang && langGroup(t.lang) === langGroup(pref);
        })[0];
      }
      if (found) return found;
    }
    return tracks[0] || null;
  }

  function audioTrackVisible(track, chosen) {
    if (!settings().audioOnlyPreferred) return true;
    if (chosen && track.index === chosen.index) return true;
    return audioPrefs().some(function (pref) {
      if (pref === 'original') return track.isDefault || isOriginalText(track.label);
      return track.lang && langGroup(track.lang) === langGroup(pref);
    });
  }

  function emptyUserData() {
    return {
      library: [],
      progress: {},
      watched: {},
      settings: {},
      profiles: [],
      profileData: {},
      settingsUpdatedAt: 0,
      updatedAt: 0
    };
  }

  function normalizeUserData(raw) {
    var out = emptyUserData();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    if (Array.isArray(raw.library)) {
      var seen = {};
      out.library = raw.library.filter(function (item) {
        if (!item || typeof item.id !== 'string' || !item.id) return false;
        var key = (item.type || 'movie') + ':' + item.id;
        if (seen[key]) return false;
        seen[key] = true;
        return true;
      });
    }
    if (raw.progress && typeof raw.progress === 'object' && !Array.isArray(raw.progress)) {
      Object.keys(raw.progress).forEach(function (key) {
        var p = raw.progress[key];
        if (p && typeof p === 'object' && typeof p.id === 'string') out.progress[key] = p;
      });
    }
    if (raw.watched && typeof raw.watched === 'object' && !Array.isArray(raw.watched)) {
      Object.keys(raw.watched).forEach(function (key) {
        var w = raw.watched[key];
        if (w && typeof w === 'object') out.watched[key] = w;
      });
    }
    if (raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)) {
      out.settings = raw.settings;
    }
    if (Array.isArray(raw.profiles)) {
      out.profiles = raw.profiles.filter(function (p) {
        return p && typeof p.id === 'string' && p.id;
      }).slice(0, 5).map(function (p) {
        return { id: p.id, name: String(p.name || 'Profil'),
          avatar: ((Number(p.avatar) || 0) % 15 + 15) % 15,
          pinSalt: p.pinSalt || null, pinHash: p.pinHash || null };
      });
    }
    if (raw.profileData && typeof raw.profileData === 'object' &&
        !Array.isArray(raw.profileData)) {
      out.profileData = raw.profileData;
    }
    out.settingsUpdatedAt = Number(raw.settingsUpdatedAt) || 0;
    out.updatedAt = Number(raw.updatedAt) || 0;
    return out;
  }

  // Gabung data lokal + server: per item yang paling baru menang,
  // pengaturan mengikuti settingsUpdatedAt terbaru.
  function mergeUserData(localRaw, serverRaw) {
    var local = normalizeUserData(localRaw);
    var server = normalizeUserData(serverRaw);
    var out = emptyUserData();

    var byKey = {};
    local.library.concat(server.library).forEach(function (item) {
      var key = (item.type || 'movie') + ':' + item.id;
      var stamp = Math.max(Number(item.lastWatchedAt) || 0, Number(item.addedAt) || 0);
      if (!byKey[key] || stamp >= byKey[key].stamp) {
        byKey[key] = { item: item, stamp: stamp };
      }
    });
    out.library = Object.keys(byKey).map(function (key) { return byKey[key].item; });

    [local.progress, server.progress].forEach(function (map) {
      Object.keys(map).forEach(function (key) {
        var cur = out.progress[key];
        if (!cur || (Number(map[key].updatedAt) || 0) >= (Number(cur.updatedAt) || 0)) {
          out.progress[key] = map[key];
        }
      });
    });

    [local.watched, server.watched].forEach(function (map) {
      Object.keys(map).forEach(function (key) {
        var cur = out.watched[key];
        if (!cur || (Number(map[key].at) || 0) >= (Number(cur.at) || 0)) {
          out.watched[key] = map[key];
        }
      });
    });

    if ((server.settingsUpdatedAt || 0) >= (local.settingsUpdatedAt || 0)) {
      out.settings = server.settings;
      out.settingsUpdatedAt = server.settingsUpdatedAt;
    } else {
      out.settings = local.settings;
      out.settingsUpdatedAt = local.settingsUpdatedAt;
    }
    var profileSource = (server.updatedAt || 0) >= (local.updatedAt || 0)
      ? server : local;
    out.profiles = profileSource.profiles.length
      ? profileSource.profiles : (local.profiles.length ? local.profiles : server.profiles);
    out.profileData = Object.assign({}, local.profileData, server.profileData);
    if (profileSource === local) {
      out.profileData = Object.assign({}, server.profileData, local.profileData);
    }
    out.updatedAt = Math.max(local.updatedAt || 0, server.updatedAt || 0);
    return out;
  }

  var userData = emptyUserData();

  function settings() {
    var merged = {};
    Object.keys(DEFAULT_SETTINGS).forEach(function (key) {
      merged[key] = DEFAULT_SETTINGS[key];
    });
    Object.keys(userData.settings || {}).forEach(function (key) {
      if (userData.settings[key] !== undefined) merged[key] = userData.settings[key];
    });
    return merged;
  }

  function updateSettings(patch) {
    Object.keys(patch).forEach(function (key) {
      userData.settings[key] = patch[key];
    });
    userData.settingsUpdatedAt = Date.now();
    touchUserData();
  }

  function saveUserDataLocal() {
    storageSet(activeUserDataKey, JSON.stringify(userData));
  }

  function touchUserData() {
    if (typeof snapshotActiveProfile === 'function') snapshotActiveProfile();
    userData.updatedAt = Date.now();
    saveUserDataLocal();
    queueUserDataSync();
  }

  function setUserdataSyncStatus(status) {
    userdataSyncStatus = status;
    document.querySelectorAll('[data-userdata-sync]').forEach(function (el) {
      el.textContent = status === 'synced'
        ? 'Tersinkron ke akun'
        : status === 'syncing'
          ? 'Menyinkronkan ke akun…'
          : 'Hanya tersimpan di perangkat ini';
      el.className = 'sync-status sync-' + status;
    });
  }

  function pushUserDataToServer() {
    if (!currentUsername || profileOpen) {
      setUserdataSyncStatus('local');
      return Promise.resolve(false);
    }
    setUserdataSyncStatus('syncing');
    userdataSyncChain = userdataSyncChain.catch(function () { return false; }).then(async function () {
      try {
        var res = await fetchWithTimeout('/api/userdata', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userdata: userData })
        }, 12000);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        setUserdataSyncStatus('synced');
        return true;
      } catch (e) {
        setUserdataSyncStatus('local');
        return false;
      }
    });
    return userdataSyncChain;
  }

  function queueUserDataSync() {
    if (!currentUsername || profileOpen) {
      setUserdataSyncStatus('local');
      return;
    }
    userdataSyncPending = true;
    setUserdataSyncStatus('syncing');
    clearTimeout(userdataSyncTimer);
    userdataSyncTimer = setTimeout(function () {
      userdataSyncTimer = null;
      userdataSyncPending = false;
      pushUserDataToServer();
    }, 600);
  }

  function loadLocalUserData() {
    try {
      var raw = storageGet(activeUserDataKey);
      return normalizeUserData(raw ? JSON.parse(raw) : null);
    } catch (e) {
      return emptyUserData();
    }
  }

  async function initializeUserData() {
    userData = loadLocalUserData();
    if (!currentUsername || profileOpen) {
      setUserdataSyncStatus('local');
      return;
    }
    try {
      var res = await fetchWithTimeout('/api/userdata', { method: 'GET' }, 8000);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      if (data && data.exists && data.userdata) {
        userData = mergeUserData(userData, data.userdata);
        saveUserDataLocal();
        setUserdataSyncStatus('synced');
        // Dorong hasil gabungan supaya perangkat lain ikut mendapat data lokal ini.
        queueUserDataSync();
      } else {
        await pushUserDataToServer();
      }
    } catch (e) {
      setUserdataSyncStatus('local');
    }
  }

  function metaSnapshot(meta, type) {
    return {
      id: String(meta.id),
      type: type || meta.type || 'movie',
      name: meta.name || 'Tanpa judul',
      poster: meta.poster || '',
      background: meta.background || '',
      year: meta.releaseInfo || meta.year || '',
      imdb_id: imdbIdOfMeta(meta) || ''
    };
  }

  function libraryKey(type, id) {
    return (type || 'movie') + ':' + id;
  }

  function findLibraryItem(type, id) {
    var key = libraryKey(type, id);
    return userData.library.filter(function (item) {
      return libraryKey(item.type, item.id) === key;
    })[0] || null;
  }

  function isInLibrary(type, id) {
    return !!findLibraryItem(type, id);
  }

  function addToLibrary(snapshot) {
    if (isInLibrary(snapshot.type, snapshot.id)) return false;
    var item = {};
    Object.keys(snapshot).forEach(function (key) { item[key] = snapshot[key]; });
    item.addedAt = Date.now();
    item.lastWatchedAt = 0;
    userData.library.unshift(item);
    touchUserData();
    return true;
  }

  function removeFromLibrary(type, id) {
    var key = libraryKey(type, id);
    var before = userData.library.length;
    userData.library = userData.library.filter(function (item) {
      return libraryKey(item.type, item.id) !== key;
    });
    if (userData.library.length !== before) touchUserData();
    return userData.library.length !== before;
  }

  function toggleLibrary(snapshot) {
    if (isInLibrary(snapshot.type, snapshot.id)) {
      removeFromLibrary(snapshot.type, snapshot.id);
      return false;
    }
    addToLibrary(snapshot);
    return true;
  }

  function touchLibraryItem(type, id) {
    var item = findLibraryItem(type, id);
    if (item) item.lastWatchedAt = Date.now();
  }

  function isWatched(videoId) {
    return !!(videoId && userData.watched[videoId]);
  }

  function setWatched(entry, watched) {
    if (!entry || !entry.videoId) return;
    if (watched) {
      userData.watched[entry.videoId] = {
        id: entry.id,
        type: entry.type,
        videoId: entry.videoId,
        season: entry.season != null ? entry.season : null,
        episode: entry.episode != null ? entry.episode : null,
        at: Date.now()
      };
    } else {
      delete userData.watched[entry.videoId];
    }
    touchUserData();
  }

  function saveProgress(entry) {
    if (!entry || !entry.videoId || !entry.duration) return;
    if (entry.position < 15) return; // baru mulai, jangan masuk Lanjut Menonton
    if (entry.position / entry.duration > 0.92) {
      delete userData.progress[entry.videoId];
      userData.watched[entry.videoId] = {
        id: entry.id, type: entry.type, videoId: entry.videoId,
        season: entry.season != null ? entry.season : null,
        episode: entry.episode != null ? entry.episode : null,
        at: Date.now()
      };
    } else {
      userData.progress[entry.videoId] = entry;
    }
    touchLibraryItem(entry.type, entry.id);
    touchUserData();
  }

  function clearProgress(videoId) {
    if (userData.progress[videoId]) {
      delete userData.progress[videoId];
      touchUserData();
    }
  }

  function continueWatchingList() {
    return Object.keys(userData.progress)
      .map(function (key) { return userData.progress[key]; })
      .filter(function (p) {
        return p && p.duration && p.position > 0 && p.position / p.duration <= 0.92;
      })
      .sort(function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); });
  }

  function formatClock(totalSeconds) {
    var s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var sec = s % 60;
    var mm = h > 0 && m < 10 ? '0' + m : String(m);
    var ss = sec < 10 ? '0' + sec : String(sec);
    return (h > 0 ? h + ':' : '') + mm + ':' + ss;
  }

  function formatRemaining(progress) {
    var left = Math.max(0, (progress.duration || 0) - (progress.position || 0));
    if (left < 60) return 'kurang dari 1m tersisa';
    var totalMinutes = Math.ceil(left / 60);
    var hours = Math.floor(totalMinutes / 60);
    var minutes = totalMinutes % 60;
    if (hours && minutes) return hours + 'j ' + minutes + 'm tersisa';
    if (hours) return hours + 'j tersisa';
    return minutes + 'm tersisa';
  }

  // Pilih indeks subtitle terbaik menurut pengaturan bahasa utama/kedua.
  function chooseSubtitleIndex(all, cfg) {
    var primary = langGroup(cfg && cfg.subtitlePrimary);
    var secondary = langGroup(cfg && cfg.subtitleSecondary);
    var best = -1;
    var bestRank = 99;
    (all || []).forEach(function (sub, i) {
      var group = langGroup(sub.lang);
      var rank = group && group === primary ? 0 : group && secondary && group === secondary ? 1 : 2;
      if (rank < bestRank) {
        bestRank = rank;
        best = i;
      }
    });
    return bestRank <= 1 ? best : -1;
  }

  function subtitleRank(lang, cfg) {
    var group = langGroup(lang);
    if (group && group === langGroup(cfg.subtitlePrimary)) return 0;
    if (group && cfg.subtitleSecondary && group === langGroup(cfg.subtitleSecondary)) return 1;
    return 2;
  }

  /* ---------------- Fetch (langsung, fallback proxy) ---------------- */

  function fetchOnce(url, ms) {
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, ms || 15000);
    return fetch(url, { signal: controller.signal }).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function fetchText(url) {
    return fetchOnce(url).catch(function () {
      return fetchOnce('/api/proxy?url=' + encodeURIComponent(url), 25000);
    });
  }

  function parseJSON(text) {
    try { return JSON.parse(text); }
    catch (e) { throw new Error('Respons bukan JSON yang valid.'); }
  }

  function fetchJSON(url) {
    return fetchOnce(url).then(parseJSON).catch(function () {
      return fetchOnce('/api/proxy?url=' + encodeURIComponent(url), 25000).then(parseJSON);
    });
  }

  var manifestsPromise = null;
  function ensureManifests() {
    var missing = addons.filter(function (a) { return !a.manifest && !a.disabled; });
    if (!missing.length) return Promise.resolve();
    if (manifestsPromise) return manifestsPromise;
    manifestsPromise = Promise.all(missing.map(function (addon) {
      return fetchJSON(addon.manifestUrl).then(function (m) {
        if (validateManifest(m)) addon.manifest = m;
      }).catch(function () { /* biarkan null, ditangani tampilan */ });
    })).then(function () {
      saveAddons();
      manifestsPromise = null;
    });
    return manifestsPromise;
  }

  /* ---------------- Katalog: daftar & render ---------------- */

  function catalogList() {
    var out = [];
    addons.forEach(function (addon) {
      if (addon.disabled || !addon.manifest || !Array.isArray(addon.manifest.catalogs)) return;
      addon.manifest.catalogs.forEach(function (cat) {
        out.push({ addon: addon, catalog: cat });
      });
    });
    return out;
  }

  function extraList(cat) {
    var extras = [];
    if (Array.isArray(cat.extra)) {
      cat.extra.forEach(function (e) {
        if (typeof e === 'string') extras.push({ name: e, isRequired: false });
        else if (e && e.name) extras.push({ name: e.name, isRequired: !!e.isRequired });
      });
    }
    return extras;
  }

  function catalogNeedsExtra(cat) {
    return extraList(cat).some(function (e) { return e.isRequired; });
  }

  function catalogHasSearch(cat) {
    if (extraList(cat).some(function (e) { return e.name === 'search'; })) return true;
    return Array.isArray(cat.extraSupported) && cat.extraSupported.indexOf('search') !== -1;
  }

  /* Atribut animasi masuk untuk satu batch render. Hanya kartu yang belum
     pernah tampil di konteks ini yang beranimasi; urutan stagger dihitung
     dari kartu baru saja, jadi hasil "Muat lagi" tetap masuk berurutan
     tanpa mengulang kartu lama. Maksimum 8 langkah x 40ms. */
  function posterEntranceBatch(context) {
    var order = 0;
    return function (identity) {
      var key = context + '\n' + identity;
      if (posterEntranceSeen[key]) return '';
      posterEntranceSeen[key] = true;
      var delay = Math.min(order++, 8) * 40;
      return ' data-poster-enter style="--poster-enter-delay:' + delay + 'ms"';
    };
  }

  function posterCard(meta, fallbackType, entranceAttrs) {
    var type = meta.type || fallbackType || 'movie';
    var year = meta.releaseInfo || meta.year || '';
    var poster = meta.poster
      ? '<img src="' + esc(meta.poster) + '" alt="Poster ' + esc(meta.name || '') +
        '" loading="lazy" decoding="async" fetchpriority="low" onerror="this.remove()">'
      : '';
    return '<a class="poster-card"' + (entranceAttrs || '') +
      ' href="#/detail/' + encodeURIComponent(type) + '/' +
      encodeURIComponent(meta.id) + '">' +
      '<div class="poster-frame"><div class="poster-fallback">' + esc(meta.name || '?') + '</div>' +
      poster + '</div>' +
      '<p class="poster-name">' + esc(meta.name || 'Tanpa judul') + '</p>' +
      /* Baris tahun selalu dirender (kosong bila tidak ada) supaya tinggi
         blok teks semua kartu sama. */
      '<p class="poster-meta">' + (year ? esc(String(year)) : '&nbsp;') + '</p>' +
      '</a>';
  }

  function skeletonRow() {
    var cards = '';
    for (var i = 0; i < 8; i++) {
      cards += '<div class="skeleton-card"><div class="skeleton-poster"></div>' +
        '<div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
    }
    return '<div class="skeleton-row" aria-hidden="true">' + cards + '</div>';
  }

  function cleanCatalogTitle(name) {
    var title = String(name || '').trim();
    var suffix = /\s*[\u2022\-|\u2013\u2014:]\s*(film|serial|series|movie|movies|tv\s*show|anime)\s*$/i;
    while (suffix.test(title)) title = title.replace(suffix, '').trim();
    return title;
  }

  function catalogSectionHTML(entry, index) {
    var cat = entry.catalog;
    var title = cleanCatalogTitle(cat.name || cat.id);
    return '<section class="catalog-section" data-catalog-index="' + index + '">' +
      '<div class="catalog-head">' +
      '<h2 class="catalog-title">' + esc(title) + '</h2>' +
      '<a class="see-all" href="#/discover" data-see-all="' + esc(catalogKeyOf(entry)) +
      '" data-see-all-type="' + esc(cat.type) + '" aria-label="Lihat semua ' + esc(title) +
      '" title="Lihat semua">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="m9 5 7 7-7 7"/></svg></a>' +
      '</div>' +
      '<div class="catalog-body">' + skeletonRow() + '</div>' +
      '</section>';
  }

  function fillCatalogSection(sectionEl, entry, metas) {
    var body = sectionEl.querySelector('.catalog-body');
    if (!metas || !metas.length) {
      sectionEl.remove();
      return false;
    }
    var entrance = posterEntranceBatch('home-catalog:' + catalogKeyOf(entry));
    body.innerHTML = '<div class="poster-row">' +
      metas.map(function (m) {
        return posterCard(m, entry.catalog.type,
          entrance((m.type || entry.catalog.type) + ':' + m.id));
      }).join('') +
      '</div>';
    markCatalogReady();
    return true;
  }

  /* ---------------- Putar dari progres / episode berikut ---------------- */

  async function fetchMeta(type, id) {
    await ensureManifests();
    var providers = addons.filter(function (a) { return supports(a, 'meta', type, id); });
    for (var i = 0; i < providers.length; i++) {
      try {
        var data = await fetchJSON(baseOf(providers[i].manifestUrl) + '/meta/' + type + '/' + id + '.json');
        if (data && data.meta) return data.meta;
      } catch (e) { /* coba provider berikutnya */ }
    }
    return null;
  }

  /* Meta lengkap hero: gabung field dari semua add-on meta aktif
     (cert/status/bahasa sering hanya ada di satu add-on), cache di
     perangkat supaya tampil utuh sejak awal, tanpa teks memanjang
     di tengah. */
  async function fetchMetaMerged(type, id) {
    var cacheKey = 'joyplay.heroMeta.' + type + '.' + id;
    try {
      var cached = storageGet(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (e) { /* abaikan */ }
    await ensureManifests();
    var providers = addons.filter(function (a) { return supports(a, 'meta', type, id); });
    var merged = null;
    var results = await Promise.all(providers.map(function (addon) {
      return fetchJSON(baseOf(addon.manifestUrl) + '/meta/' + type + '/' + id + '.json')
        .then(function (d) { return d && d.meta; }).catch(function () { return null; });
    }));
    results.forEach(function (meta) {
      if (!meta) return;
      if (!merged) { merged = Object.assign({}, meta); return; }
      Object.keys(meta).forEach(function (k) {
        if ((merged[k] == null || merged[k] === '' ||
            (Array.isArray(merged[k]) && !merged[k].length)) && meta[k] != null) {
          merged[k] = meta[k];
        }
      });
    });
    if (merged) {
      try { storageSet(cacheKey, JSON.stringify(merged)); } catch (e) { /* abaikan */ }
    }
    return merged;
  }

  function episodeLabel(season, episode) {
    if (season == null && episode == null) return '';
    return 'S' + (season == null ? '?' : season) + ' E' + (episode == null ? '?' : episode);
  }

  // Ambil stream segar untuk satu video lalu buka player.
  // opts: {type, videoId, title, meta, episode, resumeAt, preferAddonUrl, backHash}
  function streamKindTokens(stream) {
    var text = streamText(stream || {}).toLowerCase()
      .replace(/4khdhub/g, 'hdhub');
    function pick(re) { var m = re.exec(text); return m ? m[1] : ''; }
    return {
      quality: pick(/\b(2160p|1440p|1080p|720p|480p|360p)\b/),
      codec: pick(/\b(x265|h\.?265|hevc|x264|h\.?264|av1)\b/),
      audio: streamAudioCodec(text),
      provider: pick(/\[(fsl|pixeldrain|gdrive|drive|mega|hubcloud|gofile)\]/) ||
        pick(/\b(fsl|pixeldrain|hubcloud|gofile)\b/),
      release: pick(/\b(bluray|web-?dl|webrip|hdrip|remux)\b/),
      binge: (stream && stream.behaviorHints && stream.behaviorHints.bingeGroup) || ''
    };
  }

  function sameKindScore(prev, stream, addonUrl, preferAddonUrl) {
    var a = streamKindTokens(prev);
    var b = streamKindTokens(stream);
    var score = 0;
    if (preferAddonUrl && addonUrl === preferAddonUrl) score += 40;
    if (a.binge && a.binge === b.binge) score += 30;
    if (a.provider && a.provider === b.provider) score += 25;
    if (a.quality && a.quality === b.quality) score += 20;
    if (a.codec && a.codec === b.codec) score += 10;
    if (a.audio && a.audio === b.audio) score += 8;
    if (a.release && a.release === b.release) score += 6;
    var text = streamText(stream).toLowerCase();
    if (/dts-hd|truehd|remux/.test(text) &&
        !/dts-hd|truehd|remux/.test(streamText(prev || {}).toLowerCase())) score -= 25;
    return score;
  }

  async function startPlayback(opts) {
    await ensureManifests();
    var providers = addons.filter(function (a) {
      return supports(a, 'stream', opts.type, opts.videoId);
    });
    var queryIds = await candidateVideoIds(opts.type, opts.videoId, opts.meta, opts.episode);
    var results = await Promise.all(providers.map(async function (addon) {
      var streams = await fetchAllIds(addon, 'stream', opts.type, queryIds);
      var seen = {};
      return { addon: addon, streams: streams.filter(function (st) {
        if (!st || !st.url) return false;
        var k = st.url + '|' + (st.name || '') + '|' + (st.title || st.description || '');
        if (seen[k]) return false; seen[k] = true; return true;
      }) };
    }));
    var candidates = [];
    results.forEach(function (r) {
      r.streams.forEach(function (stream) {
        var cls = classifyStream(stream);
        var score = streamRankScore(stream, cls);
        if (settings().nextServerMode !== 'best' && opts.prevStream) {
          score += sameKindScore(opts.prevStream, stream,
            r.addon.manifestUrl, opts.preferAddonUrl);
        } else if (opts.preferAddonUrl &&
            r.addon.manifestUrl === opts.preferAddonUrl) {
          score += 15;
        }
        candidates.push({ stream: stream, addon: r.addon, score: score });
      });
    });
    if (!candidates.length) return false;
    candidates.sort(function (a, b) { return b.score - a.score; });
    var chosen = candidates[0];
    playerState = {
      stream: chosen.stream,
      type: opts.type,
      videoId: opts.videoId,
      contextTitle: opts.title,
      meta: opts.meta || null,
      episode: opts.episode || null,
      resumeAt: opts.resumeAt || 0,
      addonUrl: chosen.addon.manifestUrl,
      fromServerPicker: !!opts.fromServerPicker,
      backHash: opts.backHash || location.hash
    };
    if (opts.onChosen) opts.onChosen(chosen);
    if (location.hash === '#/player') {
      if (cleanupView) {
        try { cleanupView(); } catch (e) { /* abaikan */ }
        cleanupView = null;
      }
      viewPlayer();
    } else {
      location.hash = '#/player';
    }
    return true;
  }

  async function resumeProgress(progress) {
    if (progress.lastStreamUrl) {
      var meta0 = await fetchMeta(progress.type, progress.id);
      var snap0 = meta0 ? metaSnapshot(meta0, progress.type) : {
        id: progress.id, type: progress.type, name: progress.name,
        poster: progress.poster || '', background: progress.background || '', year: ''
      };
      playerState = {
        stream: { url: progress.lastStreamUrl, name: progress.lastStreamName || '' },
        type: progress.type, videoId: progress.videoId,
        contextTitle: progress.name, meta: snap0,
        episode: progress.type === 'series' ? {
          id: progress.videoId, season: progress.season,
          episode: progress.episode, title: progress.episodeTitle || ''
        } : null,
        resumeAt: progress.position, addonUrl: progress.addonUrl || '',
        fromServerPicker: false, backHash: '#/'
      };
      location.hash = '#/player';
      return;
    }
    toast('Pilih server untuk melanjutkan…');
    var meta = await fetchMeta(progress.type, progress.id);
    var snapshot = meta ? metaSnapshot(meta, progress.type) : {
      id: progress.id, type: progress.type, name: progress.name,
      poster: progress.poster || '', background: progress.background || '', year: ''
    };
    var episode = null;
    if (progress.type === 'series') {
      episode = {
        id: progress.videoId,
        season: progress.season,
        episode: progress.episode,
        title: progress.episodeTitle || ''
      };
    }
    openServerPicker(
      meta ? Object.assign({}, snapshot, { videos: meta.videos || [] }) : snapshot,
      progress.type, progress.videoId, episode,
      { resumeAt: progress.position, backHash: '#/library' }
    );
  }

  function continueCardHTML(progress, entranceAttrs) {
    var pct = Math.min(100, Math.max(0, Math.round(progress.position / progress.duration * 100)));
    var image = progress.background || progress.poster || '';
    var episode = progress.type === 'series'
      ? episodeLabel(progress.season, progress.episode) +
        (progress.episodeTitle ? ' · ' + progress.episodeTitle : '')
      : '';
    return '<div class="continue-card"' + (entranceAttrs || '') +
      ' data-continue="' + esc(progress.videoId) + '">' +
      '<button type="button" class="continue-main" data-resume="' + esc(progress.videoId) +
      '" aria-label="Lanjutkan ' + esc(progress.name) + '">' +
      '<span class="continue-frame">' +
      '<span class="poster-fallback">' + esc(progress.name || '?') + '</span>' +
      (image
        ? '<img src="' + esc(image) + '" alt="" loading="lazy" onerror="this.remove()">'
        : '') +
      '<span class="continue-shade"></span>' +
      '<span class="continue-remaining">' + esc(formatRemaining(progress)) + '</span>' +
      '<span class="continue-copy">' +
      '<span class="continue-title">' + esc(progress.name || 'Tanpa judul') + '</span>' +
      (episode ? '<span class="continue-episode">' + esc(episode) + '</span>' : '') +
      '</span>' +
      '<span class="progress-track"><span class="progress-fill" style="width:' + pct + '%"></span></span>' +
      '</span>' +
      '</button>' +
      '<button type="button" class="continue-remove" data-remove-progress="' + esc(progress.videoId) +
      '" aria-label="Hapus dari Lanjutkan Menonton" title="Hapus dari Lanjutkan Menonton">×</button>' +
      '</div>';
  }

  function bindContinueCards(scopeEl, onChange) {
    scopeEl.querySelectorAll('[data-resume]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var progress = userData.progress[btn.getAttribute('data-resume')];
        if (progress) resumeProgress(progress);
      });
    });
    scopeEl.querySelectorAll('[data-remove-progress]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var videoId = btn.getAttribute('data-remove-progress');
        snapDelete(btn.closest('.continue-card'), function () {
          clearProgress(videoId);
          toast('Dihapus dari Lanjutkan Menonton.');
          if (onChange) onChange();
        });
      });
    });
  }

  function continueRowHTML() {
    var list = continueWatchingList();
    if (!list.length) return '';
    var entrance = posterEntranceBatch('home-continue');
    return '<section class="catalog-section" id="continue-section">' +
      '<div class="catalog-head"><h2 class="catalog-title">' + t('continueWatching') + '</h2></div>' +
      '<div class="poster-row continue-row">' +
      list.map(function (progress) {
        return continueCardHTML(progress, entrance(progress.videoId));
      }).join('') +
      '</div></section>';
  }


  /* ---------------- Untuk Kamu (rekomendasi lokal per profil) ----------------
     Skor dari data profil aktif saja (watched, progress, Pustaka) dan
     judul katalog yang sudah dimuat. Genre bobot terbesar, lalu rating
     IMDb, kedekatan tahun, bahasa, tipe. Judul yang sudah ditonton,
     sedang dilanjutkan, atau sudah di Pustaka tidak direkomendasikan.
     Profil minim riwayat: jatuh ke populer berperingkat tertinggi.
     Semua dihitung lokal, tidak ada data dikirim ke mana pun. */
  function forYouGenres(meta) {
    var g = meta.genres || meta.genre || [];
    if (!Array.isArray(g)) g = [g];
    return g.map(function (x) { return String(x || '').trim().toLowerCase(); })
      .filter(Boolean);
  }
  function forYouYear(meta) {
    var m = String(meta.releaseInfo || meta.year || '').match(/\d{4}/);
    return m ? Number(m[0]) : null;
  }
  function forYouRating(meta) {
    var r = parseFloat(meta.imdbRating);
    return isFinite(r) ? Math.min(10, Math.max(0, r)) : 0;
  }
  function forYouLang(meta) {
    var raw = meta.originalLanguage || meta.original_language ||
      meta.language || '';
    if (Array.isArray(raw)) raw = raw[0] || '';
    return String(raw || '').trim().toLowerCase().slice(0, 2);
  }
  function forYouItems(allMetas, limit) {
    var byId = {};
    (allMetas || []).forEach(function (meta) {
      if (!meta || !meta.id) return;
      var cur = byId[meta.id];
      var score = forYouGenres(meta).length * 2 +
        (meta.imdbRating ? 2 : 0) + (forYouLang(meta) ? 1 : 0);
      if (!cur || score > cur._fyScore) {
        var copy = Object.assign({}, meta); copy._fyScore = score;
        byId[meta.id] = copy;
      }
    });
    var ids = Object.keys(byId);
    if (!ids.length) return [];
    var excluded = {};
    Object.keys(userData.progress || {}).forEach(function (k) {
      var p = userData.progress[k]; if (p && p.id) excluded[p.id] = true;
    });
    (userData.library || []).forEach(function (item) {
      if (item && item.id) excluded[item.id] = true;
    });
    Object.keys(userData.watched || {}).forEach(function (k) {
      var w = userData.watched[k];
      if (w && w.id) excluded[w.id] = true;
      ids.forEach(function (id) {
        if (k === id || k.indexOf(id + ':') === 0) excluded[id] = true;
      });
    });
    var candidates = ids.map(function (id) { return byId[id]; })
      .filter(function (m) { return !excluded[m.id]; });
    if (!candidates.length) return [];

    var seedWeight = {};
    function seed(id, w) {
      if (id && (!seedWeight[id] || w > seedWeight[id])) seedWeight[id] = w;
    }
    Object.keys(userData.watched || {}).forEach(function (k) {
      var w = userData.watched[k];
      if (w && w.id) seed(w.id, 3);
      ids.forEach(function (id) {
        if (k === id || k.indexOf(id + ':') === 0) seed(id, 3);
      });
    });
    Object.keys(userData.progress || {}).forEach(function (k) {
      var p = userData.progress[k]; if (p) seed(p.id, 2.5);
    });
    (userData.library || []).forEach(function (item) {
      if (item) seed(item.id, 2);
    });

    var genreAff = {}, langAff = {}, typeAff = {};
    var yearSum = 0, yearWeight = 0, seedCount = 0;
    Object.keys(seedWeight).forEach(function (id) {
      var meta = byId[id]; if (!meta) return;
      seedCount++;
      var w = seedWeight[id];
      forYouGenres(meta).forEach(function (g) {
        genreAff[g] = (genreAff[g] || 0) + w;
      });
      var lang = forYouLang(meta);
      if (lang) langAff[lang] = (langAff[lang] || 0) + w;
      var type = String(meta.type || 'movie').toLowerCase();
      typeAff[type] = (typeAff[type] || 0) + w;
      var y = forYouYear(meta);
      if (y) { yearSum += y * w; yearWeight += w; }
    });

    var maxOf = function (obj) {
      return Object.keys(obj).reduce(function (m, k) {
        return Math.max(m, obj[k]);
      }, 0) || 1;
    };
    if (seedCount < 2 || !Object.keys(genreAff).length) {
      return candidates.slice().sort(function (a, b) {
        return forYouRating(b) - forYouRating(a) ||
          (forYouYear(b) || 0) - (forYouYear(a) || 0);
      }).slice(0, limit || 20);
    }
    var maxGenre = maxOf(genreAff), maxLang = maxOf(langAff),
      maxType = maxOf(typeAff);
    var avgYear = yearWeight ? yearSum / yearWeight : null;
    return candidates.map(function (meta) {
      var s = 0;
      forYouGenres(meta).forEach(function (g) {
        s += ((genreAff[g] || 0) / maxGenre) * 15;
      });
      s += forYouRating(meta) * 0.6;
      var y = forYouYear(meta);
      if (y && avgYear) s += Math.max(0, 2 - Math.abs(y - avgYear) / 12);
      var lang = forYouLang(meta);
      if (lang) s += ((langAff[lang] || 0) / maxLang) * 1.5;
      s += ((typeAff[String(meta.type || 'movie').toLowerCase()] || 0) /
        maxType) * 1;
      return { meta: meta, score: s };
    }).sort(function (a, b) {
      return b.score - a.score ||
        forYouRating(b.meta) - forYouRating(a.meta);
    }).slice(0, limit || 20).map(function (x) { return x.meta; });
  }
  function forYouRowHTML(allMetas) {
    var items = forYouItems(allMetas, 20);
    if (!items.length) return '';
    var entrance = posterEntranceBatch('home-foryou');
    return '<section class="catalog-section" id="foryou-section">' +
      '<div class="catalog-head"><h2 class="catalog-title">' +
      t('forYou') + '</h2></div>' +
      '<div class="poster-row">' +
      items.map(function (m) {
        return posterCard(m, m.type,
          entrance((m.type || 'movie') + ':' + m.id));
      }).join('') +
      '</div></section>';
  }

  /* ---------------- View: Beranda ---------------- */

  async function viewHome() {
    var seq = ++renderSeq;
    setActiveNav('home');
    var showSpotlight = settings().spotlight;
    app.innerHTML =
      (showSpotlight ? '<section class="spotlight" id="spotlight" hidden></section>' : '') +
      '<div id="continue-slot">' + continueRowHTML() + '</div>' +
      '<div id="foryou-slot"></div>' +
      '<div id="catalogs">' + skeletonRow() + '</div>';
    var continueSlot = document.getElementById('continue-slot');
    function refreshContinue() {
      if (!continueSlot) return;
      continueSlot.innerHTML = continueRowHTML();
      bindContinueCards(continueSlot, refreshContinue);
    }
    if (continueSlot) bindContinueCards(continueSlot, refreshContinue);
    var spotlightTimer = null;
    var spotlightAnimFrame = null;
    cleanupView = function () {
      if (spotlightTimer) { clearTimeout(spotlightTimer); spotlightTimer = null; }
      if (spotlightAnimFrame) { cancelAnimationFrame(spotlightAnimFrame); spotlightAnimFrame = null; }
    };
    function buildSpotlight(metas) {
      var el = document.getElementById('spotlight');
      if (!el || seq !== renderSeq) return;
      var items = (metas || []).filter(function (m) { return m && m.background && m.id; }).slice(0, 5);
      if (!items.length) return;
      var index = 0;
      var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      function firstMetaValue(value) {
        if (Array.isArray(value)) return value.length ? firstMetaValue(value[0]) : '';
        if (value && typeof value === 'object') {
          return value.code || value.iso_639_1 || value.iso6391 || value.rating ||
            value.name || value.label || '';
        }
        return value == null ? '' : String(value).trim();
      }
      function spotlightCertification(meta) {
        return firstMetaValue(
          meta.certification || meta.certificationRating || meta.ageRating ||
          meta.parentalRating || meta.contentRating
        );
      }
      function spotlightStatus(meta) {
        var raw = firstMetaValue(meta.status);
        if (!raw) return '';
        var labels = {
          'released': 'DIRILIS',
          'returning series': 'BERLANGSUNG',
          'ongoing': 'BERLANGSUNG',
          'ended': 'TAMAT',
          'canceled': 'DIBATALKAN',
          'cancelled': 'DIBATALKAN',
          'in production': 'PRODUKSI',
          'planned': 'DIRENCANAKAN',
          'pilot': 'PILOT',
          'rumored': 'RUMOR',
          'post production': 'PASCA PRODUKSI'
        };
        return labels[raw.toLowerCase()] || raw.toUpperCase();
      }
      function spotlightLanguage(meta) {
        var raw = firstMetaValue(
          meta.originalLanguage || meta.original_language || meta.language || meta.languages
        );
        if (!raw) return '';
        return raw.length <= 3 ? raw.toUpperCase() : raw;
      }
      function spotlightBadgesHTML(meta) {
        var certification = spotlightCertification(meta);
        var status = spotlightStatus(meta);
        var language = spotlightLanguage(meta);
        var groups = [];
        if (certification || status) {
          groups.push(
            '<span class="spotlight-cert">' +
            (certification ? esc(certification) : '') +
            (certification && status ? '<span class="spotlight-cert-sep" aria-hidden="true">|</span>' : '') +
            (status ? esc(status) : '') +
            '</span>'
          );
        }
        if (meta.imdbRating) {
          groups.push(
            '<span class="spotlight-imdb"><img class="imdb-logo" src="imdb.png" alt="IMDb">' +
            '<strong>' + esc(meta.imdbRating) + '</strong></span>'
          );
        }
        if (language) {
          groups.push('<span class="spotlight-language">' + esc(language) + '</span>');
        }
        if (!groups.length) return '';
        return '<div class="spotlight-badges">' +
          groups.join('<span class="spotlight-badge-dot" aria-hidden="true"></span>') +
          '</div>';
      }

      el.hidden = false;
      updateTopbar();
      el.classList.remove('dragging', 'transitioning');
      el.innerHTML =
        '<div class="spotlight-viewport">' +
        items.map(function (meta, i) {
          var type = meta.type || 'movie';
          var genres = meta.genres || meta.genre || [];
          if (!Array.isArray(genres)) genres = [genres];
          var metaParts = [
            type === 'series' ? 'Serial' : typeLabel(type),
            genres[0] || '',
            meta.runtime || '',
            meta.releaseInfo || meta.year || ''
          ].filter(Boolean);
          return '<article class="spotlight-slide' + (i === index ? ' active' : '') + '">' +
            '<img class="spotlight-bg" src="' + esc(meta.background) + '" alt="" ' +
            'draggable="false" onerror="this.remove()">' +
            '<div class="spotlight-shade"></div>' +
            '<div class="spotlight-inner">' +
            '<div class="spotlight-brand">' +
            (meta.logo
              ? '<img class="spotlight-logo" src="' + esc(meta.logo) + '" alt="' +
                esc(meta.name || 'Tanpa judul') + '" draggable="false" ' +
                'onerror="this.hidden=true;this.nextElementSibling.hidden=false">' +
                '<h1 class="spotlight-title" hidden>' + esc(meta.name || 'Tanpa judul') + '</h1>'
              : '<h1 class="spotlight-title">' + esc(meta.name || 'Tanpa judul') + '</h1>') +
            '</div>' +
            '<p class="spotlight-meta">' + esc(metaParts.join(' \u2022 ')) + '</p>' +
            spotlightBadgesHTML(meta) +
            (meta.description
              ? '<p class="spotlight-desc">' + esc(meta.description) + '</p>'
              : '') +
            '<a class="spotlight-detail" href="#/detail/' + encodeURIComponent(type) + '/' +
            encodeURIComponent(meta.id) + '">Lihat Detail</a>' +
            '</div></article>';
        }).join('') +
        '</div>' +
        (items.length > 1
          ? '<div class="spotlight-dots" aria-label="Pilihan spotlight">' + items.map(function (_, di) {
              return '<button type="button" data-spot="' + di + '" class="' +
                (di === index ? 'active' : '') + '" aria-label="Spotlight ' + (di + 1) + '"' +
                (di === index ? ' aria-current="true"' : '') + '></button>';
            }).join('') + '</div>'
          : '');

      var slides = Array.prototype.slice.call(el.querySelectorAll('.spotlight-slide'));
      var dots = Array.prototype.slice.call(el.querySelectorAll('[data-spot]'));
      var slideBgs = slides.map(function (slide) {
        return slide.querySelector('.spotlight-bg');
      });
      var slideInners = slides.map(function (slide) {
        return slide.querySelector('.spotlight-inner');
      });
      var slideDetails = slides.map(function (slide) {
        return slide.querySelector('.spotlight-detail');
      });

      /* Posisi kontinu: 2,35 berarti 35% jalan dari slide 2 ke slide 3.
         Kemajuan inilah yang menentukan opacity crossfade, jadi drag,
         snap, flick, dan rotasi otomatis semua memakai jalur yang sama
         dan transisi bisa diambil alih di tengah tanpa melompat. */
      var pos = 0;
      var animating = false;
      var dragging = false;

      function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
      }
      function syncDots(activeIndex) {
        dots.forEach(function (dot, di) {
          var active = di === activeIndex;
          dot.classList.toggle('active', active);
          if (active) dot.setAttribute('aria-current', 'true');
          else dot.removeAttribute('aria-current');
        });
      }
      function renderBlend() {
        var count = items.length;
        if (!count) return;
        var base = Math.floor(pos);
        var progress = pos - base;
        if (progress < 0.0001) { pos = base; progress = 0; }
        else if (progress > 0.9999) { pos = base + 1; base = pos; progress = 0; }
        var from = ((base % count) + count) % count;
        var to = progress > 0 ? (from + 1) % count : from;
        var settled = progress === 0 && !animating && !dragging;
        el.classList.toggle('transitioning', !settled);
        slides.forEach(function (slide, i) {
          var opacity = 0;
          if (i === from) opacity += 1 - progress;
          if (i === to) opacity += progress;
          slide.style.opacity = opacity.toFixed(3);
          slide.style.visibility = opacity > 0.001 ? 'visible' : 'hidden';
          slide.style.zIndex = i === to && progress > 0 ? '2' : i === from ? '1' : '0';
          /* Parallax: latar bergeser ±24px, konten ±10px searah lebih
             pelan, jadi slide lama dan baru bergerak berlawanan. */
          var rel = i - pos;
          while (rel > count / 2) rel -= count;
          while (rel < -count / 2) rel += count;
          rel = clamp(rel, -1, 1);
          if (slideBgs[i]) {
            slideBgs[i].style.transform =
              'translateX(' + (rel * 24).toFixed(1) + 'px)';
          }
          if (slideInners[i]) {
            slideInners[i].style.transform =
              'translateX(' + (rel * 10).toFixed(1) + 'px)';
          }
          slide.classList.toggle('active', settled && i === from);
          slide.setAttribute('aria-hidden', opacity > 0.001 ? 'false' : 'true');
          if (slideDetails[i]) {
            if (settled && i === from) slideDetails[i].removeAttribute('tabindex');
            else slideDetails[i].setAttribute('tabindex', '-1');
          }
        });
        syncDots(((Math.round(pos) % count) + count) % count);
      }
      function settleSpotlight() {
        var count = items.length;
        pos = ((Math.round(pos) % count) + count) % count;
        index = pos;
        animating = false;
        renderBlend();
      }
      function cancelSpotlightAnim() {
        if (spotlightAnimFrame) {
          cancelAnimationFrame(spotlightAnimFrame);
          spotlightAnimFrame = null;
        }
        animating = false;
      }
      function animateSpotlightTo(target, durationMs) {
        cancelSpotlightAnim();
        if (reduceMotion || !durationMs || Math.abs(target - pos) < 0.0001) {
          pos = target;
          settleSpotlight();
          return;
        }
        var startPos = pos;
        var startTime = performance.now();
        animating = true;
        renderBlend();
        function frame(now) {
          if (seq !== renderSeq) { spotlightAnimFrame = null; return; }
          var t = clamp((now - startTime) / durationMs, 0, 1);
          var eased = 1 - Math.pow(1 - t, 3);
          pos = startPos + (target - startPos) * eased;
          if (t < 1) {
            renderBlend();
            spotlightAnimFrame = requestAnimationFrame(frame);
          } else {
            spotlightAnimFrame = null;
            pos = target;
            settleSpotlight();
          }
        }
        spotlightAnimFrame = requestAnimationFrame(frame);
      }
      function scheduleAuto(delay) {
        if (spotlightTimer) { clearTimeout(spotlightTimer); spotlightTimer = null; }
        if (reduceMotion || items.length < 2) return;
        spotlightTimer = setTimeout(function () {
          if (seq !== renderSeq) return;
          animateSpotlightTo(Math.round(pos) + 1, 600);
          scheduleAuto(8000);
        }, delay || 8000);
      }

      dots.forEach(function (dot) {
        dot.addEventListener('pointerdown', function (event) {
          event.stopPropagation();
        });
        dot.addEventListener('click', function () {
          var target = Number(dot.getAttribute('data-spot'));
          var count = items.length;
          var current = ((Math.round(pos) % count) + count) % count;
          var delta = ((target - current) % count + count) % count;
          if (delta > count / 2) delta -= count;
          if (delta === 0 && Math.abs(pos - Math.round(pos)) < 0.0001) {
            scheduleAuto(12000);
            return;
          }
          animateSpotlightTo(Math.round(pos) + delta, 560);
          scheduleAuto(12000);
        });
      });

      if (items.length > 1) {
        var drag = null;
        var suppressClick = false;

        function recordSample(event) {
          var now = performance.now();
          drag.samples.push({ x: event.clientX, t: now });
          while (drag.samples.length > 2 && now - drag.samples[0].t > 120) {
            drag.samples.shift();
          }
        }
        function dragVelocity(event) {
          recordSample(event);
          if (drag.samples.length < 2) return 0;
          var first = drag.samples[0];
          var last = drag.samples[drag.samples.length - 1];
          var elapsed = last.t - first.t;
          if (elapsed < 16) return 0;
          return (last.x - first.x) / elapsed;
        }

        el.addEventListener('pointerdown', function (event) {
          if (event.button !== undefined && event.button !== 0) return;
          if (spotlightTimer) { clearTimeout(spotlightTimer); spotlightTimer = null; }
          /* Ambil alih transisi yang sedang jalan dari posisi visualnya. */
          cancelSpotlightAnim();
          renderBlend();
          drag = {
            id: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            startPos: pos,
            startIndex: Math.round(pos),
            effectiveDx: 0,
            horizontal: false,
            samples: [{ x: event.clientX, t: performance.now() }]
          };
        });
        el.addEventListener('pointermove', function (event) {
          if (!drag || event.pointerId !== drag.id) return;
          var dx = event.clientX - drag.startX;
          var dy = event.clientY - drag.startY;
          if (!drag.horizontal) {
            if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
            if (Math.abs(dy) > 6 && Math.abs(dy) > Math.abs(dx) * 1.15) {
              drag = null;
              animateSpotlightTo(Math.round(pos), 420);
              scheduleAuto(8000);
              return;
            }
            if (Math.abs(dx) < 6 || Math.abs(dx) < Math.abs(dy)) return;
            drag.horizontal = true;
            dragging = true;
            el.classList.add('dragging');
            if (el.setPointerCapture) {
              try { el.setPointerCapture(drag.id); } catch (e) { /* abaikan */ }
            }
          }
          recordSample(event);
          /* Kurangi ambang kunci arah supaya crossfade tidak melompat
             saat mulai mengikuti jari. */
          drag.effectiveDx = dx - Math.sign(dx) * Math.min(6, Math.abs(dx));
          var width = el.clientWidth || 1;
          var deltaSlides = -drag.effectiveDx / width;
          if (Math.abs(deltaSlides) > 1) {
            deltaSlides = Math.sign(deltaSlides) *
              (1 + (Math.abs(deltaSlides) - 1) * 0.3);
          }
          pos = drag.startPos + deltaSlides;
          renderBlend();
          if (event.cancelable) event.preventDefault();
        });
        function endDrag(event, cancelled) {
          if (!drag || event.pointerId !== drag.id) return;
          var wasHorizontal = drag.horizontal;
          var startIndex = drag.startIndex;
          var startPos = drag.startPos;
          var velocity = wasHorizontal && !cancelled ? dragVelocity(event) : 0;
          drag = null;
          dragging = false;
          el.classList.remove('dragging');
          if (!wasHorizontal) {
            /* Ketukan yang mengambil alih transisi: selesaikan ke slide
               terdekat supaya tidak berhenti di tengah gradasi. */
            if (Math.abs(pos - Math.round(pos)) > 0.0001) {
              animateSpotlightTo(Math.round(pos), 420);
            } else {
              renderBlend();
            }
            scheduleAuto(8000);
            return;
          }
          suppressClick = true;
          setTimeout(function () { suppressClick = false; }, 0);

          var width = el.clientWidth || 1;
          var projectedDelta = (pos - startPos) - velocity * 170 / width;
          var direction = 0;
          if (!cancelled && projectedDelta >= 0.18) direction = 1;
          else if (!cancelled && projectedDelta <= -0.18) direction = -1;
          var target = startIndex + direction;
          var distance = Math.abs(target - pos);
          var duration = clamp(
            220 + distance * 400 - Math.abs(velocity) * 60, 220, 620
          );
          animateSpotlightTo(target, cancelled ? Math.max(duration, 360) : duration);
          scheduleAuto(12000);
        }
        el.addEventListener('pointerup', function (event) { endDrag(event, false); });
        el.addEventListener('pointercancel', function (event) { endDrag(event, true); });
        el.addEventListener('click', function (event) {
          if (!suppressClick) return;
          event.preventDefault();
          event.stopPropagation();
          suppressClick = false;
        }, true);
        el.addEventListener('dragstart', function (event) { event.preventDefault(); });
      }

      renderBlend();
      scheduleAuto(8000);

      /* Overscroll di puncak: seluruh hero (poster, judul, meta,
         tombol, dots) ikut membesar seperti Android/Nuvio. */
      var pullStartY = null;
      el.addEventListener('touchstart', function (event) {
        pullStartY = window.scrollY <= 0 ? event.touches[0].clientY : null;
      }, { passive: true });
      el.addEventListener('touchmove', function (event) {
        if (pullStartY == null) return;
        var dy = event.touches[0].clientY - pullStartY;
        if (dy > 0 && window.scrollY <= 0) {
          var scale = 1 + Math.min(dy, 220) / 220 * 0.14;
          el.style.transform = 'scale(' + scale.toFixed(3) + ')';
        }
      }, { passive: true });
      ['touchend', 'touchcancel'].forEach(function (name) {
        el.addEventListener(name, function () {
          pullStartY = null;
          el.style.transition = 'transform .45s cubic-bezier(.22,1,.36,1)';
          el.style.transform = '';
          setTimeout(function () { el.style.transition = ''; }, 480);
        }, { passive: true });
      });
    }

    await ensureManifests();
    if (seq !== renderSeq) return;

    var cats = catalogList().filter(function (entry) {
      return !catalogNeedsExtra(entry.catalog);
    });
    var container = document.getElementById('catalogs');
    if (!container) return;

    if (!cats.length) {
      container.innerHTML =
        '<div class="empty-state"><h2>Belum ada katalog</h2>' +
        '<p>Tidak ada add-on katalog yang terpasang, jadi belum ada yang bisa ditampilkan. ' +
        'Pasang add-on pertamamu untuk mulai.</p>' +
        '<a class="btn btn-primary" href="#/addons">Pasang add-on</a></div>';
      return;
    }

    container.innerHTML = cats.map(catalogSectionHTML).join('');
    container.querySelectorAll('[data-see-all]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        discoverState.type = link.getAttribute('data-see-all-type') || 'movie';
        discoverState.catalogKey = link.getAttribute('data-see-all');
        discoverState.genre = '';
        discoverState.loaded = false;
        discoverState.metas = [];
        if (window.matchMedia('(max-width: 860px)').matches) {
          event.preventDefault();
          location.hash = '#/search';
        }
      });
    });
    var spotlightBuilt = false;
    var forYouMetas = [];
    function refreshForYou() {
      var slot = document.getElementById('foryou-slot');
      if (slot && seq === renderSeq) slot.innerHTML = forYouRowHTML(forYouMetas);
    }
    var pending = cats.length;
    var visible = cats.length;
    function catalogSettled(wasVisible) {
      if (!wasVisible) visible--;
      pending--;
      if (pending === 0 && visible === 0 && seq === renderSeq) {
        container.innerHTML =
          '<div class="empty-state"><h2>Katalog kosong</h2>' +
          '<p>Add-on katalog yang terpasang tidak mengembalikan judul apa pun saat ini. ' +
          'Coba lagi nanti, atau pasang add-on katalog lain.</p>' +
          '<a class="btn btn-primary" href="#/addons">Ke halaman Add-on</a></div>';
      }
    }
    cats.forEach(function (entry, i) {
      var sectionEl = container.querySelector('[data-catalog-index="' + i + '"]');
      var cat = entry.catalog;
      var url = baseOf(entry.addon.manifestUrl) + '/catalog/' + cat.type + '/' + cat.id + '.json';
      fetchJSON(url).then(function (data) {
        if (seq !== renderSeq) return;
        if (showSpotlight && !spotlightBuilt && data && data.metas && data.metas.length) {
          spotlightBuilt = true;
          var heroMetas = data.metas.filter(function (m) {
            return m && m.background && m.id;
          }).slice(0, 5);
          Promise.race([
            Promise.all(heroMetas.map(function (m) {
              return fetchMetaMerged(m.type || entry.catalog.type, m.id)
                .then(function (full) {
                  return full ? Object.assign({}, m, full, {
                    background: m.background, logo: (full && full.logo) || m.logo
                  }) : m;
                }).catch(function () { return m; });
            })),
            new Promise(function (resolve) {
              setTimeout(function () { resolve(heroMetas); }, 1800);
            })
          ]).then(function (enriched) {
            if (seq === renderSeq) buildSpotlight(enriched);
          });
        }
        if (data && data.metas) {
          data.metas.forEach(function (m) {
            forYouMetas.push(Object.assign({}, m,
              { type: m.type || entry.catalog.type }));
          });
          refreshForYou();
        }
        catalogSettled(fillCatalogSection(sectionEl, entry, data && data.metas));
      }).catch(function () {
        if (seq !== renderSeq) return;
        sectionEl.querySelector('.catalog-body').innerHTML =
          '<p class="inline-error">Katalog dari ' + esc(entry.addon.manifest.name) +
          ' tidak bisa dimuat. Add-on-nya mungkin sedang tidak terjangkau.</p>';
        catalogSettled(true);
      });
    });
  }

  /* ---------------- View: Pencarian ---------------- */

  async function viewSearch(query) {
    var seq = ++renderSeq;
    setActiveNav('search');
    var input = document.getElementById('search-input');
    if (input && input.value !== query) input.value = query;

    app.innerHTML =
      '<section class="search-hero">' +
      '<p class="eyebrow">Pencarian</p>' +
      '<h1 class="page-title">Cari film atau series</h1>' +
      '<form id="page-search-form" class="page-search-form" role="search">' +
      '<svg class="page-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/></svg>' +
      '<input id="page-search-input" type="search" value="' + esc(query) + '" ' +
      'placeholder="Cari judul, atau tempel tautan…" autocomplete="off" enterkeyhint="search" ' +
      'aria-label="Cari film atau series, atau tempel tautan manifest dan video">' +
      '<button type="submit" class="page-search-submit">Cari</button>' +
      '</form>' +
      '<p class="search-hero-hint">Bisa juga tempel tautan manifest add-on atau tautan video langsung.</p>' +
      ((settings().searchHistory || []).length && !query.trim()
        ? '<div class="search-history">' +
          (settings().searchHistory || []).map(function (h) {
            return '<button type="button" class="search-history-chip" data-history="' +
              esc(h) + '">' + esc(h) + '</button>';
          }).join('') +
          '<button type="button" class="search-history-chip" id="search-history-clear">Hapus riwayat</button></div>'
        : '') +
      (query.trim()
        ? '<div class="search-history" role="tablist" aria-label="Filter hasil">' +
          [['all', 'Semua'], ['movie', 'Film'], ['series', 'Serial']].map(function (pair) {
            return '<button type="button" class="search-filter-chip' +
              ((window.__joySearchFilter || 'all') === pair[0] ? ' active' : '') +
              '" data-search-filter="' + pair[0] + '">' + pair[1] + '</button>';
          }).join('') + '</div>'
        : '') +
      '</section>' +
      (query.trim()
        ? '<h2 class="section-title search-results-title">Hasil untuk “' + esc(query) + '”</h2>' +
          '<div id="search-results">' + skeletonRow() + '</div>'
        : '<div id="search-results"></div>') +
      discoverHTML('h2');

    var pageForm = document.getElementById('page-search-form');
    var pageInput = document.getElementById('page-search-input');
    pageForm.addEventListener('submit', function (event) {
      event.preventDefault();
      var q = pageInput.value.trim();
      if (!q) { pageInput.focus(); return; }
      var target = '#/search/' + encodeURIComponent(q);
      if (location.hash === target) route();
      else location.hash = target;
    });

    app.querySelectorAll('[data-history]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        location.hash = '#/search/' +
          encodeURIComponent(chip.getAttribute('data-history'));
      });
    });
    var clearHist = document.getElementById('search-history-clear');
    if (clearHist) clearHist.addEventListener('click', function () {
      updateSettings({ searchHistory: [] });
      route();
    });
    app.querySelectorAll('[data-search-filter]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        window.__joySearchFilter = chip.getAttribute('data-search-filter');
        route();
      });
    });
    if (query.trim() && !/^https?:\/\//i.test(query.trim())) {
      var hist = (settings().searchHistory || [])
        .filter(function (h) { return h !== query.trim(); });
      hist.unshift(query.trim());
      updateSettings({ searchHistory: hist.slice(0, 10) });
    }

    // Jelajah tetap tersedia di bawah pencarian, tanpa menunggu hasil cari.
    mountDiscover(seq);

    if (!query.trim()) return;

    var trimmedQuery = query.trim();
    var isHttpUrl = /^https?:\/\/\S+$/i.test(trimmedQuery);
    var isManifestUrl = isHttpUrl && /\.json(\?|#|$)/i.test(trimmedQuery);
    var isVideoUrl = isHttpUrl && /\.(mp4|m3u8|webm|mov)(\?|#|$)/i.test(trimmedQuery);
    if (isManifestUrl || isVideoUrl) {
      var offerEl = document.getElementById('search-results');
      offerEl.innerHTML =
        '<div class="empty-state"><h2>' +
        (isManifestUrl ? 'Ini tautan manifest add-on' : 'Ini tautan video langsung') + '</h2>' +
        '<p class="addon-url">' + esc(trimmedQuery) + '</p>' +
        (isManifestUrl
          ? '<button type="button" class="btn btn-primary" id="search-install-addon">Pasang add-on ini</button>'
          : '<button type="button" class="btn btn-primary" id="search-play-url">Putar sekarang</button>') +
        '<p class="form-status" id="search-offer-status" role="status" aria-live="polite"></p></div>';
      var installBtn = document.getElementById('search-install-addon');
      if (installBtn) {
        installBtn.addEventListener('click', async function () {
          installBtn.disabled = true;
          installBtn.textContent = 'Memasang…';
          var result = await installAddonFromUrl(trimmedQuery);
          var statusEl = document.getElementById('search-offer-status');
          if (statusEl) {
            statusEl.textContent = result.message;
            statusEl.className = 'form-status ' + (result.ok ? 'ok' : 'error');
          }
          if (result.ok) toast(result.message);
          installBtn.disabled = false;
          installBtn.textContent = 'Pasang add-on ini';
        });
      }
      var playBtn = document.getElementById('search-play-url');
      if (playBtn) {
        playBtn.addEventListener('click', function () {
          playerState = {
            stream: { url: trimmedQuery, name: 'Tautan langsung' },
            type: 'movie',
            videoId: '',
            contextTitle: 'Tautan langsung',
            meta: null,
            episode: null,
            resumeAt: 0,
            backHash: '#/'
          };
          location.hash = '#/player';
        });
      }
      return;
    }

    await ensureManifests();
    if (seq !== renderSeq) return;

    var cats = catalogList().filter(function (entry) { return catalogHasSearch(entry.catalog); });
    var container = document.getElementById('search-results');
    if (!container) return;

    if (!cats.length) {
      container.innerHTML =
        '<div class="empty-state"><h2>Tidak ada add-on pencarian</h2>' +
        '<p>Add-on yang terpasang tidak menyediakan pencarian. Pasang add-on katalog yang mendukung pencarian, misalnya Cinemeta.</p>' +
        '<a class="btn btn-primary" href="#/addons">Ke halaman Add-on</a></div>';
      return;
    }

    var results = await Promise.all(cats.map(function (entry) {
      var cat = entry.catalog;
      var url = baseOf(entry.addon.manifestUrl) + '/catalog/' + cat.type + '/' + cat.id +
        '/search=' + encodeURIComponent(query) + '.json';
      return fetchJSON(url).then(function (data) {
        return { entry: entry, metas: (data && data.metas) || [] };
      }).catch(function () {
        return { entry: entry, metas: null };
      });
    }));
    if (seq !== renderSeq) return;

    var typeFilter = window.__joySearchFilter || 'all';
    var nonEmpty = results.filter(function (r) {
      return r.metas && r.metas.length &&
        (typeFilter === 'all' || r.entry.catalog.type === typeFilter);
    });
    if (!nonEmpty.length) {
      container.innerHTML =
        '<div class="empty-state"><h2>Tidak ada hasil</h2>' +
        '<p>Tidak ada judul yang cocok dengan “' + esc(query) + '” di add-on yang terpasang. ' +
        'Coba kata kunci lain, atau periksa ejaannya.</p></div>';
      return;
    }

    container.innerHTML = nonEmpty.map(function (r) {
      var cat = r.entry.catalog;
      var entrance = posterEntranceBatch(
        'search:' + trimmedQuery + ':' + catalogKeyOf(r.entry));
      return '<section class="catalog-section">' +
        '<div class="catalog-head"><h2 class="catalog-title">' +
        esc(cleanCatalogTitle(cat.name || cat.id)) + '</h2></div>' +
        '<div class="poster-grid">' +
        r.metas.map(function (m) {
          return posterCard(m, cat.type,
            entrance((m.type || cat.type) + ':' + m.id));
        }).join('') +
        '</div></section>';
    }).join('');
  }

  /* ---------------- View: Jelajah ---------------- */

  var discoverState = {
    type: 'movie',
    catalogKey: null,
    genre: '',
    skip: 0,
    metas: [],
    exhausted: false,
    loaded: false
  };

  function shortCatalogName(entry) {
    return cleanCatalogTitle(entry.catalog.name || entry.catalog.id)
      .replace(/\s*[\u00b7|]\s*[^\u00b7|]+$/,'').trim();
  }
  function discoverRank(entry) {
    var n = shortCatalogName(entry).toLowerCase();
    if (/popular/.test(n)) return 0;
    if (/trending/.test(n)) return 1;
    if (/top rated/.test(n)) return 2;
    if (/by year/.test(n)) return 3;
    return 99;
  }
  function discoverCatalogs(type) {
    var all = catalogList().filter(function (entry) {
      if (entry.catalog.type !== type) return false;
      // Katalog yang mewajibkan extra selain genre (mis. search) tidak bisa dijelajahi.
      return !extraList(entry.catalog).some(function (e) {
        return e.isRequired && e.name !== 'genre';
      });
    });
    var kept = all.filter(function (e) { return discoverRank(e) < 99; });
    return (kept.length ? kept : all).sort(function (a, b) {
      return discoverRank(a) - discoverRank(b);
    });
  }

  function catalogKeyOf(entry) {
    return entry.addon.manifestUrl + '|' + entry.catalog.type + '|' + entry.catalog.id;
  }

  function genreOptionsOf(cat) {
    var defs = Array.isArray(cat.extra) ? cat.extra : [];
    for (var i = 0; i < defs.length; i++) {
      var d = defs[i];
      if (d && typeof d === 'object' && d.name === 'genre' && Array.isArray(d.options)) {
        return d.options;
      }
    }
    return [];
  }

  function catalogSupportsSkip(cat) {
    if (extraList(cat).some(function (e) { return e.name === 'skip'; })) return true;
    return Array.isArray(cat.extraSupported) && cat.extraSupported.indexOf('skip') !== -1;
  }

  function discoverHTML(headingTag) {
    var tag = headingTag === 'h2' ? 'h2' : 'h1';
    return '<section class="discover-section" aria-label="' + t('discover') + '">' +
      '<' + tag + ' class="page-title">' + t('discover') + '</' + tag + '>' +
      '<div class="discover-pills">' +
      '<button type="button" class="discover-pill" id="disc-type-pill"></button>' +
      '<button type="button" class="discover-pill" id="disc-catalog-pill"></button>' +
      '<button type="button" class="discover-pill" id="disc-genre-pill"></button>' +
      '</div>' +
      '<div id="discover-results"><p class="inline-note">…</p></div>' +
      '<div id="disc-sheet" class="disc-sheet" hidden></div>' +
      '</section>';
  }

  async function viewDiscover() {
    var seq = ++renderSeq;
    setActiveNav('discover');
    app.innerHTML = discoverHTML('h1');
    await mountDiscover(seq);
  }

  async function mountDiscover(seq) {

    var resultsEl = document.getElementById('discover-results');
    var sheet = document.getElementById('disc-sheet');
    var entries = [];
    var genreFallback = [];
    function pillLabel(id, text) {
      var el = document.getElementById(id);
      if (el) el.innerHTML = esc(text) + ' <span aria-hidden="true">▾</span>';
    }
    function openSheet(title, options, current, onPick) {
      sheet.hidden = false;
      sheet.innerHTML = '<div class="disc-sheet-card"><h2>' + esc(title) +
        '</h2>' + options.map(function (o) {
          return '<button type="button" class="disc-sheet-item' +
            (o.value === current ? ' active' : '') + '" data-value="' +
            esc(o.value) + '">' + esc(o.label) +
            (o.value === current ? '<span>✓</span>' : '') + '</button>';
        }).join('') + '</div>';
      sheet.querySelectorAll('[data-value]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          sheet.hidden = true;
          onPick(btn.getAttribute('data-value'));
        });
      });
      sheet.onclick = function (e) { if (e.target === sheet) sheet.hidden = true; };
    }
    function syncTypeButtons() {
      pillLabel('disc-type-pill',
        discoverState.type === 'movie' ? t('movie') : t('series'));
    }

    function currentEntry() {
      return entries.filter(function (e) {
        return catalogKeyOf(e) === discoverState.catalogKey;
      })[0] || entries[0] || null;
    }

    function syncGenreOptions(entry) {
      var options = entry ? genreOptionsOf(entry.catalog) : [];
      if (!options.length) options = genreFallback;
      var genreRequired = !!(entry && extraList(entry.catalog).some(function (e) {
        return e.name === 'genre' && e.isRequired;
      }));
      if (options.indexOf(discoverState.genre) === -1) {
        discoverState.genre = genreRequired && options.length ? options[0] : '';
      }
      pillLabel('disc-genre-pill', discoverState.genre || t('allGenres'));
      discoverState.genreOptions = options;
      discoverState.genreRequired = genreRequired;
    }

    function syncCatalogOptions() {
      entries = discoverCatalogs(discoverState.type);
      if (!entries.length) { pillLabel('disc-catalog-pill', '—'); return; }
      var entry = currentEntry();
      discoverState.catalogKey = catalogKeyOf(entry);
      pillLabel('disc-catalog-pill', shortCatalogName(entry));
      syncGenreOptions(entry);
    }

    function renderGrid() {
      var metas = discoverState.metas;
      if (discoverState.genre &&
          !genreOptionsOf((currentEntry() || {}).catalog || {}).length) {
        metas = metas.filter(function (m) {
          var gs = m.genres || m.genre || [];
          if (!Array.isArray(gs)) gs = [gs];
          return gs.some(function (g) {
            return String(g && g.name || g).toLowerCase() ===
              discoverState.genre.toLowerCase();
          });
        });
      }
      discoverState.displayMetas = metas;
      if (!metas.length) {
        resultsEl.innerHTML = '<p class="inline-note">Tidak ada judul di katalog ini.</p>';
        return;
      }
      var entry = currentEntry();
      var canLoadMore = !!(entry && catalogSupportsSkip(entry.catalog) && !discoverState.exhausted);
      var entrance = posterEntranceBatch('discover:' + [
        discoverState.type,
        discoverState.catalogKey || '',
        discoverState.genre || ''
      ].join('|'));
      resultsEl.innerHTML =
        '<div class="poster-grid">' +
        metas.map(function (m) {
          return posterCard(m, discoverState.type,
            entrance((m.type || discoverState.type) + ':' + m.id));
        }).join('') +
        '</div>' +
        (canLoadMore
          ? '<div class="load-more-wrap"><button type="button" class="btn" id="discover-more">Muat lagi</button></div>'
          : '');
      var moreBtn = document.getElementById('discover-more');
      if (moreBtn) {
        moreBtn.addEventListener('click', function () { loadPage(true); });
      }
    }

    async function loadPage(append) {
      var entry = currentEntry();
      if (!entry) {
        resultsEl.innerHTML =
          '<div class="empty-state"><h2>Belum ada katalog</h2>' +
          '<p>Tidak ada add-on katalog untuk tipe ini. Pasang add-on katalog seperti Cinemeta di halaman Add-on.</p>' +
          '<a class="btn btn-primary" href="#/addons">Pasang add-on</a></div>';
        return;
      }
      if (!append) {
        discoverState.skip = 0;
        discoverState.metas = [];
        discoverState.exhausted = false;
        var skeletonCards = '';
        for (var i = 0; i < 12; i++) {
          skeletonCards += '<div><div class="skeleton-poster"></div>' +
            '<div class="skeleton-line"></div><div class="skeleton-line short"></div></div>';
        }
        resultsEl.innerHTML = '<div class="skeleton-grid" aria-hidden="true">' + skeletonCards + '</div>';
      } else {
        var btn = document.getElementById('discover-more');
        if (btn) { btn.disabled = true; btn.textContent = 'Memuat…'; }
      }
      var cat = entry.catalog;
      var extras = [];
      if (discoverState.genre) extras.push('genre=' + encodeURIComponent(discoverState.genre));
      if (discoverState.skip > 0) extras.push('skip=' + discoverState.skip);
      var url = baseOf(entry.addon.manifestUrl) + '/catalog/' + cat.type + '/' + cat.id +
        (extras.length ? '/' + extras.join('&') : '') + '.json';
      try {
        var data = await fetchJSON(url);
        if (seq !== renderSeq) return;
        var metas = (data && data.metas) || [];
        if (!metas.length) discoverState.exhausted = true;
        var seen = {};
        discoverState.metas.forEach(function (m) { seen[m.id] = true; });
        metas.forEach(function (m) {
          if (m && m.id && !seen[m.id]) {
            discoverState.metas.push(m);
            seen[m.id] = true;
          }
        });
        discoverState.skip = discoverState.metas.length;
        var gset = {};
        discoverState.metas.forEach(function (m) {
          var gs = m.genres || m.genre || [];
          if (!Array.isArray(gs)) gs = [gs];
          gs.forEach(function (g) {
            var name = String(g && g.name || g || '').trim();
            if (name) gset[name] = true;
          });
        });
        genreFallback = Object.keys(gset).sort();
        syncGenreOptions(entry);
        discoverState.loaded = true;
        renderGrid();
      } catch (e) {
        if (seq !== renderSeq) return;
        if (append) {
          renderGrid();
          toast('Gagal memuat judul berikutnya. Coba lagi.');
        } else {
          resultsEl.innerHTML =
            '<div class="empty-state"><h2>Katalog tidak bisa dimuat</h2>' +
            '<p>Add-on ' + esc(entry.addon.manifest.name) + ' tidak terjangkau saat ini. ' +
            'Coba lagi nanti, atau pilih katalog lain.</p>' +
            '<button type="button" class="btn btn-primary" id="discover-retry">Coba lagi</button></div>';
          var retry = document.getElementById('discover-retry');
          if (retry) {
            retry.addEventListener('click', function () { loadPage(false); });
          }
        }
      }
    }

    document.getElementById('disc-type-pill').addEventListener('click', function () {
      openSheet(t('chooseType'), [
        { value: 'movie', label: t('movie') },
        { value: 'series', label: t('series') }
      ], discoverState.type, function (type) {
        if (type === discoverState.type && discoverState.loaded) return;
        discoverState.type = type;
        discoverState.catalogKey = null;
        discoverState.genre = '';
        discoverState.loaded = false;
        syncTypeButtons(); syncCatalogOptions(); loadPage(false);
      });
    });
    document.getElementById('disc-catalog-pill').addEventListener('click', function () {
      openSheet(t('chooseCatalog'), entries.map(function (entry) {
        return { value: catalogKeyOf(entry), label: shortCatalogName(entry) };
      }), discoverState.catalogKey, function (key) {
        discoverState.catalogKey = key;
        discoverState.genre = '';
        discoverState.loaded = false;
        syncCatalogOptions(); loadPage(false);
      });
    });
    document.getElementById('disc-genre-pill').addEventListener('click', function () {
      var options = discoverState.genreOptions || [];
      var opts = (discoverState.genreRequired ? [] :
        [{ value: '', label: t('allGenres') }]).concat(
        options.map(function (g) { return { value: g, label: g }; }));
      openSheet(t('chooseGenre'), opts, discoverState.genre, function (g) {
        discoverState.genre = g;
        discoverState.loaded = false;
        syncGenreOptions(currentEntry());
        if (genreOptionsOf((currentEntry() || {}).catalog || {}).length) {
          loadPage(false);
        } else renderGrid();
      });
    });

    syncTypeButtons();
    await ensureManifests();
    if (seq !== renderSeq) return;
    syncCatalogOptions();
    if (discoverState.loaded && discoverState.metas.length) renderGrid();
    else loadPage(false);
  }

  /* ---------------- View: Detail ---------------- */

  function formatDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  }


  function findTrailerUrl(meta) {
    if (!meta) return '';
    var trailers = meta.trailers || meta.trailerStreams || [];
    if (Array.isArray(trailers)) {
      for (var i = 0; i < trailers.length; i++) {
        var t = trailers[i];
        if (!t) continue;
        var source = t.source || t.ytId || t.youtubeId || '';
        if (source && /^[A-Za-z0-9_-]{6,}$/.test(source)) {
          return 'https://www.youtube.com/watch?v=' + source;
        }
        if (t.url && /youtube\.com|youtu\.be/.test(t.url)) return t.url;
      }
    }
    if (Array.isArray(meta.links)) {
      for (var j = 0; j < meta.links.length; j++) {
        var link = meta.links[j];
        if (link && link.url && /youtube\.com\/watch|youtu\.be\//.test(link.url)) return link.url;
      }
    }
    return '';
  }

  function creditName(entry) {
    if (!entry) return '';
    return typeof entry === 'string' ? entry : (entry.name || entry.title || '');
  }

  function creditLinks(names) {
    var list = Array.isArray(names) ? names : (names ? [names] : []);
    return list.map(creditName).filter(Boolean).map(function (name) {
      return '<a class="credit-link" href="#/search/' + encodeURIComponent(name) + '">' +
        esc(name) + '</a>';
    }).join(', ');
  }

  function normalizeCast(meta) {
    if (!meta) return [];
    var raw = meta.cast ||
      (meta.app_extras && meta.app_extras.cast) ||
      (meta.credits && meta.credits.cast) || [];
    if (!Array.isArray(raw)) raw = [raw];
    return raw.map(function (entry) {
      if (!entry) return null;
      if (typeof entry === 'string') return { name: entry, character: '', photo: '' };
      var photo = entry.photo || entry.profile_path || entry.profilePath ||
        entry.image || entry.avatar || entry.picture || '';
      if (photo && photo.charAt(0) === '/') {
        photo = 'https://image.tmdb.org/t/p/w185' + photo;
      }
      return {
        name: entry.name || entry.title || '',
        character: entry.character || entry.role || '',
        photo: photo
      };
    }).filter(function (c) { return c && c.name; });
  }

  function castRowHTML(cast) {
    if (!cast.length) return '';
    return '<h3 class="cast-title">Pemeran</h3><div class="cast-row">' +
      cast.slice(0, 20).map(function (person) {
        var initials = person.name.split(/\s+/).slice(0, 2)
          .map(function (w) { return w.charAt(0); }).join('').toUpperCase();
        return '<a class="cast-card" href="#/search/' +
          encodeURIComponent(person.name) + '">' +
          '<span class="cast-photo">' +
          '<span class="cast-initials" aria-hidden="true">' + esc(initials) + '</span>' +
          (person.photo
            ? '<img src="' + esc(person.photo) + '" alt="Foto ' + esc(person.name) +
              '" loading="lazy" decoding="async" fetchpriority="low" onerror="this.remove()">'
            : '') +
          '</span>' +
          '<span class="cast-name">' + esc(person.name) + '</span>' +
          (person.character
            ? '<span class="cast-character">' + esc(person.character) + '</span>'
            : '') +
          '</a>';
      }).join('') + '</div>';
  }

  function episodeObject(video) {
    if (!video) return null;
    return {
      id: video.id,
      season: video.season,
      episode: video.episode,
      title: video.title || video.name || ''
    };
  }

  function sortedEpisodes(meta) {
    return ((meta && meta.videos) || []).slice().sort(function (a, b) {
      return (a.season || 0) - (b.season || 0) ||
        (a.episode || 0) - (b.episode || 0);
    });
  }

  // Sasaran tombol Putar: episode yang sedang berjalan dari progres,
  // kalau tidak ada episode berikutnya yang belum ditonton, kalau belum
  // ada data sama sekali episode pertama.
  function playTargetFor(meta, type) {
    var videos = sortedEpisodes(meta);
    if (type !== 'series' || !videos.length) {
      return { videoId: meta.id, episode: null, label: 'Putar' };
    }
    var regular = videos.filter(function (v) { return (v.season || 0) !== 0; });
    var pool = regular.length ? regular : videos;

    var progress = null;
    Object.keys(userData.progress).forEach(function (key) {
      var p = userData.progress[key];
      if (!p || p.id !== meta.id || p.type !== type) return;
      var known = videos.some(function (v) { return v.id === p.videoId; });
      if (known && (!progress || (p.updatedAt || 0) > (progress.updatedAt || 0))) {
        progress = p;
      }
    });
    if (progress) {
      var current = videos.filter(function (v) { return v.id === progress.videoId; })[0];
      return {
        videoId: current.id,
        episode: episodeObject(current),
        label: 'Lanjutkan ' + episodeLabel(current.season, current.episode)
      };
    }

    var anyWatched = pool.some(function (v) { return isWatched(v.id); });
    var next = pool.filter(function (v) { return !isWatched(v.id); })[0];
    if (anyWatched && next) {
      return {
        videoId: next.id,
        episode: episodeObject(next),
        label: 'Putar ' + episodeLabel(next.season, next.episode)
      };
    }
    return { videoId: pool[0].id, episode: episodeObject(pool[0]), label: 'Putar ' + episodeLabel(pool[0].season, pool[0].episode) };
  }

  // Stream tidak lagi tampil di detail: klik Putar/episode membuka
  // layar Pilih Server tersendiri, baru dari sana masuk player.
  function openServerPicker(meta, type, videoId, episode, opts) {
    opts = opts || {};
    var epText = episode
      ? episodeLabel(episode.season, episode.episode) +
        (episode.title ? ' · ' + episode.title : '')
      : '';
    serverPickerState = {
      type: type,
      videoId: videoId,
      heading: meta.name || 'Tanpa judul',
      subheading: epText,
      title: (meta.name || 'Tanpa judul') + (epText ? ' — ' + epText : ''),
      meta: Object.assign({}, metaSnapshot(meta, type), { videos: meta.videos || [] }),
      episode: episode || null,
      lastStream: null,
      restoreLastStream: false,
      scrollY: 0,
      streamCache: null,
      resumeAt: opts.resumeAt || 0,
      backHash: opts.backHash || ('#/detail/' + encodeURIComponent(type) + '/' +
        encodeURIComponent(meta.id))
    };
    if (location.hash === '#/pilih-server') route();
    else location.hash = '#/pilih-server';
  }

  function viewServerPicker() {
    var seq = ++renderSeq;
    setActiveNav('home');
    if (!serverPickerState) {
      location.hash = '#/';
      return;
    }
    var state = serverPickerState;
    var backdrop = (state.meta && (state.meta.background || state.meta.poster)) || '';
    var ep = state.episode;
    app.innerHTML =
      '<section class="server-picker">' +
      (backdrop
        ? '<div class="server-backdrop"><img src="' + esc(backdrop) + '" alt="" ' +
          'loading="lazy" decoding="async" onerror="this.parentNode.remove()">' +
          '<div class="server-backdrop-shade"></div>' +
          '<div class="server-backdrop-text">' +
          (ep && ep.season != null
            ? '<p class="server-backdrop-se">S' + ep.season + ' E' + ep.episode + '</p>' : '') +
          '<h1 class="server-backdrop-title">' +
          esc((ep && ep.title) || state.heading) + '</h1>' +
          (ep && ep.title
            ? '<p class="server-backdrop-series">' + esc(state.heading) + '</p>' : '') +
          (state.resumeAt > 5
            ? '<span class="server-resume-pill">\u25B6 Lanjutkan dari ' +
              formatClock(state.resumeAt) + '</span>' : '') +
          '</div></div>'
        : '') +
      '<button type="button" class="btn server-back" id="server-back">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>' +
      (state.backHash === '#/library' ? 'Kembali ke Pustaka' : 'Kembali ke Detail') + '</button>' +
      '<p class="eyebrow">Pilih Server</p>' +
      '<h1 class="page-title server-title">' + esc(state.heading) + '</h1>' +
      (state.subheading
        ? '<p class="server-subtitle">' + esc(state.subheading) + '</p>'
        : '') +
      '<p class="page-sub">Pilih server untuk mulai memutar.</p>' +
      '<div id="source-chips" class="source-chips"></div>' +
      '<p id="server-loading-note" class="server-loading-note" hidden></p>' +
      '<div id="streams" class="server-streams"></div>' +
      '</section>';
    document.getElementById('server-back').addEventListener('click', function () {
      location.hash = state.backHash;
    });
    loadStreams(state.type, state.videoId, {
      title: state.title,
      meta: state.meta,
      episode: state.episode
    }, seq);
  }

  function metaExtras(meta) { return meta.app_extras || meta.appExtras || {}; }
  function metaList(meta, keys) {
    var ex = metaExtras(meta);
    for (var i = 0; i < keys.length; i++) {
      var v = meta[keys[i]] || ex[keys[i]];
      if (Array.isArray(v) && v.length) return v;
    }
    return [];
  }
  function posterRowHTML(title, items, type) {
    var list = (items || []).filter(function (x) { return x && (x.id || x.name); });
    if (!list.length) return '';
    return '<section class="detail-section"><h2 class="section-title">' + esc(title) +
      '</h2><div class="poster-row detail-poster-row">' + list.map(function (x) {
        var t = x.type || type || 'movie';
        var yr = x.releaseInfo || x.year || '';
        return '<a class="poster-card" href="#/detail/' + encodeURIComponent(t) + '/' +
          encodeURIComponent(x.id || '') + '"><span class="poster-frame">' +
          (x.poster ? '<img src="' + esc(x.poster) + '" alt="" loading="lazy" onerror="this.remove()">' : '') +
          '<span class="poster-fallback">' + esc(x.name || '?') + '</span></span>' +
          '<span class="poster-name">' + esc(x.name || '') + '</span>' +
          (yr ? '<span class="poster-year">' + esc(String(yr)) + '</span>' : '') + '</a>';
      }).join('') + '</div></section>';
  }
  function collectionItems(meta) {
    var ex = metaExtras(meta);
    var c = meta.belongs_to_collection || meta.collection ||
      ex.belongs_to_collection || ex.collection;
    if (!c) return [];
    if (Array.isArray(c)) return c;
    return c.parts || c.items || [];
  }
  function trailerItems(meta) {
    var list = metaList(meta, ['trailers', 'trailerStreams']);
    var out = list.map(function (t) {
      if (typeof t === 'string') return { name: 'Trailer', url: t };
      return { name: t.name || t.title || 'Trailer', url: t.url || '',
        youtubeId: t.youtubeId || t.ytId || null,
        thumbnail: t.thumbnail || '' };
    }).filter(function (t) { return t.url || t.youtubeId; });
    if (!out.length) {
      var u = findTrailerUrl(meta);
      if (u) out.push({ name: 'Trailer', url: u });
    }
    return out;
  }

  async function viewDetail(type, id) {
    var seq = ++renderSeq;
    setActiveNav('home');
    app.innerHTML = '<p class="inline-note">Memuat detail…</p>';

    await ensureManifests();
    if (seq !== renderSeq) return;

    var providers = addons.filter(function (a) { return supports(a, 'meta', type, id); });
    if (!providers.length) {
      app.innerHTML =
        '<div class="empty-state"><h2>Tidak ada add-on metadata</h2>' +
        '<p>Tidak ada add-on terpasang yang bisa membuka detail judul ini. ' +
        'Pasang add-on katalog/metadata seperti Cinemeta di halaman Add-on.</p>' +
        '<a class="btn btn-primary" href="#/addons">Ke halaman Add-on</a></div>';
      return;
    }

    var meta = null;
    var mergedCast = [];
    for (var i = 0; i < providers.length; i++) {
      try {
        var data = await fetchJSON(baseOf(providers[i].manifestUrl) + '/meta/' + type + '/' + id + '.json');
        if (data && data.meta) {
          if (!meta) meta = data.meta;
          normalizeCast(data.meta).forEach(function (person) {
            var existing = mergedCast.filter(function (c) {
              return c.name.toLowerCase() === person.name.toLowerCase();
            })[0];
            if (!existing) mergedCast.push(person);
            else {
              if (!existing.photo && person.photo) existing.photo = person.photo;
              if (!existing.character && person.character) {
                existing.character = person.character;
              }
            }
          });
          if (mergedCast.some(function (c) { return c.photo; })) break;
        }
      } catch (e) { /* coba provider berikutnya */ }
    }
    if (seq !== renderSeq) return;

    if (!meta) {
      app.innerHTML =
        '<div class="empty-state"><h2>Detail tidak bisa dimuat</h2>' +
        '<p>Add-on metadata tidak terjangkau atau judul ini tidak ditemukan di sana. Coba lagi nanti, atau kembali ke beranda.</p>' +
        '<a class="btn" href="#/">Kembali ke beranda</a></div>';
      return;
    }

    var genres = meta.genres || meta.genre || [];
    var cast = mergedCast.length ? mergedCast : normalizeCast(meta);
    var director = meta.director || [];
    var year = meta.releaseInfo || meta.year || '';
    var snapshot = metaSnapshot(meta, type);
    var trailerUrl = findTrailerUrl(meta);

    var cert = meta.certification || meta.rating || meta.ageRating || '';
    var heroHTML =
      '<section class="detail-hero">' +
      (meta.background ? '<img class="detail-backdrop" src="' + esc(meta.background) + '" alt="" onerror="this.remove()">' : '') +
      '<div class="detail-hero-shade"></div>' +
      '<div class="detail-hero-inner">' +
      (meta.logo
        ? '<img class="detail-logo" src="' + esc(meta.logo) + '" alt="' + esc(meta.name || '') + '" onerror="this.outerHTML=\'<h1 class=&quot;detail-title&quot;>' + esc(meta.name || 'Tanpa judul') + '</h1>\'">'
        : '<h1 class="detail-title">' + esc(meta.name || 'Tanpa judul') + '</h1>') +
      (genres.length ? '<p class="detail-genres">' + esc(genres.join(' \u2022 ')) + '</p>' : '') +
      '<div class="detail-play-row">' +
      '<button type="button" class="btn btn-primary btn-play-main" id="detail-play">' +
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>' +
      '<span id="detail-play-label">Putar</span></button>' +
      '<button type="button" class="btn btn-more" id="detail-more" aria-label="Lainnya">\u2026</button></div>' +
      '<div class="detail-actions" id="detail-actions" hidden>' +
      '<button type="button" class="btn" id="detail-library"></button>' +
      '<button type="button" class="btn" id="detail-watched"></button>' +
      '<button type="button" class="btn" id="detail-share">Bagikan</button>' +
      '</div>' +
      '<div class="detail-meta-line">' +
      (year ? '<span>' + esc(String(year)) + '</span>' : '') +
      (meta.runtime ? '<span>' + esc(meta.runtime) + '</span>' : '') +
      (cert ? '<span class="cert-badge">' + esc(cert) + '</span>' : '') +
      (meta.imdbRating ? '<span class="rating"><img class="imdb-logo" src="imdb.png" alt="IMDb"> ' + esc(meta.imdbRating) + '</span>' : '') +
      '</div>' +
      '</div></section>';

    var aboutHTML = '';
    var hasDirector = Array.isArray(director) ? director.length : !!director;
    var hasCast = cast.length > 0;
    if (meta.description || hasDirector || hasCast) {
      var longDesc = meta.description && meta.description.length > 320;
      aboutHTML = '<section class="about-panel">' +
        (meta.description
          ? '<p class="detail-desc' + (longDesc ? ' clamped' : '') + '" id="detail-desc">' +
            esc(meta.description) + '</p>' +
            (longDesc
              ? '<button type="button" class="desc-toggle" id="desc-toggle">Lihat Selengkapnya</button>'
              : '')
          : '') +
        (hasDirector ? '<p class="detail-credits"><strong>Sutradara:</strong> ' + creditLinks(director) + '</p>' : '') +
        (hasCast ? castRowHTML(cast) : '') +
        '</section>';
    }

    var isSeries = type === 'series' && Array.isArray(meta.videos) && meta.videos.length;
    var trailers = trailerItems(meta);
    var trailerHTML = trailers.length
      ? '<section class="detail-section"><h2 class="section-title">Trailer</h2>' +
        '<div class="trailer-row">' + trailers.map(function (t, i) {
          var thumb = t.thumbnail || (t.youtubeId
            ? 'https://i.ytimg.com/vi/' + t.youtubeId + '/hqdefault.jpg' : '');
          return '<button type="button" class="trailer-card" data-trailer="' + i + '">' +
            '<span class="trailer-frame">' +
            (thumb ? '<img src="' + esc(thumb) + '" alt="" loading="lazy" onerror="this.remove()">' : '') +
            '<span class="trailer-play">\u25B6</span></span>' +
            '<span class="poster-name">' + esc(t.name) + '</span></button>';
        }).join('') + '</div></section>' : '';
    var bottomHTML = posterRowHTML('Collection', collectionItems(meta), 'movie') +
      posterRowHTML('Yang Serupa', metaList(meta, ['similar', 'recommendations', 'related']), type);
    app.innerHTML = heroHTML +
      '<div class="detail-main detail-content">' + aboutHTML + trailerHTML +
      (isSeries ? '<h2 class="section-title">Musim</h2><div id="episodes"></div>' : '') +
      bottomHTML + '</div>';
    // Parallax: poster saja lebih lambat; teks/tombol kecepatan sama.
    var backdropEl = app.querySelector('.detail-backdrop');
    if (backdropEl) {
      var onScroll = function () {
        backdropEl.style.transform = 'translateY(' + Math.min(120, window.scrollY * 0.45) + 'px) scale(1.18)';
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      cleanupView = function () { window.removeEventListener('scroll', onScroll); };
      onScroll();
    }
    var moreBtn = document.getElementById('detail-more');
    if (moreBtn) moreBtn.addEventListener('click', function () {
      var a = document.getElementById('detail-actions');
      if (a) a.hidden = !a.hidden;
    });
    app.querySelectorAll('[data-trailer]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var t = trailers[Number(btn.getAttribute('data-trailer'))];
        var yt = t.youtubeId || ((/[?&]v=([\w-]{6,})/.exec(t.url || '') || [])[1]);
        if (!yt) { window.open(t.url, '_blank', 'noopener'); return; }
        var pop = document.createElement('div');
        pop.className = 'trailer-popup';
        pop.innerHTML = '<div class="trailer-popup-card"><div class="trailer-popup-head">' +
          '<strong>Trailer</strong><span>' + esc(t.name) + '</span>' +
          '<button type="button" aria-label="Tutup">\u00D7</button></div>' +
          '<iframe src="https://www.youtube.com/embed/' + esc(yt) +
          '?autoplay=1&rel=0&playsinline=1" allow="autoplay; encrypted-media" allowfullscreen></iframe></div>';
        pop.addEventListener('click', function (e) {
          if (e.target === pop || e.target.tagName === 'BUTTON') pop.remove();
        });
        document.body.appendChild(pop);
      });
    });

    function refreshDetailButtons() {
      var playLabel = document.getElementById('detail-play-label');
      if (playLabel) playLabel.textContent = playTargetFor(meta, type).label;
      var libBtn = document.getElementById('detail-library');
      var watchedBtn = document.getElementById('detail-watched');
      if (libBtn) {
        libBtn.innerHTML = isInLibrary(type, id)
          ? '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z"/></svg>Di Pustaka'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12a1 1 0 0 1 1 1v17l-7-4.5L5 21V4a1 1 0 0 1 1-1z"/></svg>Tambah ke Pustaka';
        libBtn.classList.toggle('btn-primary', isInLibrary(type, id));
      }
      if (watchedBtn) {
        watchedBtn.innerHTML = isWatched(id)
          ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>Sudah Ditonton'
          : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>Tandai Sudah Ditonton';
        watchedBtn.classList.toggle('btn-primary', isWatched(id));
      }
    }
    activeDetailPlayRefresh = refreshDetailButtons;
    var playBtnEl = document.getElementById('detail-play');
    if (playBtnEl) {
      playBtnEl.addEventListener('click', function () {
        var target = playTargetFor(meta, type);
        openServerPicker(meta, type, target.videoId, target.episode);
      });
    }
    var libBtnEl = document.getElementById('detail-library');
    if (libBtnEl) {
      libBtnEl.addEventListener('click', function () {
        var added = toggleLibrary(snapshot);
        refreshDetailButtons();
        toast(added ? 'Ditambahkan ke Pustaka.' : 'Dihapus dari Pustaka.');
      });
    }
    var watchedBtnEl = document.getElementById('detail-watched');
    if (watchedBtnEl) {
      watchedBtnEl.addEventListener('click', function () {
        var nowWatched = !isWatched(id);
        setWatched({ id: id, type: type, videoId: id }, nowWatched);
        refreshDetailButtons();
        toast(nowWatched ? 'Ditandai sudah ditonton.' : 'Tanda ditonton dihapus.');
      });
    }
    var shareBtn = document.getElementById('detail-share');
    if (shareBtn) {
      shareBtn.addEventListener('click', async function () {
        var url = location.href;
        try {
          await navigator.clipboard.writeText(url);
          toast('Tautan halaman ini disalin.');
        } catch (e) {
          window.prompt('Salin tautan ini:', url);
        }
      });
    }
    var descToggle = document.getElementById('desc-toggle');
    if (descToggle) {
      descToggle.addEventListener('click', function () {
        var descEl = document.getElementById('detail-desc');
        var clamped = descEl.classList.toggle('clamped');
        descToggle.textContent = clamped ? 'Lihat Selengkapnya' : 'Tutup';
      });
    }
    refreshDetailButtons();

    if (isSeries) {
      renderEpisodes(meta, type, seq);
    }
  }

  function renderEpisodes(meta, type, seq) {
    var container = document.getElementById('episodes');
    var seasons = {};
    meta.videos.forEach(function (v) {
      var s = (v.season == null ? 0 : v.season);
      if (!seasons[s]) seasons[s] = [];
      seasons[s].push(v);
    });
    var seasonKeys = Object.keys(seasons).map(Number).sort(function (a, b) { return a - b; });

    container.innerHTML =
      '<div class="season-tabs" role="tablist">' +
      seasonKeys.map(function (s) {
        var ex = metaExtras(meta);
        var posters = meta.seasonPosters || ex.seasonPosters || ex.season_posters || {};
        var sp = posters[s] || posters[String(s)] || meta.poster || '';
        return '<button type="button" class="season-tab season-poster-tab" data-season="' + s + '">' +
          (sp ? '<img src="' + esc(sp) + '" alt="" loading="lazy" onerror="this.remove()">' : '') +
          '<span>' + (s === 0 ? 'Spesial' : 'Musim ' + s) + '</span></button>';
      }).join('') +
      '</div><div class="episode-list"></div>';

    var listEl = container.querySelector('.episode-list');
    var tabs = container.querySelectorAll('.season-tab');

    function selectSeason(season) {
      tabs.forEach(function (t) {
        t.classList.toggle('active', Number(t.getAttribute('data-season')) === season);
      });
      var episodes = seasons[season].slice().sort(function (a, b) {
        return (a.episode || 0) - (b.episode || 0);
      });
      listEl.innerHTML = episodes.map(function (v) {
        var date = formatDate(v.released);
        var watched = isWatched(v.id);
        return '<div class="episode-item" data-episode-id="' + esc(v.id) + '">' +
          '<button type="button" class="episode-main" data-episode-main="' + esc(v.id) + '">' +
          (v.thumbnail
            ? '<span class="episode-thumb"><img src="' + esc(v.thumbnail) +
              '" alt="" loading="lazy" onerror="this.remove()"></span>'
            : '<span class="episode-number">' + esc(v.episode != null ? v.episode : '–') + '</span>') +
          '<span class="episode-body">' +
          '<span class="episode-title">' +
          esc(episodeLabel(v.season, v.episode) + ' · ' + (v.title || v.name || 'Episode ' + (v.episode || ''))) +
          (watched ? ' <span class="watched-badge">✓ Ditonton</span>' : '') + '</span>' +
          '<span class="episode-sub">' +
          esc([date, v.overview || v.description || ''].filter(Boolean).join(' · ')) +
          '</span></span></button>' +
          '<button type="button" class="episode-watched' + (watched ? ' active' : '') +
          '" data-episode-watched="' + esc(v.id) + '" title="' +
          (watched ? 'Hapus tanda ditonton' : 'Tandai sudah ditonton') +
          '" aria-label="' + (watched ? 'Hapus tanda ditonton' : 'Tandai sudah ditonton') + '">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>' +
          '</button></div>';
      }).join('');
      listEl.querySelectorAll('[data-episode-main]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          selectEpisode(btn.closest('.episode-item'), meta, type, seq);
        });
      });
      listEl.querySelectorAll('[data-episode-watched]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var episodeId = btn.getAttribute('data-episode-watched');
          var video = meta.videos.filter(function (v) { return v.id === episodeId; })[0] || {};
          var nowWatched = !isWatched(episodeId);
          setWatched({
            id: meta.id, type: type, videoId: episodeId,
            season: video.season, episode: video.episode
          }, nowWatched);
          selectSeason(season);
          if (activeDetailPlayRefresh) activeDetailPlayRefresh();
          toast(nowWatched ? 'Episode ditandai sudah ditonton.' : 'Tanda ditonton episode dihapus.');
        });
      });
    }

    function selectEpisode(item, metaRef, typeRef) {
      var episodeId = item.getAttribute('data-episode-id');
      var video = metaRef.videos.filter(function (v) { return v.id === episodeId; })[0] || {};
      openServerPicker(metaRef, typeRef, episodeId, episodeObject(video));
    }

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        selectSeason(Number(tab.getAttribute('data-season')));
      });
    });

    var firstSeason = seasonKeys.filter(function (s) { return s !== 0; })[0];
    if (firstSeason == null) firstSeason = seasonKeys[0];
    selectSeason(firstSeason);
  }

  /* ---------------- Stream ---------------- */

  var streamsSeq = 0;

  function loadStreams(type, videoId, context, viewSeq) {
    var mySeq = ++streamsSeq;
    var container = document.getElementById('streams');
    if (!container) return;

    var providers = streamProviders('stream', type, videoId);
    if (!providers.length) {
      var filterBar = document.getElementById('server-filter');
      if (filterBar) filterBar.hidden = true;
      container.innerHTML =
        '<div class="empty-state"><h2>Tidak ada stream ditemukan</h2>' +
        '<p>Judul ini belum bisa diputar karena belum ada add-on stream yang terpasang. ' +
        'Pasang add-on stream kamu di halaman Add-on.</p>' +
        '<a class="btn btn-primary" href="#/addons">Pasang add-on stream</a></div>';
      return;
    }

    var cacheKey = type + '/' + videoId;
    var picker = (serverPickerState && serverPickerState.type === type &&
      serverPickerState.videoId === videoId) ? serverPickerState : null;
    if (picker) picker.context = context;
    if (picker && picker.streamCache && picker.streamCache.key === cacheKey &&
        picker.streamCache.groups.every(function (g) {
          return g && !g.loading && !g.error;
        })) {
      // Cache hanya dipakai bila lengkap; parsial = cari lagi di depan.
      renderStreamGroups();
      return;
    }
    if (picker) {
      picker.streamCache = {
        key: cacheKey,
        groups: providers.map(function (addon) {
          return {
            name: addonName(addon), addonUrl: addon.manifestUrl,
            streams: null, error: false, loading: true
          };
        })
      };
    }
    renderStreamGroups();

    candidateVideoIds(type, videoId,
      picker && picker.meta, picker && picker.episode).then(function (queryIds) {
    providers.forEach(function (addon, i) {
      fetchAllIds(addon, 'stream', type, queryIds).then(function (streams) {
        if (mySeq !== streamsSeq || viewSeq !== renderSeq) return;
        var seen = {};
        streams = streams.filter(function (st) {
          if (!st) return false;
          var k = (st.url || st.infoHash || st.externalUrl || '') + '|' +
            (st.name || '') + '|' + (st.title || st.description || '');
          if (seen[k]) return false; seen[k] = true; return true;
        });
        if (picker && picker.streamCache && picker.streamCache.groups[i]) {
          picker.streamCache.groups[i].streams = sortStreamsByAudio(streams);
          picker.streamCache.groups[i].loading = false;
        }
        renderStreamGroups();
      }).catch(function () {
        if (mySeq !== streamsSeq || viewSeq !== renderSeq) return;
        if (picker && picker.streamCache && picker.streamCache.groups[i]) {
          picker.streamCache.groups[i].streams = [];
          picker.streamCache.groups[i].error = true;
          picker.streamCache.groups[i].loading = false;
        }
        renderStreamGroups();
      });
    });
    });
  }

  // Render daftar server dari state tersimpan. Filter hanya menyembunyikan
  // stream yang terbukti tidak bisa diputar di browser ini; pengaman
  // daftar kosong menampilkan semuanya bila filter akan mengosongkan daftar.
  function streamFingerprint(addonUrl, stream) {
    return (addonUrl || '') + '|' + (stream.name || '') + '|' +
      String(stream.description || stream.title || '').replace(/\s+/g, ' ').trim();
  }

  function renderStreamGroups() {
    var container = document.getElementById('streams');
    var picker = serverPickerState;
    if (!container || !picker || !picker.streamCache) return;
    var groups = picker.streamCache.groups || [];
    var context = picker.context || {
      title: picker.title, meta: picker.meta, episode: picker.episode
    };
    var filterOn = onlyPlayableEnabled();
    var caps = browserStreamCaps();
    var total = 0;
    var hidden = 0;
    var visible = 0;
    var anyError = false;
    var allLoaded = true;

    var classified = groups.map(function (group) {
      if (!group) { allLoaded = false; return null; }
      if (group.loading) allLoaded = false;
      if (group.error) anyError = true;
      var items = (group.streams || []).map(function (stream) {
        var cls = classifyStream(stream, caps);
        total += 1;
        if (cls.category === 'unplayable') hidden += 1;
        else visible += 1;
        return { stream: stream, cls: cls, rank: streamRankScore(stream, cls) };
      });
      items.sort(function (a, b) { return b.rank - a.rank; });
      return { group: group, items: items };
    });
    // Grup add-on yang server terbaiknya paling bisa diputar tampil
    // paling atas; grup yang masih memuat tetap di bawah yang sudah
    // ada isinya supaya rekomendasi teratas tidak bergeser-geser.
    classified.sort(function (a, b) {
      if (!a || !b) return 0;
      var bestA = a.items.length ? a.items[0].rank : -1;
      var bestB = b.items.length ? b.items[0].rank : -1;
      return bestB - bestA;
    });
    var topItem = null;
    classified.forEach(function (entry) {
      if (!entry) return;
      entry.items.forEach(function (item) {
        if (item.cls.category !== 'unplayable' &&
            (!topItem || item.rank > topItem.rank)) topItem = item;
      });
    });
    if (topItem) topItem.cls.recommended = true;

    var chipsEl = document.getElementById('source-chips');
    if (chipsEl) {
      var loadingCount = groups.filter(function (g) { return g && g.loading; }).length;
      var noteEl = document.getElementById('server-loading-note');
      if (noteEl) {
        noteEl.hidden = loadingCount === 0;
        noteEl.textContent = loadingCount
          ? 'Masih mencari dari ' + loadingCount + ' sumber\u2026' : '';
      }
      chipsEl.innerHTML =
        '<button type="button" class="source-chip' +
        (!picker.sourceFilter ? ' active' : '') + '" data-source-chip="">Semua ' +
        '<span class="chip-count">' + total + '</span></button>' +
        groups.filter(Boolean).map(function (g) {
          var count = (g.streams || []).length;
          return '<button type="button" class="source-chip' +
            (picker.sourceFilter === g.addonUrl ? ' active' : '') +
            '" data-source-chip="' + esc(g.addonUrl) + '">' + esc(g.name) +
            ' <span class="chip-count">' + (g.loading ? '\u2026' : count) +
            '</span></button>';
        }).join('');
      chipsEl.querySelectorAll('[data-source-chip]').forEach(function (chip) {
        chip.addEventListener('click', function () {
          picker.sourceFilter = chip.getAttribute('data-source-chip') || null;
          renderStreamGroups();
        });
      });
    }
    if (picker.sourceFilter) {
      classified = classified.filter(function (entry) {
        return entry && entry.group.addonUrl === picker.sourceFilter;
      });
    }
    var guard = filterOn && allLoaded && total > 0 && visible === 0;
    var effectiveFilter = filterOn && !guard;
    updateServerFilterBar(filterOn, hidden, guard, allLoaded && total === 0);

    if (allLoaded && total === 0) {
      container.innerHTML =
        '<div class="empty-state"><h2>Tidak ada stream ditemukan</h2>' +
        '<p>' + (anyError
          ? 'Add-on stream tidak terjangkau atau tidak menyediakan stream untuk judul ini. '
          : 'Add-on stream yang terpasang tidak menyediakan stream untuk judul ini. ') +
        'Coba pasang add-on stream lain di halaman Add-on, lalu kembali ke sini.</p>' +
        '<a class="btn btn-primary" href="#/addons">Ke halaman Add-on</a></div>';
      return;
    }

    streamRegistry = {};
    var html = classified.filter(Boolean).map(function (entry) {
      var group = entry.group;
      var head = '<h3 class="stream-group-head">' + esc(group.name) + '</h3>';
      if (group.loading) {
        return '<div class="stream-group">' + head +
          '<p class="inline-note">Memuat stream…</p></div>';
      }
      if (group.error) {
        return '<div class="stream-group">' + head +
          '<p class="inline-error">Add-on ini tidak terjangkau saat memuat stream.</p></div>';
      }
      var shown = effectiveFilter
        ? entry.items.filter(function (item) { return item.cls.category !== 'unplayable'; })
        : entry.items;
      if (!shown.length) {
        // Filter menyala: grup yang semua servernya disembunyikan (atau
        // memang kosong) dilewati, jumlahnya disebut di bilah filter.
        if (effectiveFilter) return '';
        return '<div class="stream-group">' + head +
          '<p class="inline-note">Tidak ada stream dari add-on ini untuk judul ini.</p></div>';
      }
      return '<div class="stream-group">' + head + '<div class="stream-list">' +
        shown.map(function (item) {
          return streamItemHTML(item.stream, picker.type, picker.videoId,
            context, group.addonUrl, item.cls);
        }).join('') + '</div></div>';
    }).join('');

    // Daftar tidak boleh kosong gara-gara filter: selama add-on lain
    // masih dimuat, tampilkan catatan memuat, bukan daftar kosong.
    container.innerHTML = html || '<p class="inline-note">Memuat stream…</p>';
    bindStreamButtons(container);

    if (picker.restoreLastStream) {
      var lastEl = container.querySelector('.stream-item.last-selected');
      if (lastEl) {
        picker.restoreLastStream = false;
        requestAnimationFrame(function () {
          lastEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      } else if (allLoaded) {
        picker.restoreLastStream = false;
      }
    }
  }

  function updateServerFilterBar(filterOn, hidden, guard, emptyFinal) {
    var bar = document.getElementById('server-filter');
    if (!bar) return;
    bar.hidden = !!emptyFinal;
    var desc = document.getElementById('server-filter-desc');
    var notice = document.getElementById('server-filter-notice');
    if (desc) {
      if (filterOn && hidden > 0 && !guard) {
        desc.textContent = hidden + ' server disembunyikan karena tidak bisa diputar di browser ini.';
      } else if (!filterOn && hidden > 0) {
        desc.textContent = hidden + ' server berlabel tidak bisa diputar di browser.';
      } else {
        desc.textContent = 'Server HLS dan file yang ramah browser saja yang ditampilkan.';
      }
    }
    if (notice) {
      notice.hidden = !guard;
      if (guard) {
        notice.textContent = 'Semua server untuk judul ini tidak ramah browser, ' +
          'jadi semuanya ditampilkan. Yang berlabel tidak bisa diputar kemungkinan ' +
          'gagal dimuat atau bisu di browser ini.';
      }
    }
  }

  function streamItemHTML(stream, type, videoId, context, addonUrl, cls) {
    var name = stream.name || 'Stream';
    var title = stream.description || stream.title || '';
    cls = cls || classifyStream(stream);
    var chipClass = cls.category === 'playable'
      ? (cls.label === 'HLS' ? 'stream-chip chip-hls' : 'stream-chip')
      : cls.category === 'assisted'
        ? 'stream-chip chip-assisted'
        : 'stream-chip chip-warn';
    var chip = '<span class="' + chipClass + '">' + esc(cls.label) + '</span>' +
      (cls.recommended
        ? '<span class="stream-chip chip-recommended">Paling bisa diputar</span>'
        : '');
    var playIcon = '<span class="stream-play"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></span>';
    var body = '<span class="stream-body"><span class="stream-name">' + esc(name) + '</span>' +
      chip +
      (title ? '<span class="stream-title">' + esc(title) + '</span>' : '');

    if (stream.url) {
      var key = 's' + (++streamCounter);
      streamRegistry[key] = {
        stream: stream, type: type, videoId: videoId,
        contextTitle: context && context.title,
        meta: context && context.meta,
        episode: context && context.episode,
        resumeAt: 0,
        addonUrl: addonUrl || '',
        backHash: location.hash
      };
      var fullText = streamText(stream);
      var riskyCodec = streamAudioCodec(fullText);
      var isAssisted = cls.category === 'assisted';
      var isProbe = !isAssisted && !!cls.probeCandidate;
      var codecWarn = !isAssisted && !isProbe && riskyCodec &&
        riskyCodec !== 'aac' && !browserCanDecodeAudio(riskyCodec);
      var multiAudio = /dual[ -]?audio|multi[ -]?audio|multi[ -]?language/i.test(fullText);
      var hindiMention = /hindi/i.test(fullText);
      var isLast = !!(serverPickerState && serverPickerState.lastStream &&
        (serverPickerState.lastStream.fingerprint
          ? serverPickerState.lastStream.fingerprint ===
            streamFingerprint(addonUrl, stream)
          : serverPickerState.lastStream.addonUrl === (addonUrl || '') &&
            serverPickerState.lastStream.url === stream.url));
      return '<button type="button" class="stream-item' + (isLast ? ' last-selected' : '') +
        (cls.category === 'unplayable' ? ' unplayable' : '') +
        '" data-stream-key="' + key + '">' +
        playIcon + body +
        (codecWarn
          ? '<span class="stream-note stream-audio-warn">Audio ' + riskyCodec.toUpperCase() +
            ': di browser ini kemungkinan bisu. Pilih server AAC kalau ada.</span>'
          : '') +
        (isAssisted
          ? '<span class="stream-note stream-assisted-note">Audio ' +
            String(riskyCodec || 'ac3').toUpperCase() +
            ' dibantu dekode di browser; trek bahasa dipilih dari metadata file ' +
            'mengikuti pengaturan dubbing.</span>'
          : '') +
        (isProbe && cls.category !== 'playable'
          ? '<span class="stream-note">Audio akan diperiksa dari isi file saat diputar. ' +
            'Kalau ternyata MKV dengan audio AC3/EAC3/DTS, audionya dibantu otomatis; ' +
            'Atmos berinti TrueHD belum bisa dibantu.</span>'
          : '') +
        (!isAssisted && !isProbe && (multiAudio || hindiMention)
          ? '<span class="stream-note stream-audio-warn">Multi-audio: di browser trek audionya tidak bisa diganti, ' +
            'yang bunyi trek bawaan file' + (hindiMention ? ' (sering Hindi)' : '') + '.</span>'
          : '') +
        (isLast ? '<span class="stream-last-badge">Terakhir dipakai</span>' : '') +
        '</span></button>';
    }
    if (stream.externalUrl) {
      return '<a class="stream-item" href="' + esc(stream.externalUrl) + '" target="_blank" rel="noopener noreferrer">' +
        playIcon + body +
        '<span class="stream-note">Dibuka di situs eksternal.</span></span></a>';
    }
    var note = stream.infoHash
      ? 'Stream torrent — butuh layanan debrid, tidak bisa diputar langsung di browser.'
      : 'Stream ini tidak menyediakan tautan putar langsung.';
    return '<div class="stream-item disabled" aria-disabled="true">' +
      playIcon + body +
      '<span class="stream-note">' + esc(note) + '</span></span></div>';
  }

  function bindStreamButtons(scopeEl) {
    scopeEl.querySelectorAll('[data-stream-key]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var entry = streamRegistry[btn.getAttribute('data-stream-key')];
        if (!entry) return;
        entry.fromServerPicker = true;
        entry.backHash = '#/pilih-server';
        if (serverPickerState && serverPickerState.resumeAt) {
          entry.resumeAt = serverPickerState.resumeAt;
        }
        if (serverPickerState) {
          serverPickerState.lastStream = {
            addonUrl: entry.addonUrl || '',
            url: entry.stream.url,
            name: entry.stream.name || '',
            fingerprint: streamFingerprint(entry.addonUrl, entry.stream)
          };
          serverPickerState.restoreLastStream = true;
          serverPickerState.scrollY = window.scrollY || 0;
        }
        playerState = entry;
        location.hash = '#/player';
      });
    });
  }

  /* ---------------- View: Player ---------------- */

  var LANG_NAMES = {
    ind: 'Indonesia', id: 'Indonesia',
    eng: 'English', en: 'English',
    spa: 'Español', es: 'Español',
    por: 'Português', pt: 'Português',
    fra: 'Français', fre: 'Français', fr: 'Français',
    deu: 'Deutsch', ger: 'Deutsch', de: 'Deutsch',
    ita: 'Italiano', it: 'Italiano',
    jpn: '日本語', ja: '日本語',
    kor: '한국어', ko: '한국어',
    zho: '中文', chi: '中文', zh: '中文',
    ara: 'العربية', ar: 'العربية',
    hin: 'हिन्दी', hi: 'हिन्दी',
    tha: 'ไทย', th: 'ไทย',
    vie: 'Tiếng Việt', vi: 'Tiếng Việt',
    msa: 'Melayu', may: 'Melayu', ms: 'Melayu',
    nld: 'Nederlands', dut: 'Nederlands', nl: 'Nederlands',
    rus: 'Русский', ru: 'Русский'
  };

  var langDisplayNames = null;
  try {
    langDisplayNames = new Intl.DisplayNames(['id'], { type: 'language' });
  } catch (e) { langDisplayNames = null; }
  var LANG_CODE_ALIASES = { pob: 'pt-BR', pb: 'pt-BR' };

  function langLabel(lang) {
    var code = String(lang || '').toLowerCase();
    if (!code) return 'Tidak diketahui';
    if (langDisplayNames) {
      try {
        var official = langDisplayNames.of(LANG_CODE_ALIASES[code] || code);
        if (official && official.toLowerCase() !== code) return official;
      } catch (e) { /* lanjut ke peta manual */ }
    }
    return LANG_NAMES[code] || code.toUpperCase();
  }

  function shiftSubtitleTimes(text, offsetSec) {
    if (!offsetSec) return text;
    function fmt(total) {
      total = Math.max(0, total);
      var h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60);
      var sec = total % 60;
      function p(n, l) { return String(n).padStart(l || 2, '0'); }
      return p(h) + ':' + p(m) + ':' + p(Math.floor(sec)) + '.' +
        p(Math.round((sec % 1) * 1000), 3);
    }
    return String(text).replace(
      /(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/g,
      function (m, h, mi, sec, ms) {
        return fmt(Number(h) * 3600 + Number(mi) * 60 + Number(sec) +
          Number(ms) / 1000 + offsetSec);
      });
  }

  function srtToVtt(text, linePercent, offsetSec) {
    text = shiftSubtitleTimes(text, offsetSec || 0);
    var t = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var out;
    if (/^\s*WEBVTT/.test(t)) {
      out = t;
    } else {
      t = t.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      t = t.replace(/(^|\n)(\d{2}:\d{2}),(\d{3})/g, '$1$2.$3');
      out = 'WEBVTT\n\n' + t.trim() + '\n';
    }
    if (linePercent != null && isFinite(linePercent)) {
      var line = Math.max(0, Math.min(100, Math.round(linePercent)));
      out = out.replace(
        /^(\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3})(.*)$/gm,
        function (match, timing, rest) {
          return /\bline:/.test(rest) ? match : timing + rest + ' line:' + line + '%';
        }
      );
    }
    return out;
  }

  function clampSubtitleSize(value) {
    var size = Number(value);
    if (!isFinite(size) || size <= 0) size = 100;
    return Math.max(50, Math.min(200, Math.round(size / 5) * 5));
  }

  // Pratinjau teks contoh mengikuti pengaturan subtitle yang sama
  // dengan halaman Pengaturan (satu sumber: settings().subtitleSize).
  function styleSubtitlePreview(span) {
    if (!span) return;
    var cfg = settings();
    span.style.fontSize = (17 * clampSubtitleSize(cfg.subtitleSize) / 100) + 'px';
    span.style.color = cfg.subtitleColor;
    span.style.background = cfg.subtitleBackgroundTransparent
      ? 'transparent'
      : hexToRgba(cfg.subtitleBackground, 0.75);
    span.style.fontWeight = cfg.subtitleBold ? '700' : '400';
  }

  // Samakan slider, label persen, dan pratinjau di panel subtitle player
  // dengan ukuran tersimpan terakhir.
  function syncPlayerSubtitleSizeUI() {
    var size = clampSubtitleSize(settings().subtitleSize);
    var input = document.getElementById('subtitle-size');
    var value = document.getElementById('subtitle-size-value');
    if (input) input.value = size;
    if (value) value.textContent = size + '%';
    styleSubtitlePreview(document.getElementById('subtitle-size-preview-text'));
    return size;
  }

  function applySubtitleStyle() {
    var cfg = settings();
    var styleEl = document.getElementById('joyplay-cue-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'joyplay-cue-style';
      document.head.appendChild(styleEl);
    }
    var bg = cfg.subtitleBackgroundTransparent
      ? 'transparent'
      : hexToRgba(cfg.subtitleBackground, 0.75);
    styleEl.textContent =
      '.video-wrap video::cue {' +
      // px langsung mengikuti tinggi layar perangkat, supaya
      // perubahan ukuran selalu terlihat (em di ::cue sering
      // diabaikan browser HP).
      'font-size:' + Math.round(Math.max(13, Math.min(30, window.innerHeight * 0.045)) *
        clampSubtitleSize(cfg.subtitleSize) / 100) + 'px !important;' +
      'color:' + cfg.subtitleColor + ';' +
      'background:' + bg + ';' +
      'font-weight:' + (cfg.subtitleBold ? '700' : '400') + ';' +
      'font-family:var(--font-ui);' +
      'text-shadow:0 1px 3px rgba(0,0,0,0.9);' +
      '}';
    var render = document.getElementById('subtitle-render');
    if (render) {
      var base = Math.max(13, Math.min(30, window.innerHeight * 0.045));
      render.style.fontSize = Math.round(base * clampSubtitleSize(cfg.subtitleSize) / 100) + 'px';
      render.style.bottom = 'calc(' + (Number(cfg.subtitlePosition) || 0) + '% + 28px)';
      var span = document.getElementById('subtitle-render-text');
      if (span) {
        // Gaya Netflix: putih tebal, tanpa kotak latar.
        span.style.color = '#ffffff';
        span.style.background = 'transparent';
        span.style.fontWeight = '700';
      }
    }
  }

  window.addEventListener('resize', applySubtitleStyle);
  document.addEventListener('fullscreenchange', applySubtitleStyle);

  function hexToRgba(hex, alpha) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return 'rgba(0,0,0,' + alpha + ')';
    var n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }

  function nextEpisodeOf(player) {
    if (!player || player.type !== 'series' || !player.meta ||
        !Array.isArray(player.meta.videos)) return null;
    var videos = player.meta.videos.slice().sort(function (a, b) {
      return (a.season || 0) - (b.season || 0) || (a.episode || 0) - (b.episode || 0);
    });
    for (var i = 0; i < videos.length; i++) {
      if (videos[i].id === player.videoId) return videos[i + 1] || null;
    }
    return null;
  }

  function viewPlayer() {
    var seq = ++renderSeq;
    setActiveNav('');
    if (!playerState || !playerState.stream || !playerState.stream.url) {
      location.hash = '#/';
      return;
    }
    var stream = playerState.stream;
    var backHash = playerState.backHash || '#/';
    var cfg = settings();
    var nextVideo = nextEpisodeOf(playerState);

    app.innerHTML =
      '<div class="player-shell">' +
      '<div class="player-top" id="player-top">' +
      '<div class="player-heading"><h1 class="player-title">' + esc(playerState.contextTitle || 'Memutar') + '</h1>' +
      '<p class="player-stream-name">' + esc(stream.name || 'Stream') + '</p></div>' +
      '<span class="controls-spacer"></span>' +
      '<button type="button" class="player-icon-btn" id="btn-ratio" aria-label="Rasio gambar film" title="Rasio gambar">' +
      '<svg id="icon-ratio-fit" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="7" y="8.5" width="10" height="7" rx="1" fill="currentColor" stroke="none"/></svg>' +
      '<svg id="icon-ratio-full" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M16 21h3a2 2 0 0 0 2-2v-3M8 21H5a2 2 0 0 1-2-2v-3"/><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/></svg>' +
      '<svg id="icon-ratio-stretch" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" hidden><path d="M3 12h18M3 12l4-4M3 12l4 4M21 12l-4-4M21 12l-4 4M12 3v18M12 3L8 7M12 3l4 4M12 21l-4-4M12 21l4-4"/></svg>' +
      '</button>' +
      '<button type="button" class="player-icon-btn" id="btn-lock" aria-label="Kunci layar" title="Kunci layar">' +
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 1 1 6 0v3H9z"/></svg></button>' +
      '<button type="button" class="player-icon-btn" id="player-back" aria-label="Kembali" title="Kembali">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5m6-7-7 7 7 7"/></svg></button>' +
      '</div>' +
      '<div class="video-wrap" id="video-wrap">' +
      '<video id="video" playsinline></video>' +
      '<div class="hold-speed" id="hold-speed" hidden>2x &gt;&gt;</div>' +
      '<div class="subtitle-render" id="subtitle-render" aria-hidden="true"><span id="subtitle-render-text"></span></div>' +
      '<div class="video-overlay" id="video-loading"><div><div class="spinner"></div>' +
      '<p style="margin-top:16px" id="video-loading-text">Memuat stream…</p></div></div>' +
      '<div class="video-overlay" id="video-error" hidden><div>' +
      '<h2>Video tidak bisa diputar</h2><p id="video-error-text"></p>' +
      '<button type="button" class="btn btn-primary" id="video-error-back">Pilih stream lain</button>' +
      '</div></div>' +
      '<button type="button" class="skip-segment-btn" id="skip-segment" hidden>Lewati Intro &raquo;</button>' +
      '<div class="next-popup" id="next-popup" hidden>' +
      '<p class="next-popup-label">Episode berikutnya</p>' +
      '<p class="next-popup-title" id="next-popup-title"></p>' +
      '<p class="next-popup-count" id="next-popup-count"></p>' +
      '<div class="next-popup-actions">' +
      '<button type="button" class="btn" id="next-cancel">Tonton Credit</button>' +
      '<button type="button" class="btn btn-primary" id="next-play-now">&#9654; Episode</button>' +
      '</div></div>' +
      '<div class="tap-seek" id="tap-seek">' +
      '<button type="button" class="tap-seek-btn" id="btn-back10" aria-label="Mundur 10 detik"><span>&lt;&lt; 10s</span></button>' +
      '<button type="button" class="center-play-btn" id="btn-play" aria-label="Putar / jeda">' +
      '<svg id="icon-play" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>' +
      '<svg id="icon-pause" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="display:none"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>' +
      '</button>' +
      '<button type="button" class="tap-seek-btn" id="btn-fwd10" aria-label="Maju 10 detik"><span>10s &gt;&gt;</span></button>' +
      '</div>' +
      '<div class="player-controls" id="player-controls">' +
      '<div class="seek-row">' +
      '<input type="range" id="seek-bar" class="seek-bar" min="0" max="1000" value="0" step="1" aria-label="Posisi video">' +
      '</div>' +
      '<div class="controls-row">' +
      '<button type="button" class="control-btn" id="btn-subtitle" aria-label="Subtitle" title="Subtitle" aria-expanded="false">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M6 12h4M13 12h5M6 15.5h7M16 15.5h2"/></svg>' +
      '</button>' +
      '<button type="button" class="control-btn audio-assist-btn" id="btn-audio-assist" aria-label="Bantuan audio" title="Bantuan audio" aria-expanded="false" hidden>' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 15v-2a8 8 0 0 1 16 0v2"/><path d="M4 15a2 2 0 0 1 2 2h1a1 1 0 0 0 1-1v-4a1 1 0 0 0-1-1H6a2 2 0 0 0-2 2zM20 15a2 2 0 0 1-2 2h-1a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h1a2 2 0 0 1 2 2z"/></svg>' +
      '<span class="audio-assist-spinner" id="audio-assist-spinner" hidden aria-hidden="true"></span>' +
      '<span class="audio-assist-badge" id="audio-assist-badge" hidden aria-hidden="true">!</span></button>' +
      '<button type="button" class="control-btn" id="btn-server" aria-label="Pilih server" title="Pilih server">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.5 19a4.5 4.5 0 0 0 .4-8.98A6 6 0 0 0 6.2 8.6 4.8 4.8 0 0 0 7 18.1"/></svg>' +
      '</button>' +
      '<button type="button" class="control-btn" id="btn-speed" aria-label="Kecepatan putar" title="Kecepatan putar">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14a8 8 0 1 1 16 0"/><path d="M12 14l4-4"/><circle cx="12" cy="14" r="1.6" fill="currentColor" stroke="none"/></svg>' +
      '</button>' +
      '<button type="button" class="control-btn" id="btn-fullscreen" aria-label="Layar penuh" title="Layar penuh">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>' +
      '</button>' +
      '<button type="button" class="control-btn" id="btn-pip" aria-label="Picture in picture" title="Picture in picture">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><rect x="12" y="11" width="7" height="5" rx="1" fill="currentColor" stroke="none"/></svg>' +
      '</button>' +
      '<span class="controls-spacer"></span>' +
      '<span class="time-label" id="time-label">0:00 / 0:00</span>' +
      (nextVideo
        ? '<button type="button" id="btn-next-ep" aria-label="Episode berikutnya">' +
          '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5v14l9-7zM17 5h2.5v14H17z"/></svg>' +
          'Next Ep.</button>'
        : '') +
      '</div>' +
      '<div class="audio-assist-panel" id="audio-assist-panel" hidden>' +
      '<div class="subtitle-panel-head">' +
      '<span class="audio-assist-panel-title">Bantuan audio</span>' +
      '<button type="button" class="panel-close" id="audio-assist-close" aria-label="Tutup panel bantuan audio">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
      '</button></div>' +
      '<p class="audio-assist-status" id="audio-assist-text">Menyiapkan audio dibantu…</p>' +
      '<button type="button" class="btn btn-primary audio-assist-toggle" id="audio-assist-toggle">Matikan bantuan</button>' +
      '</div>' +
      '<div class="subtitle-panel" id="subtitle-panel" hidden>' +
      '<div class="subtitle-list-wrap">' +
      '<div class="subtitle-list" id="subtitle-list"><span class="subtitle-list-empty">Memuat daftar subtitle…</span></div>' +
      '<select id="subtitle-select" class="text-input" disabled hidden>' +
      '<option value="">Memuat daftar subtitle…</option></select>' +
      '<span class="player-status" id="subtitle-status"></span>' +
      '</div>' +
      '<div class="subtitle-sliders">' +
      '<label for="subtitle-size">Ukuran subtitle <span id="subtitle-size-value">' +
      esc(clampSubtitleSize(cfg.subtitleSize)) + '%</span></label>' +
      '<input type="range" id="subtitle-size" min="50" max="200" step="5" value="' +
      esc(clampSubtitleSize(cfg.subtitleSize)) + '" aria-label="Ukuran subtitle">' +
      '<label for="subtitle-position">Posisi atas-bawah <span id="subtitle-position-value">' + esc(cfg.subtitlePosition) + '%</span></label>' +
      '<input type="range" id="subtitle-position" min="0" max="40" step="1" value="' + esc(cfg.subtitlePosition) + '" aria-label="Posisi subtitle">' +
      '<label>Sinkron subtitle</label>' +
      '<div class="subtitle-sync-row">' +
      '<button type="button" id="sub-sync-minus" aria-label="Subtitle lebih awal">-</button>' +
      '<input type="range" id="sub-sync" min="-10" max="10" step="0.1" value="0" aria-label="Sinkron subtitle">' +
      '<button type="button" id="sub-sync-plus" aria-label="Subtitle lebih lambat">+</button>' +
      '<span class="subtitle-sync-value" id="sub-sync-value">0.0d</span></div>' +
      '<button type="button" class="btn btn-primary subtitle-done" id="subtitle-done">Selesai</button>' +
      '</div>' +
      '<button type="button" class="panel-close subtitle-panel-close" id="subtitle-close" aria-label="Tutup panel subtitle">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
      '</button>' +
      '</div>' +
      '</div></div></div>';

    var wrap = document.getElementById('video-wrap');
    var video = document.getElementById('video');
    var loadingEl = document.getElementById('video-loading');
    var errorEl = document.getElementById('video-error');
    var errorText = document.getElementById('video-error-text');
    var controlsEl = document.getElementById('player-controls');
    var seekBar = document.getElementById('seek-bar');
    var timeLabel = document.getElementById('time-label');
    var playBtn = document.getElementById('btn-play');
    var iconPlay = document.getElementById('icon-play');
    var iconPause = document.getElementById('icon-pause');
    var assistBtn = document.getElementById('btn-audio-assist');
    var assistSpinner = document.getElementById('audio-assist-spinner');
    var assistBadge = document.getElementById('audio-assist-badge');
    var assistPanel = document.getElementById('audio-assist-panel');
    var assistText = document.getElementById('audio-assist-text');
    var assistToggle = document.getElementById('audio-assist-toggle');
    var streamClass = classifyStream(stream);
    var needsAssist = streamClass.category === 'assisted';
    // Semua file langsung non-HLS adalah kandidat probe runtime,
    // termasuk label HEVC/DTS/Atmos dan label tanpa format seperti
    // "PenguPlay 1080p". Bantuan dimulai hanya bila video terbukti
    // maju tapi audionya bisu; isi file yang menentukan hasilnya.
    var probeCandidate = !!streamClass.probeCandidate && !needsAssist;
    var audioAssist = null;
    var audioAssistState = needsAssist ? 'loading' : 'off';
    var audioAssistAttempted = needsAssist;
    var audioAssistStartSeq = 0;
    // Alasan kegagalan probe/bantuan terakhir {code, message, at},
    // supaya sebabnya selalu bisa ditunjukkan, bukan toast bisu generik.
    var audioAssistFailure = null;
    // Tampilan tombol bantuan audio di bar kontrol (sebelah
    // Subtitle): label singkat + kode bahasa, status lengkapnya
    // di panel. Tidak ada pill melayang menutupi video lagi.
    var assistStatusText = needsAssist
      ? 'Menyiapkan audio dibantu…'
      : 'Audio akan diperiksa bila stream terbukti bisu. ' +
        'Nyalakan bantuan untuk memeriksa sekarang.';
    var assistLangCode = '';
    var assistFlags = { refilling: false, needsUnlock: false, silent: false };
    var silenceCheckDone = false;
    var silenceTimer = null;
    var desiredVolume = 1;
    var desiredMuted = false;
    var hls = null;
    var subtitleBlobUrl = null;
    var failed = false;
    // Jalur muat video file langsung: langsung vs lewat proxy kita.
    // Host gaya HDHub (PixelDrain/FSL) sering mewajibkan header
    // khusus deklarasi stream atau menolak permintaan langsung
    // elemen video, jadi kegagalan muat awal dicoba ulang lewat
    // jalur satunya sekali sebelum menyerah.
    var declaredHeaders = declaredProxyHeaders(stream);
    var hasProxyHeaders = Object.keys(declaredHeaders).length > 0;
    var videoUsingProxy = false;
    var videoDirectAttempted = false;
    var videoProxyAttempted = false;
    var videoMetadataLoaded = false;
    var videoMaxPosition = 0;
    var videoPendingSeek = null;
    var scrubbing = false;
    var hideTimer = null;
    var lastProgressSave = 0;
    var autoplayCancelled = false;
    var nextPopupShown = false;

    applySubtitleStyle();

    // Kode bahasa singkat untuk label tombol: eng -> EN, hin -> HI.
    function assistLangShortCode(lang) {
      var code = String(lang || '').toLowerCase().split('-')[0];
      var map = {
        eng: 'EN', hin: 'HI', ind: 'ID', msa: 'MS', may: 'MS',
        jpn: 'JA', kor: 'KO', zho: 'ZH', chi: 'ZH', spa: 'ES',
        fra: 'FR', fre: 'FR', deu: 'DE', ger: 'DE', por: 'PT',
        rus: 'RU', ara: 'AR', tha: 'TH', vie: 'VI', nld: 'NL',
        dut: 'NL', ita: 'IT', tur: 'TR', tam: 'TA', tel: 'TE',
        ben: 'BN', urd: 'UR', pan: 'PA', mar: 'MR', guj: 'GU',
        kan: 'KN', mal: 'ML'
      };
      if (map[code]) return map[code];
      return code ? code.slice(0, 2).toUpperCase() : '';
    }

    // Satu-satunya penulis tampilan tombol + panel bantuan audio.
    function renderAssistUI() {
      var relevant = needsAssist || probeCandidate;
      assistBtn.hidden = !relevant;
      if (!relevant) {
        assistPanel.hidden = true;
        assistBtn.setAttribute('aria-expanded', 'false');
        return;
      }
      var busy = audioAssistState === 'loading' ||
        audioAssistState === 'probing' || assistFlags.refilling;
      var attention = audioAssistState === 'failed' ||
        assistFlags.needsUnlock || assistFlags.silent;
      assistBtn.classList.toggle('is-active', audioAssistState === 'active');
      assistBtn.classList.toggle('is-busy', busy);
      assistBtn.classList.toggle('is-failed', audioAssistState === 'failed');
      assistBtn.classList.toggle('is-off', audioAssistState === 'off');
      assistBtn.classList.toggle('needs-attention', attention);
      assistSpinner.hidden = !busy;
      assistBadge.hidden = !attention;
      assistBtn.setAttribute('aria-label', assistStatusText);
      assistBtn.title = assistStatusText;
      if (audioAssistFailure) {
        assistBtn.dataset.failureCode = audioAssistFailure.code;
      } else {
        delete assistBtn.dataset.failureCode;
      }
      assistText.textContent = assistStatusText;
      assistToggle.textContent =
        (audioAssistState === 'active' || busy)
          ? 'Matikan bantuan'
          : 'Nyalakan bantuan';
    }
    renderAssistUI();

    function goBack() {
      saveCurrentProgress(true);
      if (playerState && playerState.fromServerPicker && serverPickerState) {
        serverPickerState.restoreLastStream = true;
        location.hash = '#/pilih-server';
      } else {
        location.hash = backHash;
      }
    }
    document.getElementById('player-back').addEventListener('click', goBack);
    var playerLocked = false;
    var lockBtn = document.getElementById('btn-lock');
    lockBtn.addEventListener('click', function () {
      playerLocked = !playerLocked;
      document.body.classList.toggle('player-locked', playerLocked);
      lockBtn.classList.toggle('is-on', playerLocked);
      lockBtn.setAttribute('aria-label', playerLocked ? 'Buka kunci layar' : 'Kunci layar');
      if (playerLocked) {
        controlsEl.classList.remove('visible');
        wrap.classList.remove('controls-visible');
        document.body.classList.remove('player-controls-on');
        toast('Layar dikunci. Ketuk gembok untuk membuka.');
      } else {
        showControls();
      }
    });
    document.getElementById('video-error-back').addEventListener('click', goBack);

    function showError(message) {
      if (failed) return;
      failed = true;
      if (audioAssist) {
        try { audioAssist.destroy(); } catch (e) { /* abaikan */ }
        audioAssist = null;
      }
      audioAssistState = 'off';
      assistBtn.hidden = true;
      assistPanel.hidden = true;
      loadingEl.hidden = true;
      errorText.textContent = message;
      errorEl.hidden = false;
      controlsEl.classList.add('visible');
      wrap.classList.add('controls-visible');
    }

    function proxyVideoUrl() {
      var proxyUrl = '/api/proxy?media=1&url=' +
        encodeURIComponent(stream.url);
      if (hasProxyHeaders) {
        proxyUrl += '&h=' + encodeProxyHeadersForQuery(declaredHeaders);
      }
      return proxyUrl;
    }

    // Muat (ulang) video dari jalur langsung atau proxy. Posisi
    // tonton dipertahankan lewat videoPendingSeek yang diterapkan
    // saat metadata jalur baru tiba; subtitle dan bantuan audio
    // tidak disentuh (bantuan membaca URL asli lewat jalurnya).
    function loadVideoSource(useProxy, seekTo) {
      videoUsingProxy = !!useProxy;
      if (useProxy) videoProxyAttempted = true;
      else videoDirectAttempted = true;
      videoMetadataLoaded = false;
      if (seekTo && seekTo > 0) videoPendingSeek = seekTo;
      var loadingText = document.getElementById('video-loading-text');
      if (loadingText) {
        loadingText.textContent = useProxy
          ? 'Memuat stream lewat proxy…'
          : 'Memuat stream…';
      }
      loadingEl.hidden = false;
      errorEl.hidden = true;
      video.src = useProxy ? proxyVideoUrl() : stream.url;
      try { video.load(); } catch (e) { /* abaikan */ }
      var p = video.play();
      if (p && p.catch) p.catch(function () { /* autoplay diblokir */ });
    }

    // Elemen video tidak bisa membaca header respons, jadi sumber
    // kegagalan jalur proxy ditanyakan lewat permintaan kecil ke
    // proxy yang sama: penanda X-Joyplay-Upstream-Status /
    // X-Joyplay-Error-Code membedakan host menolak dari proxy error.
    function diagnoseVideoFailure(errorCode) {
      var base = {
        errorCode: errorCode,
        proxyAttempted: videoProxyAttempted,
        upstreamStatus: null,
        proxyErrorCode: null,
        diagnosisOk: false
      };
      if (!videoProxyAttempted || typeof fetch !== 'function') {
        showError(videoFailureMessage(base));
        return;
      }
      var loadingText = document.getElementById('video-loading-text');
      if (loadingText) loadingText.textContent = 'Memeriksa penyebab gagal…';
      loadingEl.hidden = false;
      var headers = { Range: 'bytes=0-1023' };
      if (hasProxyHeaders) {
        headers['X-Joyplay-Proxy-Headers'] =
          encodeProxyHeadersForQuery(declaredHeaders);
      }
      fetch(proxyVideoUrl(), {
        headers: headers,
        credentials: 'same-origin'
      }).then(function (response) {
        if (seq !== renderSeq || failed) return;
        base.upstreamStatus =
          Number(response.headers.get('X-Joyplay-Upstream-Status')) || null;
        base.proxyErrorCode =
          response.headers.get('X-Joyplay-Error-Code') || null;
        base.diagnosisOk = response.status === 200 || response.status === 206;
        if (response.body && response.body.cancel) {
          response.body.cancel().catch(function () { /* abaikan */ });
        }
        showError(videoFailureMessage(base));
      }).catch(function () {
        if (seq !== renderSeq || failed) return;
        showError(videoFailureMessage(base));
      });
    }

    function progressEntry() {
      if (!playerState.meta || !playerState.videoId) return null;
      return {
        id: playerState.meta.id,
        type: playerState.type,
        videoId: playerState.videoId,
        season: playerState.episode ? playerState.episode.season : null,
        episode: playerState.episode ? playerState.episode.episode : null,
        episodeTitle: playerState.episode ? playerState.episode.title : '',
        name: playerState.meta.name,
        poster: playerState.meta.poster || '',
        background: playerState.meta.background || '',
        position: Math.floor(video.currentTime || 0),
        duration: Math.floor(video.duration || 0),
        addonUrl: playerState.addonUrl || '',
        lastStreamUrl: (playerState.stream && playerState.stream.url) || '',
        lastStreamName: (playerState.stream && playerState.stream.name) || '',
        updatedAt: Date.now()
      };
    }

    function saveCurrentProgress(force) {
      var now = Date.now();
      if (!force && now - lastProgressSave < 5000) return;
      lastProgressSave = now;
      var entry = progressEntry();
      if (entry) saveProgress(entry);
    }

    function syncPlayIcon() {
      // Konvensional: film pause tombolnya logo play, film jalan
      // tombolnya logo pause garis dua.
      var playing = !video.paused && !video.ended;
      // Ikonnya SVG: properti hidden tidak memantul ke atribut,
      // jadi tampil/sembunyi diatur lewat style langsung.
      iconPlay.style.display = playing ? 'none' : '';
      iconPause.style.display = playing ? '' : 'none';
    }

    function showControls() {
      if (playerLocked) return;
      controlsEl.classList.add('visible');
      wrap.classList.add('controls-visible');
      document.body.classList.add('player-controls-on');
      clearTimeout(hideTimer);
      if (!video.paused && !video.ended) {
        hideTimer = setTimeout(function () {
          var subPanel = document.getElementById('subtitle-panel');
          var panelOpen = (subPanel && !subPanel.hidden) ||
            (assistPanel && !assistPanel.hidden);
          if (!video.paused && !video.ended && !panelOpen) {
            controlsEl.classList.remove('visible');
            wrap.classList.remove('controls-visible');
            document.body.classList.remove('player-controls-on');
          }
        }, 3000);
      }
    }

    function togglePlay() {
      setTimeout(syncPlayIcon, 60);
      if (video.paused || video.ended) {
        var p = video.play();
        if (p && p.catch) p.catch(function () { /* abaikan */ });
      } else {
        video.pause();
      }
    }

    playBtn.addEventListener('click', function () { togglePlay(); showControls(); });
    video.addEventListener('click', function () {
      if (playerLocked || suppressTap) return;
      if (!controlsEl.classList.contains('visible')) {
        showControls();
      } else {
        togglePlay();
        showControls();
      }
    });
    video.addEventListener('dblclick', toggleFullscreen);
    var holdTimer = null;
    var holdActive = false;
    var holdPrevRate = 1;
    var suppressTap = false;
    function endHold() {
      clearTimeout(holdTimer);
      holdTimer = null;
      if (holdActive) {
        holdActive = false;
        video.playbackRate = holdPrevRate;
        var ind = document.getElementById('hold-speed');
        if (ind) ind.hidden = true;
        suppressTap = true;
        setTimeout(function () { suppressTap = false; }, 350);
      }
    }
    wrap.addEventListener('pointerdown', function (event) {
      if (playerLocked || video.paused) return;
      var rect = wrap.getBoundingClientRect();
      if (event.clientX - rect.left < rect.width * 0.55) return;
      if (event.target.closest('button, input, select, .player-controls, .player-top')) return;
      holdPrevRate = video.playbackRate;
      holdTimer = setTimeout(function () {
        holdActive = true;
        video.playbackRate = 2;
        var ind = document.getElementById('hold-speed');
        if (ind) ind.hidden = false;
      }, 450);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (name) {
      wrap.addEventListener(name, endHold);
    });
    wrap.addEventListener('contextmenu', function (event) {
      if (holdActive || holdTimer) event.preventDefault();
    });
    wrap.addEventListener('mousemove', showControls);

    function applyVolume() {
      video.volume = desiredVolume;
      // Selama bantuan aktif video native dibisukan; suara keluar
      // lewat Web Audio dengan volume/mute pilihan pengguna.
      video.muted = (audioAssistState === 'loading' || audioAssistState === 'active')
        ? true
        : desiredMuted;
      if (audioAssist) audioAssist.setVolume(desiredVolume, desiredMuted);
    }

    function assistFailed(probe, error) {
      if (audioAssistState === 'failed' || audioAssistState === 'off') return;
      audioAssistState = 'failed';
      audioAssist = null;
      var reason = (error && (error.userMessage || error.message)) ||
        'Audio dibantu gagal tanpa alasan yang terbaca.';
      audioAssistFailure = {
        code: (error && error.code) || 'unknown',
        message: reason,
        status: (error && error.status) || null,
        probe: !!probe,
        at: Date.now()
      };
      assistFlags = { refilling: false, needsUnlock: false, silent: false };
      assistStatusText = 'Audio dibantu gagal: ' + reason;
      renderAssistUI();
      applyVolume();
      toast(reason + ' Video tetap jalan; ' +
        'pilih server AAC/HLS atau berlabel Audio dibantu ya.', 9000);
      showControls();
    }

    // mode 'label': label sudah membuktikan MKV AC3/EAC3, langsung bantu.
    // mode 'probe': label tidak jelas tapi runtime membuktikan bisu;
    // probe header Matroska lewat AudioAssist yang sama. Selama probe
    // video TIDAK dibisukan dulu, jadi tidak ada kedip mute dan server
    // AAC yang salah deteksi tidak ikut senyap. Probe hanya sekali
    // per stream yang diputar.
    function startAudioAssist(mode) {
      var probe = mode === 'probe';
      if (probe) {
        if (!probeCandidate || audioAssistAttempted) return;
      } else if (!needsAssist) {
        return;
      }
      audioAssistAttempted = true;
      audioAssistFailure = null;
      var startSeq = ++audioAssistStartSeq;
      audioAssistState = probe ? 'probing' : 'loading';
      assistFlags = { refilling: false, needsUnlock: false, silent: false };
      assistStatusText = probe
        ? 'Memeriksa audio…'
        : 'Menyiapkan audio dibantu…';
      renderAssistUI();
      applyVolume();
      import('./audio-assist.js?v=20261224-31').then(function (mod) {
        if (seq !== renderSeq || startSeq !== audioAssistStartSeq ||
            (audioAssistState !== 'loading' && audioAssistState !== 'probing')) return null;
        audioAssist = new mod.AudioAssist({
          video: video,
          url: stream.url,
          audioContext: sharedAudioContext,
          prefs: audioPrefs(),
          // Header khusus yang dinyatakan stream sendiri
          // (behaviorHints.proxyHeaders) diteruskan ke unduhan
          // potongan lewat proxy; disaring daftar putih di modul.
          proxyHeaders: mod.streamProxyHeaders(stream),
          onStatus: function (state, detail) {
            if (seq !== renderSeq || startSeq !== audioAssistStartSeq) return;
            if (state === 'active') {
              audioAssistState = 'active';
              var track = (detail && detail.track) || {};
              var lang = track.languageIETF || track.language || '';
              var label = lang ? langLabel(lang) : (track.name || '');
              assistLangCode = assistLangShortCode(lang);
              assistFlags = {
                refilling: !!(detail && detail.refilling),
                needsUnlock: !!(detail && detail.needsUnlock),
                silent: !!(detail && detail.silent)
              };
              var text = 'Audio dibantu' + (label ? ' · ' + label : '');
              if (assistFlags.refilling) {
                text += ' · mengisi audio…';
              } else if (assistFlags.needsUnlock) {
                text += ' · ketuk untuk suara';
              } else if (assistFlags.silent) {
                text += ' · keluaran senyap, ketuk tombol ini';
              }
              assistStatusText = text;
              renderAssistUI();
              applyVolume();
            } else if (state === 'off') {
              audioAssistState = 'off';
              assistFlags = { refilling: false, needsUnlock: false, silent: false };
              assistStatusText = 'Audio dibantu dimatikan.';
              renderAssistUI();
              applyVolume();
            }
          },
          onError: function (error) {
            if (seq === renderSeq && startSeq === audioAssistStartSeq) {
              assistFailed(probe, error);
            }
          }
        });
        audioAssist.setVolume(desiredVolume, desiredMuted);
        return audioAssist.start();
      }).catch(function (error) {
        if (seq === renderSeq && startSeq === audioAssistStartSeq) {
          assistFailed(probe, error && error.code ? error : {
            code: 'decoder-load',
            userMessage: 'Modul bantuan audio gagal dimuat di browser ini.'
          });
        }
      });
    }

    // Deteksi bisu runtime: video jalan beberapa detik tapi tidak ada
    // byte audio yang terdekode. Server AAC normal decoded-nya > 0,
    // jadi tidak pernah di-probe. Toast bisu lama hanya muncul bila
    // probe tidak berlaku atau sudah gagal.
    function scheduleSilenceCheck() {
      if (silenceCheckDone || audioAssistAttempted) return;
      if (audioAssistState === 'loading' || audioAssistState === 'probing' ||
          audioAssistState === 'active') return;
      clearTimeout(silenceTimer);
      var startAt = video.currentTime || 0;
      silenceTimer = setTimeout(function () {
        if (seq !== renderSeq || silenceCheckDone || audioAssistAttempted) return;
        if (video.paused || video.ended) return; // dijadwalkan ulang saat playing
        if (desiredMuted || desiredVolume === 0) return; // tidak bisa dinilai
        var advanced = (video.currentTime || 0) - startAt;
        var decoded = video.webkitAudioDecodedByteCount;
        if (typeof decoded === 'number') {
          if (decoded > 0) { silenceCheckDone = true; return; }
          if (advanced < 2.5) { scheduleSilenceCheck(); return; }
          silenceCheckDone = true;
          if (probeCandidate) {
            startAudioAssist('probe');
          } else {
            toast('Stream ini bisu di browser (codec audio tidak didukung). Kembali dan pilih server AAC ya.');
            showControls();
          }
          return;
        }
        // Tanpa penghitung byte terdekode, bukti runtime pengganti:
        // video sudah maju dan tidak ada trek audio yang terekspos,
        // atau labelnya memang codec/inti yang rawan bisu (termasuk
        // Atmos/DTS/TrueHD dan label tanpa format). Label AAC jelas
        // tanpa bukti trek kosong tidak di-probe supaya server AAC
        // normal tidak terganggu.
        if (advanced < 2.5) { scheduleSilenceCheck(); return; }
        silenceCheckDone = true;
        var labelCodec = streamAudioCodec(
          (stream.name || '') + ' ' + (stream.description || '') + ' ' +
          (stream.title || ''));
        var noTracks = !!(video.audioTracks && video.audioTracks.length === 0);
        var riskyOrUnknown = !labelCodec || labelCodec === 'ac3' ||
          labelCodec === 'eac3' || labelCodec === 'dts' ||
          labelCodec === 'truehd' || labelCodec === 'atmos';
        if (probeCandidate && (noTracks || riskyOrUnknown)) {
          startAudioAssist('probe');
        } else if (probeCandidate) {
          toast('Stream ini bisu di browser (codec audio tidak didukung). Kembali dan pilih server AAC ya.');
          showControls();
        }
      }, 4000);
    }

    // Ketukan tombol/panel/player membuka AudioContext yang
    // tertahan autoplay lalu resync, sama seperti pill lama.
    function unlockAssistAudio() {
      primeSharedAudioContext();
      if (audioAssist) audioAssist.unlock();
    }
    function closeAssistPanel() {
      assistPanel.hidden = true;
      assistBtn.setAttribute('aria-expanded', 'false');
      showControls();
    }
    assistBtn.addEventListener('click', function () {
      unlockAssistAudio();
      var subPanel = document.getElementById('subtitle-panel');
      if (subPanel) subPanel.hidden = true;
      var subBtn = document.getElementById('btn-subtitle');
      if (subBtn) subBtn.setAttribute('aria-expanded', 'false');
      assistPanel.hidden = !assistPanel.hidden;
      assistBtn.setAttribute('aria-expanded', String(!assistPanel.hidden));
      renderAssistUI();
      showControls();
    });
    assistPanel.addEventListener('click', unlockAssistAudio);
    document.getElementById('audio-assist-close')
      .addEventListener('click', closeAssistPanel);
    wrap.addEventListener('pointerdown', unlockAssistAudio, true);

    assistToggle.addEventListener('click', function () {
      unlockAssistAudio();
      var busy = audioAssistState === 'loading' ||
        audioAssistState === 'probing';
      if (audioAssistState === 'active' || busy) {
        var assist = audioAssist;
        audioAssist = null;
        audioAssistStartSeq += 1; // batalkan probe/bantuan yang masih dimuat
        audioAssistState = 'off';
        assistFlags = { refilling: false, needsUnlock: false, silent: false };
        assistStatusText = 'Audio dibantu dimatikan.';
        renderAssistUI();
        if (assist) {
          try { assist.disable(); } catch (e) { /* abaikan */ }
        }
        applyVolume();
        toast('Audio dibantu dimatikan. Kalau bisu, pilih server AAC/HLS ya.');
      } else {
        // Nyalakan lagi untuk stream yang sama: probe/bantuan
        // dimulai ulang dari awal.
        audioAssistAttempted = false;
        audioAssistFailure = null;
        startAudioAssist(needsAssist ? 'label' : 'probe');
      }
      showControls();
    });


    // Rasio gambar mengikuti layar perangkat: Fit mentok salah satu
    // sisi, Full memenuhi layar (kepotong), Stretch dipaksa semua sisi.
    var ratioModes = ['fit', 'full', 'stretch'];
    var ratioLabels = { fit: 'Fit', full: 'Full', stretch: 'Stretch' };
    var ratioMode = 'fit';
    try {
      var savedRatio = localStorage.getItem('joyplay.ratio');
      if (ratioModes.indexOf(savedRatio) !== -1) ratioMode = savedRatio;
    } catch (e) { /* abaikan */ }
    function applyRatio() {
      wrap.classList.remove('ratio-fit', 'ratio-full', 'ratio-stretch');
      wrap.classList.add('ratio-' + ratioMode);
      document.getElementById('btn-ratio').classList.toggle('is-on', ratioMode !== 'fit');
      ['fit', 'full', 'stretch'].forEach(function (mode) {
        var icon = document.getElementById('icon-ratio-' + mode);
        if (icon) icon.hidden = mode !== ratioMode;
      });
    }
    applyRatio();
    document.getElementById('btn-ratio').addEventListener('click', function () {
      var next = ratioModes[(ratioModes.indexOf(ratioMode) + 1) % ratioModes.length];
      ratioMode = next;
      try { localStorage.setItem('joyplay.ratio', ratioMode); } catch (e) { /* abaikan */ }
      applyRatio();
      toast('Rasio gambar: ' + ratioLabels[ratioMode]);
      showControls();
    });
    document.getElementById('btn-back10').addEventListener('click', function () { seekBy(-10); showControls(); });
    document.getElementById('btn-fwd10').addEventListener('click', function () { seekBy(10); showControls(); });
    var speedSteps = [1, 1.25, 1.5, 1.75, 2, 0.5, 0.75];
    document.getElementById('btn-speed').addEventListener('click', function () {
      var idx = speedSteps.indexOf(video.playbackRate);
      var next = speedSteps[(idx + 1) % speedSteps.length];
      video.playbackRate = next;
      this.classList.toggle('is-on', next !== 1);
      toast('Kecepatan ' + next + 'x');
      showControls();
    });
    document.getElementById('btn-server').addEventListener('click', goBack);
    document.getElementById('btn-fullscreen').addEventListener('click', function () { toggleFullscreen(); showControls(); });

    // PiP dengan subtitle: Chrome Android tidak menggambar trek
    // subtitle bawaan di jendela PiP, jadi film + teks subtitle
    // digambar ke canvas, lalu canvas itulah yang masuk PiP.
    // Audio ikut dari trek video, atau dari bantuan audio bila aktif.
    var pipBtn = document.getElementById('btn-pip');
    var pipCanvas = null;
    var pipVideo = null;
    var pipFrame = 0;
    function drawPipFrame(force) {
      if (!pipCanvas || (!force && !document.pictureInPictureElement)) return;
      var ctx = pipCanvas.getContext('2d');
      try { ctx.drawImage(video, 0, 0, pipCanvas.width, pipCanvas.height); }
      catch (e) { /* frame belum siap */ }
      var renderText = document.getElementById('subtitle-render-text');
      var text = renderText ? renderText.textContent.trim() : '';
      if (text) {
        var cfg = settings();
        var fontPx = Math.round(pipCanvas.height * 0.052 *
          clampSubtitleSize(cfg.subtitleSize) / 100);
        ctx.font = '700 ' + fontPx + 'px sans-serif';
        ctx.textAlign = 'center';
        ctx.lineJoin = 'round';
        var lines = text.split('\n');
        var lineHeight = fontPx * 1.25;
        var baseY = pipCanvas.height * (1 - (Number(cfg.subtitlePosition) || 0) / 100) -
          fontPx * 0.6;
        lines.forEach(function (line, i) {
          var y = baseY - (lines.length - 1 - i) * lineHeight;
          ctx.strokeStyle = 'rgba(0,0,0,0.9)';
          ctx.lineWidth = Math.max(3, fontPx / 7);
          ctx.strokeText(line, pipCanvas.width / 2, y);
          ctx.fillStyle = '#fff';
          ctx.fillText(line, pipCanvas.width / 2, y);
        });
      }
      pipFrame = requestAnimationFrame(drawPipFrame);
    }
    function stopPipCanvas() {
      cancelAnimationFrame(pipFrame);
      if (pipVideo) {
        pipVideo.pause();
        pipVideo.srcObject = null;
      }
    }
    if (pipBtn) {
      if (!document.pictureInPictureEnabled) pipBtn.hidden = true;
      pipBtn.addEventListener('click', function () {
        if (document.pictureInPictureElement) {
          document.exitPictureInPicture().catch(function () { /* abaikan */ });
          return;
        }
        try {
          var vw = video.videoWidth || 1280;
          var vh = video.videoHeight || 720;
          var scale = Math.min(1, 1280 / vw);
          pipCanvas = document.createElement('canvas');
          pipCanvas.width = Math.round(vw * scale);
          pipCanvas.height = Math.round(vh * scale);
          var stream = pipCanvas.captureStream(30);
          var audioAdded = false;
          if (audioAssist && audioAssist.mediaStream) {
            var assistStream = audioAssist.mediaStream();
            if (assistStream) {
              assistStream.getAudioTracks().forEach(function (t) {
                stream.addTrack(t); audioAdded = true;
              });
            }
          }
          if (!audioAdded && video.captureStream) {
            video.captureStream().getAudioTracks().forEach(function (t) {
              stream.addTrack(t);
            });
          }
          pipVideo = document.createElement('video');
          pipVideo.muted = false;
          pipVideo.playsInline = true;
          pipVideo.srcObject = stream;
          document.body.appendChild(pipVideo);
          pipVideo.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0;pointer-events:none;';
          drawPipFrame(true);
          pipVideo.play().then(function () {
            return pipVideo.requestPictureInPicture();
          }).catch(function () {
            stopPipCanvas();
            toast('PiP tidak bisa dibuka untuk video ini.');
          });
        } catch (e) {
          stopPipCanvas();
          toast('PiP tidak bisa dibuka untuk video ini.');
        }
        showControls();
      });
      var pipMutedVideo = false;
      document.addEventListener('enterpictureinpicture', function () {
        pipBtn.classList.add('is-on');
        // Suara hanya dari jendela PiP, jangan dobel dengan halaman.
        if (audioAssist && audioAssist.setSpeakerMuted) {
          audioAssist.setSpeakerMuted(true);
        } else if (!video.muted) {
          pipMutedVideo = true;
          video.muted = true;
        }
        cancelAnimationFrame(pipFrame);
        drawPipFrame();
      }, true);
      document.addEventListener('leavepictureinpicture', function () {
        pipBtn.classList.remove('is-on');
        if (audioAssist && audioAssist.setSpeakerMuted) {
          audioAssist.setSpeakerMuted(false);
        }
        if (pipMutedVideo) { video.muted = false; pipMutedVideo = false; }
        stopPipCanvas();
      }, true);
    }

    function lockLandscape() {
      try {
        if (screen.orientation && screen.orientation.lock) {
          var result = screen.orientation.lock('landscape');
          if (result && result.catch) result.catch(function () { /* tidak didukung */ });
        }
      } catch (e) { /* abaikan */ }
    }
    function unlockOrientation() {
      try {
        if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
      } catch (e) { /* abaikan */ }
    }
    function toggleFullscreen() {
      if (document.fullscreenElement) {
        unlockOrientation();
        document.exitFullscreen().catch(function () { /* abaikan */ });
      } else if (wrap.parentElement && wrap.parentElement.requestFullscreen) {
        // Layar penuh pada shell player supaya bar atas (rasio,
        // gembok, kembali) ikut tampil, bukan hanya videonya.
        var request = wrap.parentElement.requestFullscreen();
        if (request && request.then) {
          request.then(lockLandscape).catch(function () { /* abaikan */ });
        } else {
          lockLandscape();
        }
      }
    }
    document.addEventListener('fullscreenchange', function () {
      if (!document.fullscreenElement) unlockOrientation();
    });

    var subtitleBtn = document.getElementById('btn-subtitle');
    var subtitlePanel = document.getElementById('subtitle-panel');
    function closeSubtitlePanel() {
      subtitlePanel.hidden = true;
      subtitleBtn.setAttribute('aria-expanded', 'false');
      showControls();
    }
    subtitleBtn.addEventListener('click', function () {
      assistPanel.hidden = true;
      assistBtn.setAttribute('aria-expanded', 'false');
      subtitlePanel.hidden = !subtitlePanel.hidden;
      subtitleBtn.classList.toggle('is-on', !subtitlePanel.hidden);
      subtitleBtn.setAttribute('aria-expanded', String(!subtitlePanel.hidden));
      if (!subtitlePanel.hidden) syncPlayerSubtitleSizeUI();
      showControls();
    });
    document.getElementById('subtitle-close').addEventListener('click', closeSubtitlePanel);
    document.getElementById('subtitle-done').addEventListener('click', closeSubtitlePanel);

    function seekBy(seconds) {
      if (!isFinite(video.duration)) return;
      video.currentTime = Math.min(
        Math.max(0, video.currentTime + seconds),
        Math.max(0, video.duration - 0.25)
      );
      showControls();
    }

    function onKeydown(event) {
      var target = event.target;
      var tag = target && target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      var currentCfg = settings();
      if (event.code === 'Space' || event.key === 'k') {
        event.preventDefault();
        togglePlay();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        seekBy(event.shiftKey ? Number(currentCfg.seekShiftSeconds) || 3 : Number(currentCfg.seekSeconds) || 10);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        seekBy(-(event.shiftKey ? Number(currentCfg.seekShiftSeconds) || 3 : Number(currentCfg.seekSeconds) || 10));
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        desiredVolume = Math.min(1, desiredVolume + 0.1);
        desiredMuted = false;
        applyVolume();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        desiredVolume = Math.max(0, desiredVolume - 0.1);
        desiredMuted = desiredVolume === 0;
        applyVolume();
      } else if (event.key === 'f' || event.key === 'F') {
        toggleFullscreen();
      } else if (event.key === 'm' || event.key === 'M') {
        desiredMuted = !desiredMuted;
        if (!desiredMuted && desiredVolume === 0) desiredVolume = 1;
        applyVolume();
      }
      showControls();
    }
    document.addEventListener('keydown', onKeydown);

    seekBar.addEventListener('input', function () {
      scrubbing = true;
      if (isFinite(video.duration) && video.duration > 0) {
        timeLabel.textContent = formatClock(Number(seekBar.value) / 1000 * video.duration) + ' / ' + formatClock(video.duration);
      }
    });
    seekBar.addEventListener('change', function () {
      if (isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Number(seekBar.value) / 1000 * video.duration;
      }
      scrubbing = false;
      saveCurrentProgress(true);
    });

    function updateSeekUI() {
      var duration = video.duration;
      if (!isFinite(duration) || duration <= 0) return;
      if (!scrubbing) {
        timeLabel.textContent = formatClock(video.currentTime) + ' / ' + formatClock(duration);
        seekBar.value = Math.round(video.currentTime / duration * 1000);
      }
      var buffered = 0;
      try {
        if (video.buffered.length) {
          buffered = video.buffered.end(video.buffered.length - 1) / duration * 100;
        }
      } catch (e) { /* abaikan */ }
      var played = video.currentTime / duration * 100;
      seekBar.style.background =
        'linear-gradient(to right, var(--accent) 0%, var(--accent) ' + played + '%, ' +
        'rgba(245,245,245,0.55) ' + played + '%, rgba(245,245,245,0.55) ' + buffered + '%, ' +
        'rgba(245,245,245,0.22) ' + buffered + '%, rgba(245,245,245,0.22) 100%)';
    }

    async function playNextEpisode() {
      if (!nextVideo) return;
      saveCurrentProgress(true);
      var label = episodeLabel(nextVideo.season, nextVideo.episode) +
        (nextVideo.title || nextVideo.name ? ' · ' + (nextVideo.title || nextVideo.name) : '');
      var prevStream = playerState.stream;
      var prevAddonUrl = playerState.addonUrl || '';
      var ok = await startPlayback({
        type: playerState.type,
        videoId: nextVideo.id,
        prevStream: prevStream,
        fromServerPicker: !!playerState.fromServerPicker,
        onChosen: function (chosen) {
          if (serverPickerState && playerState.meta) {
            serverPickerState.videoId = nextVideo.id;
            serverPickerState.episode = {
              id: nextVideo.id, season: nextVideo.season,
              episode: nextVideo.episode,
              title: nextVideo.title || nextVideo.name || ''
            };
            serverPickerState.subheading =
              episodeLabel(nextVideo.season, nextVideo.episode) +
              (nextVideo.title ? ' \u00b7 ' + nextVideo.title : '');
            serverPickerState.title = playerState.meta.name + ' \u2014 ' +
              serverPickerState.subheading;
            serverPickerState.streamCache = null;
            serverPickerState.resumeAt = 0;
            serverPickerState.lastStream = {
              addonUrl: chosen.addon.manifestUrl,
              url: chosen.stream.url,
              name: chosen.stream.name || '',
              fingerprint: streamFingerprint(chosen.addon.manifestUrl, chosen.stream)
            };
            serverPickerState.restoreLastStream = true;
          }
        },
        title: (playerState.meta ? playerState.meta.name : '') + ' — ' + label,
        meta: playerState.meta,
        episode: {
          id: nextVideo.id, season: nextVideo.season, episode: nextVideo.episode,
          title: nextVideo.title || nextVideo.name || ''
        },
        resumeAt: 0,
        preferAddonUrl: prevAddonUrl,
        backHash: backHash
      });
      if (!ok) toast('Stream episode berikutnya tidak ditemukan.');
    }

    var nextBtn = document.getElementById('btn-next-ep') ||
      document.getElementById('btn-next');
    if (nextBtn) nextBtn.addEventListener('click', playNextEpisode);

    var nextPopup = document.getElementById('next-popup');
    if (nextVideo) {
      document.getElementById('next-popup-title').textContent =
        episodeLabel(nextVideo.season, nextVideo.episode) +
        (nextVideo.title || nextVideo.name ? ' · ' + (nextVideo.title || nextVideo.name) : '');
      document.getElementById('next-cancel').addEventListener('click', function () {
        autoplayCancelled = true;
        creditDismissed = true;
        nextPopup.hidden = true;
      });
      document.getElementById('next-play-now').addEventListener('click', playNextEpisode);
    }

    /* Segmen intro/rekap/credit: IntroDB (IMDb), AniSkip (mal:). */
    var skipSegments = [];
    var creditSegment = null;
    var creditDismissed = false;
    var creditShownAt = 0;
    var skipBtn = document.getElementById('skip-segment');
    (function loadSegments() {
      var metaId = playerState.meta && playerState.meta.id;
      var ep = playerState.episode;
      var url = null;
      if (metaId && /^tt\d+/.test(metaId)) {
        url = 'https://api.introdb.app/segments?imdb_id=' +
          encodeURIComponent(metaId).replace(/%3A/g, ':') +
          (ep && ep.season != null ? '&season=' + ep.season + '&episode=' + ep.episode : '');
      } else if (metaId && /^mal:/.test(metaId) && ep) {
        url = 'https://api.aniskip.com/v2/skip-times/' +
          encodeURIComponent(metaId.slice(4)) + '/' + (ep.episode || 1) +
          '?types[]=op&types[]=ed&types[]=recap&episodeLength=0';
      }
      if (!url) return;
      fetch(url).then(function (r) { return r.ok ? r.json() : null; })
        .then(function (data) {
          if (!data || seq !== renderSeq) return;
          var list = Array.isArray(data) ? data : (data.segments || data.results || []);
          list.forEach(function (seg) {
            var iv = seg.interval || seg;
            var start = Number(seg.start_time != null ? seg.start_time :
              (iv.startTime != null ? iv.startTime : seg.start));
            var end = Number(seg.end_time != null ? seg.end_time :
              (iv.endTime != null ? iv.endTime : seg.end));
            if (!isFinite(start) || !isFinite(end) || end <= start) return;
            var kind = String(seg.segment_type || seg.skipType || seg.type || '')
              .toLowerCase();
            if (/outro|credit|ed/.test(kind)) {
              creditSegment = { start: start, end: end };
            } else {
              skipSegments.push({
                start: start, end: end,
                label: /recap/.test(kind) ? 'Lewati Rekap \u00bb' : 'Lewati Intro \u00bb'
              });
            }
          });
        }).catch(function () { /* tanpa data segmen */ });
    })();
    if (skipBtn) {
      skipBtn.addEventListener('click', function () {
        var t = video.currentTime || 0;
        var seg = skipSegments.filter(function (x) {
          return t >= x.start - 0.5 && t < x.end;
        })[0];
        if (seg) { video.currentTime = seg.end; skipBtn.hidden = true; }
        else if (playerState.type === 'series' && t < 300) {
          video.currentTime = t + 85; skipBtn.hidden = true;
        }
      });
    }

    video.addEventListener('loadedmetadata', function () {
      videoMetadataLoaded = true;
      updateSeekUI();
      if (videoPendingSeek && videoPendingSeek > 0 &&
          isFinite(video.duration) && videoPendingSeek < video.duration - 1) {
        // Jalur muat diganti (langsung <-> proxy) di tengah jalan:
        // kembali ke posisi sebelum gagal, tanpa toast lanjut.
        video.currentTime = videoPendingSeek;
        videoPendingSeek = null;
      } else if (playerState.resumeAt && playerState.resumeAt > 0 &&
          isFinite(video.duration) && playerState.resumeAt < video.duration - 10) {
        video.currentTime = playerState.resumeAt;
        toast('Melanjutkan dari ' + formatClock(playerState.resumeAt) + '.');
      }
      populateAudioTracks();
    });
    video.addEventListener('timeupdate', function () {
      if ((video.currentTime || 0) > videoMaxPosition) {
        videoMaxPosition = video.currentTime || 0;
      }
      updateSeekUI();
      saveCurrentProgress(false);
      var currentCfg = settings();
      var nowT = video.currentTime || 0;
      /* Tombol Lewati Intro/Rekap */
      if (skipBtn && currentCfg.skipMode !== 'off') {
        var activeSeg = skipSegments.filter(function (x) {
          return nowT >= x.start - 0.5 && nowT < x.end - 0.3;
        })[0];
        if (activeSeg && currentCfg.skipMode === 'auto') {
          video.currentTime = activeSeg.end;
          skipBtn.hidden = true;
        } else if (activeSeg) {
          skipBtn.textContent = activeSeg.label;
          skipBtn.hidden = false;
        } else if (!skipSegments.length && playerState.type === 'series' &&
            nowT > 5 && nowT < 300 && currentCfg.skipMode === 'button') {
          skipBtn.textContent = 'Lewati Intro \u00bb';
          skipBtn.hidden = false;
        } else {
          skipBtn.hidden = true;
        }
      } else if (skipBtn) {
        skipBtn.hidden = true;
      }
      /* Bubble credit + episode berikutnya, countdown 10 detik
         sejak bubble tampil, bekerja di setiap episode. */
      if (nextVideo && currentCfg.creditPrompt !== false &&
          !autoplayCancelled && !creditDismissed &&
          isFinite(video.duration) && video.duration > 0) {
        var remaining = video.duration - nowT;
        var inCredit = creditSegment
          ? nowT >= creditSegment.start
          : remaining <= 12;
        if (inCredit && remaining > 0) {
          if (!nextPopupShown) {
            nextPopupShown = true;
            creditShownAt = Date.now();
            nextPopup.hidden = false;
          }
          var countdown = Math.max(0,
            10 - Math.floor((Date.now() - creditShownAt) / 1000));
          document.getElementById('next-popup-count').textContent =
            currentCfg.autoplayNext
              ? 'Episode berikutnya dalam ' + countdown + ' detik\u2026'
              : '';
          if (currentCfg.autoplayNext && countdown <= 0) {
            autoplayCancelled = true;
            playNextEpisode();
          }
        }
      }
    });
    video.addEventListener('progress', updateSeekUI);
    video.addEventListener('play', function () { syncPlayIcon(); showControls(); });
    video.addEventListener('pause', function () {
      syncPlayIcon();
      saveCurrentProgress(true);
      showControls();
    });
    video.addEventListener('ended', function () {
      syncPlayIcon();
      saveCurrentProgress(true);
      var currentCfg = settings();
      if (nextVideo && currentCfg.autoplayNext && !autoplayCancelled) {
        playNextEpisode();
      } else {
        showControls();
      }
    });
    video.addEventListener('playing', function () {
      loadingEl.hidden = true; syncPlayIcon();
      scheduleSilenceCheck();
    });
    video.addEventListener('canplay', function () { loadingEl.hidden = true; });
    video.addEventListener('error', function () {
      if (seq !== renderSeq || failed || !video.src) return;
      var code = video.error && video.error.code;
      var isHlsStream = /\.m3u8(\?|#|$)/i.test(stream.url);
      var decision = decideVideoSource({
        isHls: isHlsStream,
        phase: 'error',
        hasProxyHeaders: hasProxyHeaders,
        usingProxy: videoUsingProxy,
        directAttempted: videoDirectAttempted,
        proxyAttempted: videoProxyAttempted,
        errorCode: code,
        metadataLoaded: videoMetadataLoaded,
        position: videoMaxPosition
      });
      if (decision === 'proxy' || decision === 'direct') {
        // Gagal sebelum video terbukti jalan: coba jalur satunya
        // sekali. Host gaya HDHub menolak muatan langsung elemen
        // video (header khusus tidak terbawa), proxy kita bisa.
        var seekTo = videoMaxPosition > 0
          ? videoMaxPosition
          : (playerState.resumeAt || 0);
        toast(decision === 'proxy'
          ? 'Server file menolak muatan langsung; mencoba lewat proxy…'
          : 'Jalur proxy gagal; mencoba memuat langsung…');
        loadVideoSource(decision === 'proxy', seekTo);
        return;
      }
      diagnoseVideoFailure(code);
    });

    function audioTrackLabel(name, lang, index, isDefault) {
      var label = String(name || '').trim();
      var language = lang ? langLabel(lang) : '';
      if (!label) label = language || ('Audio ' + (index + 1));
      else if (language && label.toLowerCase().indexOf(language.toLowerCase()) === -1 &&
          !/^[a-z]{2,3}(-[a-z]{2})?$/i.test(label)) {
        label += ' · ' + language;
      }
      if ((isDefault || isOriginalText(label)) && !/original/i.test(label)) {
        label += ' · Original';
      }
      return label;
    }

    // Tanpa tombol audio: trek dipilih otomatis sesuai pengaturan dubbing
    // kalau stream-nya memang memisahkan trek (HLS). File langsung di
    // Chrome tidak bisa diganti treknya, itu ditangani urutan server.
    function populateAudioTracks() {
      if (needsAssist) return;
      var tracks = [];
      var applyTrack = null;
      if (hls && hls.audioTracks && hls.audioTracks.length) {
        tracks = hls.audioTracks.map(function (track, i) {
          return {
            index: i,
            lang: track.lang || '',
            isDefault: !!(track.default || track.autoselect),
            label: track.name || track.lang || ''
          };
        });
        applyTrack = function (index) { hls.audioTrack = index; };
      } else if (video.audioTracks && video.audioTracks.length) {
        tracks = Array.prototype.slice.call(video.audioTracks).map(function (track, i) {
          return {
            index: i,
            lang: track.language || '',
            isDefault: !!track.enabled,
            label: track.label || track.language || ''
          };
        });
        applyTrack = function (index) {
          Array.prototype.slice.call(video.audioTracks).forEach(function (track, i) {
            track.enabled = i === index;
          });
        };
      }
      if (!tracks.length || !applyTrack) return;
      var chosen = pickAudioTrack(tracks);
      if (chosen) applyTrack(chosen.index);
    }

    var url = stream.url;
    var isHls = /\.m3u8(\?|#|$)/i.test(url);
    applyVolume();
    startAudioAssist('label');
    if (isHls && window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls();
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.MANIFEST_PARSED, populateAudioTracks);
      hls.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, populateAudioTracks);
      hls.on(window.Hls.Events.ERROR, function (event, data) {
        if (!data || !data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          showError('Stream HLS tidak bisa dimuat. Sumbernya mungkin menolak akses dari browser atau sedang tidak terjangkau. Coba stream lain.');
        } else {
          showError('Format stream HLS ini tidak bisa diputar di browser. Coba stream lain.');
        }
      });
    } else {
      // Stream berheader khusus langsung lewat proxy; tanpa header
      // khusus coba langsung dulu, fallback proxy hanya bila gagal
      // muat (lihat handler error video).
      var initialSource = decideVideoSource({
        isHls: false,
        phase: 'initial',
        hasProxyHeaders: hasProxyHeaders
      });
      loadVideoSource(initialSource === 'proxy', 0);
      video.addEventListener('loadedmetadata', populateAudioTracks);
      video.addEventListener('canplay', populateAudioTracks);
    }
    if (isHls) {
      var playPromise = video.play();
      if (playPromise && playPromise.catch) playPromise.catch(function () { /* autoplay diblokir, user tekan play */ });
    }
    syncPlayIcon();
    showControls();

    cleanupView = function () {
      document.removeEventListener('keydown', onKeydown);
      clearTimeout(hideTimer);
      clearTimeout(silenceTimer);
      audioAssistStartSeq += 1;
      saveCurrentProgress(true);
      if (audioAssist) {
        try { audioAssist.destroy(); } catch (e) { /* abaikan */ }
        audioAssist = null;
      }
      audioAssistState = 'off';
      if (hls) { try { hls.destroy(); } catch (e) { /* abaikan */ } hls = null; }
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) { /* abaikan */ }
      if (subtitleBlobUrl) { URL.revokeObjectURL(subtitleBlobUrl); subtitleBlobUrl = null; }
    };

    loadSubtitleOptions(seq, video, function (blobUrl) {
      if (subtitleBlobUrl) URL.revokeObjectURL(subtitleBlobUrl);
      subtitleBlobUrl = blobUrl;
    });
  }

  async function loadSubtitleOptions(seq, video, onBlobUrl) {
    var select = document.getElementById('subtitle-select');
    var status = document.getElementById('subtitle-status');
    var sizeInput = document.getElementById('subtitle-size');
    var sizeValue = document.getElementById('subtitle-size-value');
    var positionInput = document.getElementById('subtitle-position');
    var positionValue = document.getElementById('subtitle-position-value');
    if (!select) return;

    var rawSubText = '';
    var rawSubLang = '';

    function attachSubtitle(text, lang) {
      Array.prototype.slice.call(video.querySelectorAll('track')).forEach(function (t) { t.remove(); });
      var cfg = settings();
      var linePercent = Math.max(0, Math.min(100, 100 - (Number(cfg.subtitlePosition) || 0)));
      var syncKey = 'joyplay.subSync.' + (playerState ? playerState.videoId : '');
      var offset = Number(storageGet(syncKey)) || 0;
      var blob = new Blob([srtToVtt(text, linePercent, offset)], { type: 'text/vtt' });
      var blobUrl = URL.createObjectURL(blob);
      onBlobUrl(blobUrl);
      var track = document.createElement('track');
      track.kind = 'subtitles';
      track.label = langLabel(lang);
      track.srclang = lang || 'id';
      track.src = blobUrl;
      track.default = true;
      video.appendChild(track);
      var renderText = document.getElementById('subtitle-render-text');
      if (renderText) renderText.textContent = '';
      if (video.textTracks && video.textTracks.length) {
        var tt = video.textTracks[video.textTracks.length - 1];
        tt.mode = document.pictureInPictureElement ? 'showing' : 'hidden';
        tt.addEventListener('cuechange', function () {
          var el = document.getElementById('subtitle-render-text');
          if (!el) return;
          var cues = tt.activeCues ? Array.prototype.slice.call(tt.activeCues) : [];
          el.textContent = cues.map(function (c) {
            return String(c.text || '').replace(/<[^>]+>/g, '');
          }).join('\n');
        });
      }
      applySubtitleStyle();
    }

    function setSubtitleSize(value) {
      var size = clampSubtitleSize(value);
      updateSettings({ subtitleSize: size });
      if (sizeInput) sizeInput.value = size;
      if (sizeValue) sizeValue.textContent = size + '%';
      styleSubtitlePreview(document.getElementById('subtitle-size-preview-text'));
      applySubtitleStyle();
    }
    syncPlayerSubtitleSizeUI();
    if (sizeInput) {
      sizeInput.addEventListener('input', function () {
        setSubtitleSize(Number(sizeInput.value));
      });
    }
    var sizeDown = document.getElementById('subtitle-size-down');
    if (sizeDown) {
      sizeDown.addEventListener('click', function () {
        setSubtitleSize(clampSubtitleSize(settings().subtitleSize) - 10);
      });
    }
    var sizeUp = document.getElementById('subtitle-size-up');
    if (sizeUp) {
      sizeUp.addEventListener('click', function () {
        setSubtitleSize(clampSubtitleSize(settings().subtitleSize) + 10);
      });
    }
    if (positionInput) {
      positionInput.addEventListener('input', function () {
        if (positionValue) positionValue.textContent = positionInput.value + '%';
        updateSettings({ subtitlePosition: Number(positionInput.value) });
        applySubtitleStyle();
      });
    }

    var syncInput = document.getElementById('sub-sync');
    var syncValue = document.getElementById('sub-sync-value');
    var syncKey2 = 'joyplay.subSync.' + (playerState ? playerState.videoId : '');
    function applySync(v) {
      v = Math.max(-10, Math.min(10, Math.round(v * 10) / 10));
      storageSet(syncKey2, String(v));
      if (syncInput) syncInput.value = v;
      if (syncValue) syncValue.textContent = v.toFixed(1) + 'd';
      if (rawSubText) attachSubtitle(rawSubText, rawSubLang);
    }
    if (syncInput) {
      var cur = Number(storageGet(syncKey2)) || 0;
      syncInput.value = cur;
      if (syncValue) syncValue.textContent = cur.toFixed(1) + 'd';
      syncInput.addEventListener('input', function () {
        applySync(Number(syncInput.value));
      });
      document.getElementById('sub-sync-minus').addEventListener('click', function () {
        applySync((Number(storageGet(syncKey2)) || 0) - 0.1);
      });
      document.getElementById('sub-sync-plus').addEventListener('click', function () {
        applySync((Number(storageGet(syncKey2)) || 0) + 0.1);
      });
    }

    await ensureManifests();
    if (seq !== renderSeq) return;

    var type = playerState.type;
    var videoId = playerState.videoId;
    var providers = addons.filter(function (a) { return streamProviders('subtitles', type, videoId).indexOf(a) !== -1; });

    if (!providers.length || !videoId) {
      select.innerHTML = '<option value="">Tidak ada add-on subtitle</option>';
      status.textContent = 'Pasang add-on subtitle di halaman Add-on untuk menampilkan subtitle.';
      return;
    }

    var all = [];
    var subIds = await candidateVideoIds(type, videoId,
      playerState.meta, playerState.episode);
    await Promise.all(providers.map(function (addon) {
      return fetchAllIds(addon, 'subtitles', type, subIds).then(function (subs) {
        subs.forEach(function (s) {
          if (s && s.url) {
            all.push({
              url: s.url,
              lang: String(s.lang || '').toLowerCase(),
              addonName: addon.manifest.name
            });
          }
        });
      });
    }));
    if (seq !== renderSeq) return;

    var seen = {};
    all = all.filter(function (s) {
      if (seen[s.url]) return false;
      seen[s.url] = true;
      return true;
    });

    var cfg = settings();
    if (cfg.subtitleOnlyPreferred) {
      all = all.filter(function (s) { return subtitleRank(s.lang, cfg) <= 1; });
    }
    all.sort(function (a, b) {
      return subtitleRank(a.lang, cfg) - subtitleRank(b.lang, cfg) ||
        langLabel(a.lang).localeCompare(langLabel(b.lang));
    });

    if (!all.length) {
      select.innerHTML = '<option value="">Tidak ada subtitle</option>';
      status.textContent = cfg.subtitleOnlyPreferred
        ? 'Tidak ada subtitle dalam bahasa pilihanmu untuk judul ini.'
        : 'Add-on subtitle tidak menemukan subtitle untuk judul ini.';
      return;
    }

    var langCounts = {};
    all.forEach(function (s) { langCounts[s.lang] = (langCounts[s.lang] || 0) + 1; });

    select.innerHTML = '<option value="">Mati</option>' + all.map(function (s, i) {
      var label = langLabel(s.lang) + (langCounts[s.lang] > 1 ? ' · ' + s.addonName : '');
      return '<option value="' + i + '">' + esc(label) + '</option>';
    }).join('');
    select.disabled = false;
    status.textContent = all.length + ' subtitle tersedia.';
    renderSubtitleList();

    function renderSubtitleList() {
      var list = document.getElementById('subtitle-list');
      if (!list) return;
      list.innerHTML = Array.prototype.map.call(select.options, function (opt) {
        return '<button type="button" class="subtitle-list-item' +
          (opt.value === select.value ? ' is-active' : '') +
          '" data-value="' + esc(opt.value) + '">' + esc(opt.textContent) + '</button>';
      }).join('');
      Array.prototype.forEach.call(list.querySelectorAll('.subtitle-list-item'), function (btn) {
        btn.addEventListener('click', function () {
          select.value = btn.getAttribute('data-value');
          select.dispatchEvent(new Event('change'));
        });
      });
    }

    select.addEventListener('change', async function () {
      renderSubtitleList();
      var value = select.value;
      if (value === '') {
        Array.prototype.slice.call(video.querySelectorAll('track')).forEach(function (t) { t.remove(); });
        var rt = document.getElementById('subtitle-render-text');
        if (rt) rt.textContent = '';
        rawSubText = '';
        rawSubLang = '';
        status.textContent = 'Subtitle dimatikan.';
        status.classList.remove('error');
        return;
      }
      var sub = all[Number(value)];
      status.textContent = 'Memuat subtitle ' + langLabel(sub.lang) + '…';
      status.classList.remove('error');
      try {
        var text = await fetchText(sub.url);
        if (seq !== renderSeq) return;
        if (!text || !text.trim()) throw new Error('kosong');
        rawSubText = text;
        rawSubLang = sub.lang;
        attachSubtitle(text, sub.lang);
        status.textContent = 'Subtitle aktif: ' + langLabel(sub.lang) + '.';
      } catch (e) {
        if (seq !== renderSeq) return;
        status.textContent = 'Subtitle gagal dimuat. Coba pilihan subtitle lain.';
        status.classList.add('error');
        select.value = '';
      }
    });

    // Otomatis aktifkan bahasa utama (lalu bahasa kedua) sesuai pengaturan.
    var chosen = chooseSubtitleIndex(all, cfg);
    if (chosen >= 0) {
      select.value = String(chosen);
      select.dispatchEvent(new Event('change'));
    } else {
      status.textContent = all.length + ' subtitle tersedia, belum ada bahasa ' +
        langLabel(cfg.subtitlePrimary) + '.';
    }
  }

  async function installAddonFromUrl(rawUrl) {
    var url = normalizeManifestUrl(rawUrl);
    if (!url) return { ok: false, message: 'URL tidak valid. Tempel URL manifest yang benar, misalnya https://contoh-addon.com/manifest.json' };
    if (addons.some(function (a) { return a.manifestUrl === url; })) {
      return { ok: false, message: 'Add-on dengan URL ini sudah ada di daftar. Kalau sedang nonaktif, aktifkan lagi lewat sakelarnya, tidak perlu pasang ulang.' };
    }
    try {
      var manifest = await fetchJSON(url);
      if (!validateManifest(manifest)) return { ok: false, message: 'Manifest tidak valid.' };
      if (addons.some(function (a) { return a.manifest && a.manifest.id === manifest.id; })) {
        return { ok: false, message: 'Add-on “' + manifest.name + '” sudah terpasang.' };
      }
      addons.push({ manifestUrl: url, manifest: manifest });
      saveAddons();
      queueAddonSync();
      updateSidebarCount();
      return { ok: true, message: 'Add-on “' + manifest.name + '” terpasang.', manifest: manifest };
    } catch (e) {
      return { ok: false, message: 'Gagal memasang add-on. Pastikan URL manifest-nya benar dan add-on-nya bisa dijangkau, lalu coba lagi.' };
    }
  }

  /* ---------------- View: Add-on ---------------- */

  var RESOURCE_LABELS = {
    catalog: 'Katalog',
    meta: 'Metadata',
    stream: 'Stream',
    subtitles: 'Subtitle',
    addon_catalog: 'Katalog Add-on'
  };

  function addonToggleHTML(addon, index) {
    var on = !addon.disabled;
    return '<label class="addon-toggle" title="' + (on ? 'Nonaktifkan' : 'Aktifkan') + ' add-on">' +
      '<input type="checkbox" class="switch-input" data-toggle-addon="' + index + '"' +
      (on ? ' checked' : '') + ' aria-label="' + (on ? 'Nonaktifkan' : 'Aktifkan') + ' add-on">' +
      '<span class="switch" aria-hidden="true"></span>' +
      '<span class="addon-toggle-label">' + (on ? 'Aktif' : 'Nonaktif') + '</span></label>';
  }

  function addonItemHTML(addon, index) {
    var m = addon.manifest;
    var logo = m && m.logo
      ? '<img class="addon-logo" src="' + esc(m.logo) + '" alt="Logo ' + esc(m.name) + '" onerror="this.outerHTML=\'<div class=&quot;addon-logo addon-logo-fallback&quot;>' + esc((m.name || '?').charAt(0).toUpperCase()) + '</div>\'">'
      : '<div class="addon-logo addon-logo-fallback">' + esc(((m && m.name) || '?').charAt(0).toUpperCase()) + '</div>';

    if (!m) {
      return '<article class="addon-item' + (addon.disabled ? ' addon-disabled' : '') + '">' + logo +
        '<div class="addon-body">' +
        '<div class="addon-name-row"><h3 class="addon-name">Manifest belum termuat</h3>' +
        (addon.disabled ? '<span class="addon-off-badge">Nonaktif</span>' : '') + '</div>' +
        '<p class="addon-desc">Add-on ini tersimpan, tapi manifest-nya belum berhasil dimuat. ' +
        'Periksa koneksi atau URL-nya, lalu muat ulang.</p>' +
        '<p class="addon-url">' + esc(addon.manifestUrl) + '</p>' +
        '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">' +
        addonToggleHTML(addon, index) +
        '<button type="button" class="btn" data-retry-addon="' + index + '">Muat ulang</button>' +
        '<button type="button" class="btn btn-danger" data-remove-addon="' + index + '">Hapus</button>' +
        '</div></article>';
    }

    var chips = resourcesOf(m).map(function (r) {
      var label = RESOURCE_LABELS[r.name] || r.name;
      var cls = (r.name === 'stream' || r.name === 'subtitles') ? 'chip chip-accent' : 'chip';
      return '<span class="' + cls + '">' + esc(label) + '</span>';
    }).join('');

    return '<article class="addon-item' + (addon.disabled ? ' addon-disabled' : '') + '">' + logo +
      '<div class="addon-body">' +
      '<div class="addon-name-row"><h3 class="addon-name">' + esc(m.name) + '</h3>' +
      (m.version ? '<span class="addon-version">v' + esc(m.version) + '</span>' : '') +
      (addon.disabled ? '<span class="addon-off-badge">Nonaktif</span>' : '') + '</div>' +
      (m.description ? '<p class="addon-desc">' + esc(m.description) + '</p>' : '') +
      '<div class="chip-row">' + chips + '</div>' +
      '<p class="addon-url">' + esc(addon.manifestUrl) + '</p>' +
      '</div>' +
      '<div class="addon-actions">' +
      addonToggleHTML(addon, index) +
      (m.behaviorHints && m.behaviorHints.configurable
        ? '<a class="btn" href="' + esc(baseOf(addon.manifestUrl)) +
          '/configure" target="_blank" rel="noopener noreferrer">Konfigurasi</a>'
        : '') +
      '<button type="button" class="btn btn-danger" data-remove-addon="' + index + '">Hapus</button>' +
      '</div></article>';
  }

  var addonFilter = 'all';

  function addonMatchesFilter(addon) {
    if (addonFilter === 'all') return true;
    if (!addon.manifest) return false;
    var types = {};
    (addon.manifest.types || []).forEach(function (t) { types[t] = true; });
    resourcesOf(addon.manifest).forEach(function (r) {
      (r.types || []).forEach(function (t) { types[t] = true; });
    });
    (addon.manifest.catalogs || []).forEach(function (cat) {
      if (cat.type) types[cat.type] = true;
    });
    return !!types[addonFilter];
  }

  function renderAddonList() {
    var listEl = document.getElementById('addon-list');
    if (!listEl) return;
    if (!addons.length) {
      listEl.innerHTML =
        '<div class="empty-state"><h2>Belum ada add-on</h2>' +
        '<p>Tempel URL manifest add-on Stremio di atas untuk memasang add-on pertamamu.</p></div>';
      return;
    }
    var visible = addons
      .map(function (addon, index) { return { addon: addon, index: index }; })
      .filter(function (entry) { return addonMatchesFilter(entry.addon); });
    if (!visible.length) {
      listEl.innerHTML =
        '<p class="inline-note">Tidak ada add-on terpasang untuk tipe ini.</p>';
      return;
    }
    listEl.innerHTML = visible.map(function (entry) {
      return addonItemHTML(entry.addon, entry.index);
    }).join('');
    listEl.querySelectorAll('[data-toggle-addon]').forEach(function (input) {
      input.addEventListener('change', async function () {
        var index = Number(input.getAttribute('data-toggle-addon'));
        var addon = addons[index];
        if (!addon) return;
        addon.disabled = !input.checked;
        saveAddons();
        queueAddonSync();
        updateSidebarCount();
        if (!addon.disabled && !addon.manifest) await ensureManifests();
        renderAddonList();
        toast('Add-on ' + ((addon.manifest && addon.manifest.name) || '') +
          (addon.disabled ? ' dinonaktifkan. Tetap tersimpan di daftar.' : ' diaktifkan lagi.'));
      });
    });
    listEl.querySelectorAll('[data-remove-addon]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var index = Number(btn.getAttribute('data-remove-addon'));
        var removed = addons.splice(index, 1)[0];
        saveAddons();
        queueAddonSync();
        renderAddonList();
        updateSidebarCount();
        toast('Add-on ' + ((removed.manifest && removed.manifest.name) || '') + ' dihapus.');
      });
    });
    listEl.querySelectorAll('[data-retry-addon]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var index = Number(btn.getAttribute('data-retry-addon'));
        btn.disabled = true;
        btn.textContent = 'Memuat…';
        try {
          var m = await fetchJSON(addons[index].manifestUrl);
          if (!validateManifest(m)) throw new Error('invalid');
          addons[index].manifest = m;
          saveAddons();
          renderAddonList();
          toast('Add-on ' + m.name + ' berhasil dimuat.');
        } catch (e) {
          btn.disabled = false;
          btn.textContent = 'Muat ulang';
          toast('Manifest tetap tidak bisa dimuat.');
        }
      });
    });
  }


  /* Kunci PIN 4 digit untuk pengaturan add-on (paritas Android).
     PIN disimpan sebagai hash SHA-256 + salt di perangkat ini,
     tidak pernah plaintext. */
  var pinUnlocked = false;

  function pinRecord() {
    try { return JSON.parse(storageGet('joyplay.pin') || 'null'); }
    catch (e) { return null; }
  }

  function pinDotsHTML(id) {
    return '<div class="pin-dots" data-pin-dots="' + id + '" aria-hidden="true">' +
      '<span class="pin-dot current"></span><span class="pin-dot"></span>' +
      '<span class="pin-dot"></span><span class="pin-dot"></span></div>';
  }
  function bindPinDots(input) {
    if (!input) return;
    var dots = document.querySelector('[data-pin-dots="' + input.id + '"]');
    if (!dots) return;
    function paint() {
      var n = input.value.length;
      Array.prototype.forEach.call(dots.children, function (dot, i) {
        dot.className = 'pin-dot' + (i < n ? ' filled' : i === n ? ' current' : '');
      });
    }
    input.addEventListener('input', paint);
    dots.addEventListener('click', function () { input.focus(); });
    paint();
  }
  async function pinHash(pin, salt) {
    var text = salt + ':' + pin;
    if (window.crypto && crypto.subtle && crypto.subtle.digest) {
      var buf = await crypto.subtle.digest(
        'SHA-256', new TextEncoder().encode(text));
      return Array.prototype.map.call(new Uint8Array(buf), function (b) {
        return ('0' + b.toString(16)).slice(-2);
      }).join('');
    }
    var h = 5381;
    for (var i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    return 'fallback-' + h.toString(16);
  }

  async function savePin(pin) {
    var salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
    storageSet('joyplay.pin', JSON.stringify({
      salt: salt, hash: await pinHash(pin, salt)
    }));
  }

  async function checkPin(pin) {
    var rec = pinRecord();
    if (!rec) return false;
    return (await pinHash(pin, rec.salt)) === rec.hash;
  }

  function pinFormHTML(mode) {
    var create = mode === 'create';
    return '<section class="pin-gate"><div class="pin-card">' +
      '<h1 class="page-title">' + (create ? 'Buat PIN' : 'Masukkan PIN') + '</h1>' +
      '<p class="page-sub">' + (create
        ? 'Buat PIN 4 angka untuk mengunci pengaturan add-on. ' +
          'Hanya yang tahu PIN ini yang bisa membuka dan mengubahnya.'
        : 'Pengaturan add-on terkunci. Masukkan PIN 4 angka untuk membuka.') +
      '</p>' +
      '<form id="pin-form" class="pin-form">' +
      (create ? '<div class="pin-field"><p class="pin-field-label">PIN baru</p>' : '<div class="pin-field pin-field-center">') +
      pinDotsHTML('pin-value') +
      '<input class="pin-hidden-input" id="pin-value" type="password" ' +
      'inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" ' +
      'aria-label="PIN 4 angka" required></div>' +
      (create
        ? '<div class="pin-field"><p class="pin-field-label">Ulangi PIN</p>' +
          pinDotsHTML('pin-confirm') +
          '<input class="pin-hidden-input" id="pin-confirm" type="password" ' +
          'inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" ' +
          'aria-label="Ulangi PIN" required></div>'
        : '') +
      '<p class="form-status" id="pin-status" role="status" aria-live="polite"></p>' +
      '</form></div></section>';
  }

  async function viewAddons() {
    if (pinUnlocked) { viewAddonsUnlocked(); return; }
    ++renderSeq;
    setActiveNav('addons');
    var create = !pinRecord();
    app.innerHTML = pinFormHTML(create ? 'create' : 'enter');
    var form = document.getElementById('pin-form');
    var status = document.getElementById('pin-status');
    document.getElementById('pin-value').focus();
    ['pin-value', 'pin-confirm'].forEach(function (id) {
      bindPinDots(document.getElementById(id));
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('input', function () {
        el.value = el.value.replace(/\D/g, '').slice(0, 4);
        if (el.value.length === 4) {
          if (create && id === 'pin-value') {
            document.getElementById('pin-confirm').focus();
          } else if (form.requestSubmit) form.requestSubmit();
        }
      });
    });
    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var pin = document.getElementById('pin-value').value.trim();
      status.className = 'form-status error';
      if (!/^[0-9]{4}$/.test(pin)) {
        status.textContent = 'PIN harus tepat 4 angka.';
        return;
      }
      if (create) {
        var confirmPin = document.getElementById('pin-confirm').value.trim();
        if (pin !== confirmPin) {
          status.textContent = 'PIN dan ulangannya tidak sama. Coba lagi.';
          return;
        }
        await savePin(pin);
        pinUnlocked = true;
        toast('PIN dibuat. Pengaturan add-on sekarang terkunci PIN.');
        viewAddonsUnlocked();
      } else if (await checkPin(pin)) {
        pinUnlocked = true;
        viewAddonsUnlocked();
      } else {
        status.textContent = 'PIN salah. Coba lagi.';
        var pv = document.getElementById('pin-value');
        pv.value = ''; pv.dispatchEvent(new Event('input')); pv.focus();
      }
    });
  }

  async function viewAddonsUnlocked() {
    var seq = ++renderSeq;
    setActiveNav('addons');
    app.innerHTML =
      '<p class="eyebrow">Pengaturan</p>' +
      '<h1 class="page-title">Add-on</h1>' +
      '<p class="page-sub">Joyplay datang dalam keadaan kosong. Katalog, stream, dan subtitle ' +
      'semuanya datang dari add-on yang kamu pasang di sini.</p>' +
      '<p id="sync-status" class="sync-status sync-' + syncStatus + '" role="status" aria-live="polite">' +
      esc(syncStatusText()) + '</p>' +
      '<section class="addon-form-card"><h2>Kunci PIN</h2>' +
      '<p>Pengaturan add-on terkunci PIN 4 angka.</p>' +
      '<form class="pin-change-form" id="pin-change-form">' +
      '<div class="pin-field"><p class="pin-field-label">PIN saat ini</p>' +
      pinDotsHTML('pin-current') +
      '<input class="pin-hidden-input" id="pin-current" type="password" inputmode="numeric" ' +
      'pattern="[0-9]{4}" maxlength="4" aria-label="PIN saat ini" required></div>' +
      '<div class="pin-field"><p class="pin-field-label">PIN baru</p>' +
      pinDotsHTML('pin-new') +
      '<input class="pin-hidden-input" id="pin-new" type="password" inputmode="numeric" ' +
      'pattern="[0-9]{4}" maxlength="4" aria-label="PIN baru" required></div>' +
      '<div class="pin-field"><p class="pin-field-label">Ulangi PIN baru</p>' +
      pinDotsHTML('pin-new-confirm') +
      '<input class="pin-hidden-input" id="pin-new-confirm" type="password" inputmode="numeric" ' +
      'pattern="[0-9]{4}" maxlength="4" aria-label="Ulangi PIN baru" required></div>' +
      '<button type="submit" class="btn pin-change-submit">Ganti PIN</button></form>' +
      '<p class="form-status" id="pin-change-status" role="status" aria-live="polite"></p></section>' +
      '<section class="addon-form-card">' +
      '<h2>Pasang add-on</h2>' +
      '<p>Tempel URL manifest add-on Stremio, biasanya berakhiran <code>/manifest.json</code>. ' +
      'Kalau add-on-nya punya halaman konfigurasi, selesaikan konfigurasinya dulu di sana, ' +
      'lalu salin URL manifest hasil konfigurasinya ke sini.</p>' +
      '<form class="addon-form" id="addon-form">' +
      '<input class="text-input" id="addon-url" type="url" inputmode="url" ' +
      'placeholder="https://contoh-addon.com/manifest.json" aria-label="URL manifest add-on" required>' +
      '<button type="submit" class="btn btn-primary" id="addon-submit">Pasang</button>' +
      '</form>' +
      '<p class="form-status" id="addon-status" role="status" aria-live="polite"></p>' +
      '</section>' +
      '<div class="discover-head"><h2 class="section-title" style="margin:0">Terpasang</h2>' +
      '<div class="segmented" role="tablist" aria-label="Filter tipe add-on">' +
      [['all', 'Semua'], ['movie', 'Film'], ['series', 'Series']].map(function (pair) {
        return '<button type="button" data-addon-filter="' + pair[0] + '"' +
          (addonFilter === pair[0] ? ' class="active"' : '') + '>' + pair[1] + '</button>';
      }).join('') +
      '</div></div>' +
      '<div class="addon-list" id="addon-list"></div>' +
      '<section class="addon-form-card"><h2>Jelajahi Katalog Add-on</h2>' +
      '<input class="text-input addon-catalog-search" id="addon-catalog-search" ' +
      'type="search" placeholder="Cari add-on…" aria-label="Cari add-on di katalog" autocomplete="off">' +
      '<div class="search-history">' +
      '<button type="button" class="search-filter-chip active" data-addon-cat="official">Resmi</button>' +
      '<button type="button" class="search-filter-chip" data-addon-cat="community">Komunitas</button>' +
      '</div><div id="addon-catalog"><p class="inline-note">Memuat katalog\u2026</p></div></section>';

    app.querySelectorAll('[data-addon-filter]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        addonFilter = btn.getAttribute('data-addon-filter');
        app.querySelectorAll('[data-addon-filter]').forEach(function (b) {
          b.classList.toggle('active', b === btn);
        });
        renderAddonList();
      });
    });

    renderAddonList();
    await ensureManifests();
    if (seq !== renderSeq) return;
    renderAddonList();

    var addonCatalogEntries = [];
    var addonCatalogId = 'official';
    function renderAddonCatalog() {
      var box = document.getElementById('addon-catalog');
      if (!box) return;
      var query = ((document.getElementById('addon-catalog-search') || {}).value || '')
        .trim().toLowerCase();
      var entries = addonCatalogEntries.filter(function (entry) {
        if (!query) return true;
        var m = entry.manifest || {};
        return ((m.name || '') + ' ' + (m.description || ''))
          .toLowerCase().indexOf(query) !== -1;
      });
      box.innerHTML = entries.length ? entries.map(function (entry) {
          var m = entry.manifest || {};
          var installed = addons.some(function (a) {
            return a.manifestUrl === entry.transportUrl;
          });
          return '<div class="setting-row"><span class="setting-text">' +
            '<span class="setting-label">' + esc(m.name || entry.transportUrl) + '</span>' +
            '<span class="setting-desc">' + esc(m.description || '') + '</span></span>' +
            '<button type="button" class="btn' + (installed ? '' : ' btn-primary') +
            '" data-install-catalog="' + esc(entry.transportUrl) + '"' +
            (installed ? ' disabled' : '') + '>' +
            (installed ? 'Terpasang' : 'Pasang') + '</button></div>';
        }).join('') : '<p class="inline-note">Tidak ditemukan.</p>';
      box.querySelectorAll('[data-install-catalog]').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          btn.disabled = true;
          btn.textContent = 'Memasang\u2026';
          var result = await installAddonFromUrl(
            btn.getAttribute('data-install-catalog'));
          toast(result.message);
          renderAddonList();
          renderAddonCatalog();
        });
      });
    }
    async function loadAddonCatalog(catId) {
      addonCatalogId = catId;
      var box = document.getElementById('addon-catalog');
      if (!box) return;
      box.innerHTML = '<p class="inline-note">Memuat katalog\u2026</p>';
      try {
        var data = await fetchJSON(
          'https://v3-cinemeta.strem.io/addon_catalog/all/' + catId + '.json');
        if (seq !== renderSeq) return;
        addonCatalogEntries = (data && data.addons) || [];
        renderAddonCatalog();
      } catch (e) {
        box.innerHTML = '<p class="inline-error">Katalog add-on tidak bisa dimuat.</p>';
      }
    }
    var addonCatalogSearch = document.getElementById('addon-catalog-search');
    if (addonCatalogSearch) {
      addonCatalogSearch.addEventListener('input', renderAddonCatalog);
    }
    app.querySelectorAll('[data-addon-cat]').forEach(function (chip) {
      chip.addEventListener('click', function () {
        app.querySelectorAll('[data-addon-cat]').forEach(function (c) {
          c.classList.toggle('active', c === chip);
        });
        loadAddonCatalog(chip.getAttribute('data-addon-cat'));
      });
    });
    loadAddonCatalog('official');

    ['pin-current', 'pin-new', 'pin-new-confirm'].forEach(function (id) {
      var el = document.getElementById(id);
      bindPinDots(el);
      if (el) el.addEventListener('input', function () {
        el.value = el.value.replace(/\D/g, '').slice(0, 4);
        if (el.value.length === 4) {
          var nextId = id === 'pin-current' ? 'pin-new'
            : id === 'pin-new' ? 'pin-new-confirm' : null;
          if (nextId) document.getElementById(nextId).focus();
        }
      });
    });
    var pinChangeForm = document.getElementById('pin-change-form');
    if (pinChangeForm) pinChangeForm.addEventListener('submit', async function (event) {
      event.preventDefault();
      var st = document.getElementById('pin-change-status');
      var cur = document.getElementById('pin-current').value.trim();
      var next = document.getElementById('pin-new').value.trim();
      var nextConfirm = document.getElementById('pin-new-confirm').value.trim();
      st.className = 'form-status error';
      if (!(await checkPin(cur))) { st.textContent = 'PIN saat ini salah.'; return; }
      if (!/^[0-9]{4}$/.test(next)) { st.textContent = 'PIN baru harus tepat 4 angka.'; return; }
      if (next !== nextConfirm) { st.textContent = 'PIN baru dan ulangannya tidak sama.'; return; }
      await savePin(next);
      pinChangeForm.reset();
      st.className = 'form-status ok';
      st.textContent = 'PIN berhasil diganti.';
      toast('PIN berhasil diganti.');
    });

    var form = document.getElementById('addon-form');
    var input = document.getElementById('addon-url');
    var submit = document.getElementById('addon-submit');
    var status = document.getElementById('addon-status');

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      status.className = 'form-status';
      submit.disabled = true;
      submit.textContent = 'Memuat…';
      status.textContent = 'Mengambil manifest add-on…';
      try {
        var result = await installAddonFromUrl(input.value);
        status.textContent = result.message;
        status.classList.add(result.ok ? 'ok' : 'error');
        if (result.ok) {
          input.value = '';
          renderAddonList();
          toast(result.message);
        }
      } finally {
        submit.disabled = false;
        submit.textContent = 'Pasang';
      }
    });
  }

  /* ---------------- View: Pustaka ---------------- */

  var libraryFilter = 'all';

  function libraryCardHTML(item, entranceAttrs) {
    var watched = isWatched(item.id);
    return '<div class="library-card"' + (entranceAttrs || '') + '>' +
      '<a class="poster-card" href="#/detail/' + encodeURIComponent(item.type) + '/' +
      encodeURIComponent(item.id) + '">' +
      '<div class="poster-frame"><div class="poster-fallback">' + esc(item.name || '?') + '</div>' +
      (item.poster
        ? '<img src="' + esc(item.poster) + '" alt="Poster ' + esc(item.name || '') +
          '" loading="lazy" decoding="async" fetchpriority="low" onerror="this.remove()">'
        : '') +
      (watched ? '<span class="watched-badge poster-watched">✓ Ditonton</span>' : '') +
      '</div>' +
      '<p class="poster-name">' + esc(item.name || 'Tanpa judul') + '</p>' +
      '<p class="poster-meta">' + esc([typeLabel(item.type), item.year || ''].filter(Boolean).join(' · ')) + '</p>' +
      '</a>' +
      '<div class="library-actions">' +
      '<button type="button" class="btn btn-small" data-library-watched="' +
      esc(libraryKey(item.type, item.id)) + '">' +
      (watched ? 'Belum Ditonton' : 'Sudah Ditonton') + '</button>' +
      '<button type="button" class="btn btn-small btn-danger" data-library-remove="' +
      esc(libraryKey(item.type, item.id)) + '">Hapus</button>' +
      '</div></div>';
  }

  function viewLibrary() {
    var seq = ++renderSeq;
    setActiveNav('library');

    function render() {
      if (seq !== renderSeq) return;
      var continueList = continueWatchingList().filter(function (p) {
        return libraryFilter === 'all' || p.type === libraryFilter;
      });
      var items = userData.library
        .filter(function (item) { return libraryFilter === 'all' || item.type === libraryFilter; })
        .slice()
        .sort(function (a, b) {
          return Math.max(b.lastWatchedAt || 0, b.addedAt || 0) -
            Math.max(a.lastWatchedAt || 0, a.addedAt || 0);
        });
      var continueEntrance = posterEntranceBatch('library-continue');
      var libraryEntrance = posterEntranceBatch('library');

      app.innerHTML =
        '<p class="eyebrow">Koleksimu</p>' +
        '<h1 class="page-title">Pustaka</h1>' +
        '<p class="sync-status sync-' + userdataSyncStatus + '" data-userdata-sync role="status">' +
        esc(userdataSyncStatus === 'synced' ? 'Tersinkron ke akun'
          : userdataSyncStatus === 'syncing' ? 'Menyinkronkan ke akun…'
          : 'Hanya tersimpan di perangkat ini') + '</p>' +
        '<div class="segmented library-filter" role="tablist" aria-label="Filter pustaka">' +
        [['all', 'Semua'], ['movie', 'Film'], ['series', 'Series']].map(function (pair) {
          return '<button type="button" data-library-filter="' + pair[0] + '"' +
            (libraryFilter === pair[0] ? ' class="active"' : '') + '>' + pair[1] + '</button>';
        }).join('') +
        '</div>' +
        (continueList.length
          ? '<section class="catalog-section"><div class="catalog-head">' +
            '<h2 class="catalog-title">Lanjutkan Menonton</h2></div>' +
            '<div class="poster-row continue-row">' +
            continueList.map(function (progress) {
              return continueCardHTML(progress, continueEntrance(progress.videoId));
            }).join('') + '</div></section>'
          : '') +
        '<h2 class="section-title">Daftar Saya</h2>' +
        (items.length
          ? '<div class="poster-grid library-grid">' +
            items.map(function (item) {
              return libraryCardHTML(item,
                libraryEntrance(item.type + ':' + item.id));
            }).join('') + '</div>'
          : '<div class="empty-state"><h2>Pustaka masih kosong</h2>' +
            '<p>Tambahkan film atau series dari halaman detailnya dengan tombol ' +
            '“Tambah ke Pustaka”, nanti judulnya muncul di sini dan mengikuti akunmu ' +
            'di perangkat mana pun.</p>' +
            '<a class="btn btn-primary" href="#/discover">Jelajah judul</a></div>');

      app.querySelectorAll('[data-library-filter]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          libraryFilter = btn.getAttribute('data-library-filter');
          render();
        });
      });
      bindContinueCards(app, render);
      app.querySelectorAll('[data-library-remove]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var parts = btn.getAttribute('data-library-remove').split(':');
          snapDelete(btn.closest('.library-card'), function () {
            removeFromLibrary(parts[0], parts.slice(1).join(':'));
            toast('Dihapus dari Pustaka.');
            render();
          });
        });
      });
      app.querySelectorAll('[data-library-watched]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var parts = btn.getAttribute('data-library-watched').split(':');
          var type = parts[0];
          var id = parts.slice(1).join(':');
          setWatched({ id: id, type: type, videoId: id }, !isWatched(id));
          render();
        });
      });
    }

    render();
  }

  /* ---------------- View: Pengaturan ---------------- */

  function languageOptionsHTML(selected, includeNone, includeOriginal) {
    return (includeNone ? '<option value="">Tidak ada</option>' : '') +
      (includeOriginal
        ? '<option value="original"' + (selected === 'original' ? ' selected' : '') +
          '>Bahasa original film</option>'
        : '') +
      SUBTITLE_LANGUAGES.map(function (code) {
        return '<option value="' + code + '"' +
          (langGroup(selected) === code ? ' selected' : '') + '>' +
          esc(langLabel(code)) + '</option>';
      }).join('');
  }

  function switchRowHTML(id, label, description, checked) {
    return '<label class="setting-row setting-switch-row" for="' + id + '">' +
      '<span class="setting-text"><span class="setting-label">' + esc(label) + '</span>' +
      (description ? '<span class="setting-desc">' + esc(description) + '</span>' : '') +
      '</span>' +
      '<input type="checkbox" class="switch-input" id="' + id + '"' +
      (checked ? ' checked' : '') + '>' +
      '<span class="switch" aria-hidden="true"></span></label>';
  }

  function viewSettings() {
    var seq = ++renderSeq;
    setActiveNav('settings');
    var cfg = settings();

    app.innerHTML =
      '<p class="eyebrow">' + t('preferences') + '</p>' +
      '<h1 class="page-title">' + t('settings') + '</h1>' +
      '<p class="page-sub">Pengaturan ini tersimpan per akun dan mengikuti kamu di perangkat mana pun.</p>' +
      '<p class="sync-status sync-' + userdataSyncStatus + '" data-userdata-sync role="status">' +
      esc(userdataSyncStatus === 'synced' ? 'Tersinkron ke akun'
        : userdataSyncStatus === 'syncing' ? 'Menyinkronkan ke akun…'
        : 'Hanya tersimpan di perangkat ini') + '</p>' +

      '<section class="settings-card"><h2 class="section-title">' + t('interface') + '</h2>' +
      '<div class="setting-row setting-dropdown-row"><label class="setting-text" for="set-app-language">' +
      '<span class="setting-label">' + t('appLanguage') + '</span></label>' +
      '<select id="set-app-language" class="text-input setting-select">' +
      '<option value="id"' + (cfg.appLanguage !== 'en' ? ' selected' : '') + '>Bahasa Indonesia</option>' +
      '<option value="en"' + (cfg.appLanguage === 'en' ? ' selected' : '') + '>English</option>' +
      '</select></div>' +
      switchRowHTML('set-spotlight', 'Tampilkan spotlight di beranda',
        'Hero besar berganti dari katalog populer di bagian atas beranda.', cfg.spotlight) +
      switchRowHTML('set-only-playable', 'Hanya tampilkan server yang bisa diputar di browser',
        'Di Pilih Server, server yang terbukti tidak bisa diputar di browser ini disembunyikan. ' +
        'Kalau semua server tidak ramah browser, semuanya tetap ditampilkan.', cfg.onlyPlayableStreams) +
      '</section>' +

      '<section class="settings-card"><h2 class="section-title">Player · Subtitle</h2>' +
      '<div class="setting-row"><label class="setting-text" for="set-sub-primary">' +
      '<span class="setting-label">Bahasa subtitle utama</span>' +
      '<span class="setting-desc">Diaktifkan otomatis saat video diputar.</span></label>' +
      '<select id="set-sub-primary" class="text-input">' +
      languageOptionsHTML(cfg.subtitlePrimary, false) + '</select></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-sub-secondary">' +
      '<span class="setting-label">Bahasa subtitle kedua</span>' +
      '<span class="setting-desc">Dipakai bila bahasa utama tidak tersedia.</span></label>' +
      '<select id="set-sub-secondary" class="text-input">' +
      languageOptionsHTML(cfg.subtitleSecondary, true) + '</select></div>' +
      switchRowHTML('set-sub-only', 'Hanya tampilkan bahasa pilihan',
        'Daftar subtitle di player hanya berisi bahasa utama dan kedua.', cfg.subtitleOnlyPreferred) +
      '<div class="setting-row"><label class="setting-text" for="set-sub-size">' +
      '<span class="setting-label">Ukuran subtitle</span></label>' +
      '<span class="setting-range"><input type="range" id="set-sub-size" min="50" max="200" step="5" value="' +
      esc(clampSubtitleSize(cfg.subtitleSize)) + '"><span id="set-sub-size-value">' +
      esc(clampSubtitleSize(cfg.subtitleSize)) + '%</span></span></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-sub-position">' +
      '<span class="setting-label">Posisi vertikal dari bawah</span></label>' +
      '<span class="setting-range"><input type="range" id="set-sub-position" min="0" max="40" step="1" value="' +
      esc(cfg.subtitlePosition) + '"><span id="set-sub-position-value">' + esc(cfg.subtitlePosition) + '%</span></span></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-sub-color">' +
      '<span class="setting-label">Warna teks subtitle</span></label>' +
      '<input type="color" id="set-sub-color" class="color-input" value="' + esc(cfg.subtitleColor) + '"></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-sub-bg">' +
      '<span class="setting-label">Warna latar subtitle</span></label>' +
      '<input type="color" id="set-sub-bg" class="color-input" value="' + esc(cfg.subtitleBackground) + '"></div>' +
      switchRowHTML('set-sub-bg-transparent', 'Latar subtitle transparan',
        'Abaikan warna latar dan tampilkan teks langsung di atas video.', cfg.subtitleBackgroundTransparent) +
      switchRowHTML('set-sub-bold', 'Subtitle tebal (bold)', '', cfg.subtitleBold) +
      '<div class="subtitle-preview" id="subtitle-preview">' +
      '<span>Contoh subtitle bahasa Indonesia</span></div>' +
      '</section>' +

      '<section class="settings-card"><h2 class="section-title">Player · Audio / Dubbing</h2>' +
      '<div class="setting-row"><label class="setting-text" for="set-audio-primary">' +
      '<span class="setting-label">Bahasa dubbing utama</span>' +
      '<span class="setting-desc">Dipilih otomatis di player dan servernya diurutkan paling atas. ' +
      'Bahasa original film berarti suara asli filmnya, bukan dubbing bahasa lain.</span></label>' +
      '<select id="set-audio-primary" class="text-input">' +
      languageOptionsHTML(cfg.audioPrimary, false, true) + '</select></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-audio-secondary">' +
      '<span class="setting-label">Bahasa dubbing kedua</span>' +
      '<span class="setting-desc">Dipakai bila bahasa utama tidak tersedia.</span></label>' +
      '<select id="set-audio-secondary" class="text-input">' +
      languageOptionsHTML(cfg.audioSecondary, true, true) + '</select></div>' +
      switchRowHTML('set-audio-only', 'Hanya tampilkan bahasa pilihan',
        'Daftar trek audio di player hanya berisi bahasa utama dan kedua.', cfg.audioOnlyPreferred) +
      '</section>' +

      '<section class="settings-card"><h2 class="section-title">Player · Putar Otomatis</h2>' +
      switchRowHTML('set-autoplay', 'Putar episode berikutnya otomatis',
        'Popup hitung mundur muncul menjelang episode selesai.', cfg.autoplayNext) +
      '<div class="setting-row"><label class="setting-text" for="set-autoplay-seconds">' +
      '<span class="setting-label">Durasi popup (detik)</span></label>' +
      '<input type="number" id="set-autoplay-seconds" class="text-input setting-number" min="0" max="120" step="1" value="' +
      esc(cfg.autoplayPopupSeconds) + '"></div>' +
      '</section>' +

      '<section class="settings-card"><h2 class="section-title">Intro, Credit &amp; Episode Berikutnya</h2>' +
      '<div class="setting-row"><label class="setting-text" for="set-skip-mode">' +
      '<span class="setting-label">Lewati intro &amp; rekap</span></label>' +
      '<select id="set-skip-mode" class="text-input">' +
      '<option value="button"' + (cfg.skipMode === 'button' ? ' selected' : '') + '>Tampilkan tombol</option>' +
      '<option value="auto"' + (cfg.skipMode === 'auto' ? ' selected' : '') + '>Otomatis lewati</option>' +
      '<option value="off"' + (cfg.skipMode === 'off' ? ' selected' : '') + '>Mati</option>' +
      '</select></div>' +
      switchRowHTML('set-credit-prompt', 'Pilihan credit scene',
        'Bubble Tonton Credit / Episode Berikutnya saat credit title.', cfg.creditPrompt !== false) +
      '<div class="setting-row"><label class="setting-text" for="set-next-server">' +
      '<span class="setting-label">Server episode berikutnya</span></label>' +
      '<select id="set-next-server" class="text-input">' +
      '<option value="same"' + (cfg.nextServerMode !== 'best' ? ' selected' : '') + '>Server sama dulu</option>' +
      '<option value="best"' + (cfg.nextServerMode === 'best' ? ' selected' : '') + '>Server terbaik</option>' +
      '</select></div>' +
      '</section>' +

      '<section class="settings-card"><h2 class="section-title">Player · Kontrol</h2>' +
      '<div class="setting-row"><label class="setting-text" for="set-seek">' +
      '<span class="setting-label">Seek tombol panah (detik)</span>' +
      '<span class="setting-desc">Panah kiri/kanan di keyboard saat memutar.</span></label>' +
      '<input type="number" id="set-seek" class="text-input setting-number" min="1" max="120" step="1" value="' +
      esc(cfg.seekSeconds) + '"></div>' +
      '<div class="setting-row"><label class="setting-text" for="set-seek-shift">' +
      '<span class="setting-label">Seek Shift + panah (detik)</span></label>' +
      '<input type="number" id="set-seek-shift" class="text-input setting-number" min="1" max="60" step="1" value="' +
      esc(cfg.seekShiftSeconds) + '"></div>' +
      '<p class="inline-note">Pintasan player: Spasi putar/jeda, panah kiri/kanan seek, ' +
      'panah atas/bawah volume, F layar penuh, M bisu.</p>' +
      '</section>';

    function bindSwitch(id, key) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function () {
        var patch = {};
        patch[key] = el.checked;
        updateSettings(patch);
        applySubtitleStyle();
        refreshPreview();
      });
    }
    function bindValue(id, key, parse) {
      var el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('change', function () {
        var patch = {};
        patch[key] = parse ? parse(el.value) : el.value;
        updateSettings(patch);
        applySubtitleStyle();
        refreshPreview();
      });
    }
    function refreshPreview() {
      var preview = document.getElementById('subtitle-preview');
      if (!preview || seq !== renderSeq) return;
      var current = settings();
      var span = preview.querySelector('span');
      span.style.fontSize = (17 * clampSubtitleSize(current.subtitleSize) / 100) + 'px';
      span.style.color = current.subtitleColor;
      span.style.background = current.subtitleBackgroundTransparent
        ? 'transparent'
        : hexToRgba(current.subtitleBackground, 0.75);
      span.style.fontWeight = current.subtitleBold ? '700' : '400';
      span.style.bottom = (Number(current.subtitlePosition) || 0) + '%';
    }

    var langSelect = document.getElementById('set-app-language');
    if (langSelect) langSelect.addEventListener('change', function () {
      updateSettings({ appLanguage: langSelect.value });
      applyNavLanguage(); viewSettings();
    });
    bindSwitch('set-spotlight', 'spotlight');
    bindSwitch('set-only-playable', 'onlyPlayableStreams');
    bindValue('set-sub-primary', 'subtitlePrimary');
    bindValue('set-sub-secondary', 'subtitleSecondary');
    bindSwitch('set-sub-only', 'subtitleOnlyPreferred');
    bindSwitch('set-sub-bg-transparent', 'subtitleBackgroundTransparent');
    bindSwitch('set-sub-bold', 'subtitleBold');
    bindValue('set-audio-primary', 'audioPrimary');
    bindValue('set-audio-secondary', 'audioSecondary');
    bindSwitch('set-audio-only', 'audioOnlyPreferred');
    bindValue('set-sub-color', 'subtitleColor');
    bindValue('set-sub-bg', 'subtitleBackground');
    bindSwitch('set-autoplay', 'autoplayNext');
    bindValue('set-skip-mode', 'skipMode');
    bindSwitch('set-credit-prompt', 'creditPrompt');
    bindValue('set-next-server', 'nextServerMode');
    var restoreRowsBtn = document.getElementById('set-restore-rows');
    if (restoreRowsBtn) restoreRowsBtn.addEventListener('click', function () {
      updateSettings({ hiddenRows: [] });
      toast('Semua baris katalog ditampilkan lagi.');
      viewSettings();
    });
    bindValue('set-autoplay-seconds', 'autoplayPopupSeconds', function (v) {
      return Math.max(0, Math.min(120, Number(v) || 0));
    });
    bindValue('set-seek', 'seekSeconds', function (v) {
      return Math.max(1, Math.min(120, Number(v) || 10));
    });
    bindValue('set-seek-shift', 'seekShiftSeconds', function (v) {
      return Math.max(1, Math.min(60, Number(v) || 3));
    });

    var sizeInput = document.getElementById('set-sub-size');
    if (sizeInput) {
      sizeInput.addEventListener('input', function () {
        document.getElementById('set-sub-size-value').textContent = sizeInput.value + '%';
        updateSettings({ subtitleSize: Number(sizeInput.value) });
        applySubtitleStyle();
        refreshPreview();
      });
    }
    var positionInput = document.getElementById('set-sub-position');
    if (positionInput) {
      positionInput.addEventListener('input', function () {
        document.getElementById('set-sub-position-value').textContent = positionInput.value + '%';
        updateSettings({ subtitlePosition: Number(positionInput.value) });
        refreshPreview();
      });
    }
    refreshPreview();
  }

  /* ---------------- View: Profil ---------------- */

  function viewProfile() {
    ++renderSeq;
    setActiveNav('profile');
    var prof = activeProfile();
    var displayName = prof ? prof.name : (currentUsername || 'Tamu');
    var initial = displayName.charAt(0).toUpperCase() || '?';
    var active = addons.filter(function (a) { return !a.disabled; }).length;
    var chevron =
      '<svg class="profile-menu-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="m9 5 7 7-7 7"/></svg>';
    function menuLink(href, icon, label, detail, detailId) {
      return '<a class="profile-menu-item" href="' + href + '">' +
        '<span class="profile-menu-icon">' + icon + '</span>' +
        '<span class="profile-menu-copy"><strong>' + label + '</strong>' +
        (detail ? '<small' + (detailId ? ' id="' + detailId + '"' : '') + '>' + detail + '</small>' : '') +
        '</span>' + chevron + '</a>';
    }
    var addonIcon =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/>' +
      '<rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>';
    var settingsIcon =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="3.2"/>' +
      '<path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.24.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/></svg>';
    var logoutIcon =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/></svg>';

    app.innerHTML =
      '<section class="profile-page">' +
      '<div class="profile-hero">' +
      '<span class="profile-page-avatar" aria-hidden="true">' +
      (prof ? avatarSVG(prof.avatar, 72) : esc(initial)) + '</span>' +
      '<div class="profile-hero-copy">' +
      '<p class="eyebrow">Profil</p>' +
      '<h1 class="page-title">' + esc(displayName) + '</h1>' +
      '<p>' + (profileOpen ? 'Mode tamu di perangkat ini' : 'Profil Joyplay kamu') + '</p>' +
      '</div></div>' +
      '<nav class="profile-menu" aria-label="Menu profil">' +
      menuLink('#/addons', addonIcon, 'Add-on',
        addons.length + ' terpasang' + (active !== addons.length ? ' · ' + active + ' aktif' : ''),
        'profile-addon-count') +
      menuLink('#/settings', settingsIcon, t('settings'), 'Subtitle, player, dan tampilan') +
      (profileOpen ? '' :
        '<button type="button" class="profile-menu-item" id="switch-profile">' +
        '<span class="profile-menu-icon">' + settingsIcon + '</span>' +
        '<span class="profile-menu-copy"><strong>' +
        (appLang() === 'en' ? 'Switch / Manage Profiles' : 'Ganti / Kelola Profil') +
        '</strong><small>' + profilesList().length + ' / 5</small></span>' +
        chevron + '</button>') +
      (profileOpen ? '' :
        '<button type="button" class="profile-menu-item profile-menu-logout" data-logout>' +
        '<span class="profile-menu-icon">' + logoutIcon + '</span>' +
        '<span class="profile-menu-copy"><strong>Keluar</strong>' +
        '<small>Keluar dari profil ini</small></span>' + chevron + '</button>') +
      '</nav></section>';

    var logoutBtn = app.querySelector('[data-logout]');
    if (logoutBtn) logoutBtn.addEventListener('click', logout);
    var switchBtn = document.getElementById('switch-profile');
    if (switchBtn) switchBtn.addEventListener('click', async function () {
      await showProfilePicker(false);
      route();
    });
  }


  /* ---------------- Bahasa aplikasi (UI Joyplay saja) ---------------- */
  var I18N = {
    home: ['Beranda', 'Home'], discover: ['Jelajah', 'Explore'],
    library: ['Pustaka', 'Library'], profile: ['Profil', 'Profile'],
    search: ['Pencarian', 'Search'], settings: ['Pengaturan', 'Settings'],
    continueWatching: ['Lanjutkan Menonton', 'Continue Watching'],
    forYou: ['Untuk Kamu', 'For You'],
    seeDetails: ['Lihat Detail', 'See Details'], movie: ['Film', 'Movie'],
    series: ['Serial', 'Series'], allGenres: ['Semua Genre', 'All Genres'],
    chooseType: ['Pilih Tipe', 'Choose Type'],
    chooseCatalog: ['Pilih Katalog', 'Choose Catalog'],
    chooseGenre: ['Pilih Genre', 'Choose Genre'],
    whoWatching: ['Siapa yang menonton?', "Who's watching?"],
    manageProfiles: ['Kelola Profil', 'Manage Profiles'],
    addProfile: ['Tambah Profil', 'Add Profile'],
    appLanguage: ['Bahasa aplikasi', 'App language'],
    myList: ['Daftar Saya', 'My List'], all: ['Semua', 'All'],
    loadMore: ['Muat lagi', 'Load more'], logout: ['Keluar', 'Log out'],
    preferences: ['Preferensi', 'Preferences'],
    interface: ['Antarmuka', 'Interface']
  };
  function appLang() { return settings().appLanguage === 'en' ? 'en' : 'id'; }
  function t(key) {
    var pair = I18N[key];
    if (!pair) return key;
    return appLang() === 'en' ? pair[1] : pair[0];
  }
  function applyNavLanguage() {
    document.documentElement.lang = appLang();
    document.querySelectorAll('[data-i18n]').forEach(function (el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    var input = document.getElementById('search-input');
    if (input) input.placeholder = appLang() === 'en'
      ? 'Search movies or series…' : 'Cari film atau series…';
  }

  /* ---------------- Profil ala Netflix (paritas Android) ----------------
     profiles/profileData tersinkron di userdata yang sama dengan Android.
     Level atas = cermin profil aktif. Add-on bersama, terkunci PIN
     add-on yang sama (per perangkat di web). */
  var activeProfileId = '';
  var AVATAR_COLORS = ['#1f2937','#7f1d1d','#14532d','#1e3a8a','#581c87',
    '#111827','#065f46','#7c2d12','#831843','#164e63','#3f3f46','#713f12',
    '#312e81','#500724','#052e16'];
  var AVATAR_GLYPHS = ['🦇','🕷','⚡','★','✊','🐆','◆','♛','♆','🏹',
    '🔨','◐','///','⬢','➶'];
  function avatarSVG(index, size) {
    var i = ((Number(index) || 0) % 15 + 15) % 15;
    return '<svg class="jp-avatar" width="' + (size || 96) + '" height="' +
      (size || 96) + '" viewBox="0 0 100 100" aria-hidden="true">' +
      '<circle cx="50" cy="50" r="48" fill="' + AVATAR_COLORS[i] + '"/>' +
      '<text x="50" y="63" text-anchor="middle" font-size="38" fill="#fff">' +
      AVATAR_GLYPHS[i] + '</text></svg>';
  }
  function profilesList() {
    return Array.isArray(userData.profiles) ? userData.profiles : [];
  }
  function activeProfile() {
    return profilesList().filter(function (p) {
      return p.id === activeProfileId;
    })[0] || profilesList()[0] || null;
  }
  function profileSlice() {
    return {
      library: userData.library, progress: userData.progress,
      watched: userData.watched, settings: userData.settings,
      searchHistory: settings().searchHistory || [],
      hiddenCatalogs: settings().hiddenRows || []
    };
  }
  function snapshotActiveProfile() {
    if (!activeProfileId) return;
    if (!userData.profileData || typeof userData.profileData !== 'object') {
      userData.profileData = {};
    }
    userData.profileData[activeProfileId] = profileSlice();
  }
  function applyProfileSlice(slice) {
    if (!slice || typeof slice !== 'object') return;
    var norm = normalizeUserData(slice);
    userData.library = norm.library;
    userData.progress = norm.progress;
    // watched Android bisa berbentuk map; normalize menangani map.
    userData.watched = norm.watched;
    userData.settings = norm.settings || {};
    if (Array.isArray(slice.searchHistory)) {
      userData.settings.searchHistory = slice.searchHistory;
    }
    if (Array.isArray(slice.hiddenCatalogs) &&
        !Array.isArray(userData.settings.hiddenRows)) {
      userData.settings.hiddenRows = slice.hiddenCatalogs;
    }
  }
  function ensureProfiles() {
    if (profileOpen) return;
    if (!Array.isArray(userData.profiles) || !userData.profiles.length) {
      userData.profiles = [{
        id: 'p1', name: currentUsername || 'Profil 1', avatar: 0,
        pinSalt: null, pinHash: null
      }];
      userData.profileData = userData.profileData || {};
      if (!userData.profileData.p1) userData.profileData.p1 = profileSlice();
    }
    userData.profiles = userData.profiles.slice(0, 5);
    var saved = storageGet('joyplay.activeProfile.' + (currentUsername || ''));
    activeProfileId = profilesList().some(function (p) { return p.id === saved; })
      ? saved : profilesList()[0].id;
    var slice = userData.profileData && userData.profileData[activeProfileId];
    if (slice) applyProfileSlice(slice);
    snapshotActiveProfile();
  }
  function switchProfile(id) {
    snapshotActiveProfile();
    activeProfileId = id;
    storageSet('joyplay.activeProfile.' + (currentUsername || ''), id);
    var slice = userData.profileData && userData.profileData[id];
    if (slice) applyProfileSlice(slice);
    else {
      userData.library = []; userData.progress = {};
      userData.watched = {}; userData.settings = {};
      snapshotActiveProfile();
    }
    touchUserData();
    renderProfile();
    applyNavLanguage();
  }
  async function sha256Hex(text) {
    var buf = await crypto.subtle.digest(
      'SHA-256', new TextEncoder().encode(text));
    return Array.prototype.map.call(new Uint8Array(buf), function (b) {
      return ('0' + b.toString(16)).slice(-2);
    }).join('');
  }
  function askProfilePin(profile) {
    return new Promise(function (resolve) {
      var wrap = document.createElement('div');
      wrap.className = 'jp-pin-overlay';
      wrap.innerHTML = '<div class="jp-pin-card"><h2>' + esc(profile.name) +
        '</h2><p>' + (appLang() === 'en' ? 'Enter PIN' : 'Masukkan PIN') +
        '</p>' + pinDotsHTML('jp-profile-pin') +
        '<input class="pin-hidden-input" id="jp-profile-pin" type="password" ' +
        'inputmode="numeric" pattern="[0-9]*" maxlength="4" ' +
        'autocomplete="off" aria-label="PIN">' +
        '<button type="button" class="jp-pin-cancel">' +
        (appLang() === 'en' ? 'Cancel' : 'Batal') + '</button>' +
        '<p class="form-status error" role="status"></p></div>';
      document.body.appendChild(wrap);
      var input = wrap.querySelector('input');
      var status = wrap.querySelector('.form-status');
      bindPinDots(input);
      wrap.querySelector('.jp-pin-cancel').addEventListener('click', function () {
        wrap.remove(); resolve(false);
      });
      setTimeout(function () { input.focus(); }, 30);
      input.addEventListener('input', async function () {
        input.value = input.value.replace(/\D/g, '').slice(0, 4);
        if (input.value.length !== 4) return;
        var hash = await sha256Hex((profile.pinSalt || '') + ':' + input.value);
        if (hash === profile.pinHash) { wrap.remove(); resolve(true); }
        else {
          status.textContent = appLang() === 'en' ? 'Wrong PIN.' : 'PIN salah.';
          input.value = ''; input.dispatchEvent(new Event('input')); input.focus();
        }
      });
      wrap.addEventListener('click', function (e) {
        if (e.target === wrap) { wrap.remove(); resolve(false); }
      });
    });
  }
  function showProfilePicker(manage) {
    return new Promise(function (resolve) {
      var old = document.getElementById('jp-profile-picker');
      if (old) old.remove();
      var wrap = document.createElement('div');
      wrap.id = 'jp-profile-picker';
      wrap.className = 'jp-profile-picker';
      function render() {
        var list = profilesList();
        wrap.innerHTML =
          '<img class="jp-picker-logo jp-fade-item" src="logo.png" alt="Joyplay">' +
          '<h1 class="jp-picker-title jp-fade-item">' +
          (manage ? t('manageProfiles') : t('whoWatching')) + '</h1>' +
          '<div class="jp-picker-grid jp-count-' +
          (list.length + (!manage && list.length < 5 ? 1 : 0)) + '">' +
          list.map(function (p, i) {
            return '<button type="button" class="jp-picker-item jp-fade-item" ' +
              'style="animation-delay:' + (0.15 + i * 0.08) + 's" data-profile="' +
              esc(p.id) + '"><span class="jp-picker-avatar">' +
              avatarSVG(p.avatar, 112) +
              (p.pinHash ? '<span class="jp-lock">🔒</span>' : '') +
              '</span><span>' + esc(p.name) + '</span></button>';
          }).join('') +
          (!manage && list.length < 5
            ? '<button type="button" class="jp-picker-item jp-fade-item" ' +
              'data-add-profile><span class="jp-picker-avatar jp-add">+</span>' +
              '<span>' + t('addProfile') + '</span></button>' : '') +
          '</div>' +
          '<button type="button" class="jp-manage-btn jp-fade-item" ' +
          'data-manage>' + (manage
            ? (appLang() === 'en' ? 'Done' : 'Selesai')
            : t('manageProfiles')) + '</button>';
        wrap.querySelectorAll('[data-profile]').forEach(function (btn) {
          btn.addEventListener('click', async function () {
            var p = profilesList().filter(function (x) {
              return x.id === btn.getAttribute('data-profile');
            })[0];
            if (!p) return;
            if (manage) { editProfile(p, render); return; }
            if (p.pinHash && !(await askProfilePin(p))) return;
            switchProfile(p.id);
            wrap.classList.add('jp-picker-out');
            setTimeout(function () { wrap.remove(); resolve(p); }, 260);
          });
        });
        var add = wrap.querySelector('[data-add-profile]');
        if (add) add.addEventListener('click', function () {
          var p = { id: 'p' + Date.now().toString(36),
            name: 'Profil ' + (profilesList().length + 1),
            avatar: profilesList().length % 15, pinSalt: null, pinHash: null };
          userData.profiles.push(p);
          userData.profileData[p.id] = { library: [], progress: {},
            watched: {}, settings: {}, searchHistory: [], hiddenCatalogs: [] };
          touchUserData();
          editProfile(p, render);
        });
        wrap.querySelector('[data-manage]').addEventListener('click', function () {
          if (manage) { wrap.remove(); resolve(activeProfile()); }
          else { manage = true; render(); }
        });
      }
      function editProfile(p, rerender) {
        var name = window.prompt(
          appLang() === 'en' ? 'Profile name' : 'Nama profil', p.name);
        if (name && name.trim()) p.name = name.trim().slice(0, 24);
        var av = window.prompt(
          (appLang() === 'en' ? 'Avatar number 1-15' : 'Nomor avatar 1-15'),
          String((p.avatar || 0) + 1));
        var n = parseInt(av, 10);
        if (n >= 1 && n <= 15) p.avatar = n - 1;
        var pin = window.prompt(appLang() === 'en'
          ? 'New 4-digit PIN (blank = keep, 0000 = remove)'
          : 'PIN baru 4 angka (kosong = tetap, 0000 = hapus)', '');
        (async function () {
          if (pin === '0000') { p.pinSalt = null; p.pinHash = null; }
          else if (/^[0-9]{4}$/.test(pin || '')) {
            p.pinSalt = Math.random().toString(36).slice(2) +
              Date.now().toString(36);
            p.pinHash = await sha256Hex(p.pinSalt + ':' + pin);
          }
          if (profilesList().length > 1 &&
              window.confirm(appLang() === 'en'
                ? 'Delete this profile?' : 'Hapus profil ini?')) {
            userData.profiles = profilesList().filter(function (x) {
              return x.id !== p.id;
            });
            delete userData.profileData[p.id];
            if (activeProfileId === p.id) {
              activeProfileId = profilesList()[0].id;
              applyProfileSlice(userData.profileData[activeProfileId]);
            }
          }
          touchUserData(); renderProfile(); rerender();
        })();
      }
      document.body.appendChild(wrap);
      render();
    });
  }

  /* ---------------- Snap hapus: abu Thanos fade dari atas ---------------- */
  function snapDelete(el, done) {
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      done(); return;
    }
    var rect = el.getBoundingClientRect();
    var canvas = document.createElement('canvas');
    canvas.className = 'jp-snap-canvas';
    canvas.width = Math.ceil(rect.width + 220);
    canvas.height = Math.ceil(rect.height + 40);
    canvas.style.left = (rect.left + window.scrollX - 10) + 'px';
    canvas.style.top = (rect.top + window.scrollY - 20) + 'px';
    document.body.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    var particles = [];
    for (var i = 0; i < 900; i++) {
      particles.push({
        x: 10 + Math.random() * rect.width,
        y: 20 + Math.random() * rect.height,
        vx: 0.6 + Math.random() * 2.6,
        vy: -0.9 + Math.random() * 1.4,
        s: 1 + Math.random() * 3,
        born: (Math.random() * rect.height) / rect.height,
        life: 0
      });
    }
    el.classList.add('jp-snap-fade');
    var start = performance.now();
    function frame(now) {
      var p = Math.min(1, (now - start) / 1500);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      particles.forEach(function (pt) {
        if (p < pt.born * 0.75) return;
        pt.life += 1;
        pt.x += pt.vx; pt.y += pt.vy + Math.sin(pt.life / 6) * 0.3;
        var a = Math.max(0, 1 - pt.life / 55);
        ctx.fillStyle = 'rgba(205,205,205,' + a + ')';
        ctx.fillRect(pt.x, pt.y, pt.s, pt.s);
      });
      if (p < 1) requestAnimationFrame(frame);
      else { canvas.remove(); done(); }
    }
    requestAnimationFrame(frame);
  }

  /* ---------------- Loading screen logo (pengganti video opening) -------- */
  var catalogReadyResolve = null;
  var catalogReadyPromise = new Promise(function (r) {
    catalogReadyResolve = r;
  });
  function markCatalogReady() {
    if (catalogReadyResolve) { catalogReadyResolve(); catalogReadyResolve = null; }
  }
  async function finishLoadingScreen() {
    var overlay = document.getElementById('loading-overlay');
    if (!overlay || overlay.hidden) return;
    await Promise.race([
      catalogReadyPromise,
      new Promise(function (r) { setTimeout(r, 5000); })
    ]);
    overlay.classList.add('jp-loading-zoom');
    setTimeout(function () { overlay.hidden = true; }, 720);
  }


  /* ---------------- Router & init ---------------- */

  function setActiveNav(which) {
    var aliases = {
      search: ['search', 'discover'],
      discover: ['discover', 'search'],
      addons: ['addons', 'profile'],
      settings: ['settings', 'profile']
    };
    var active = aliases[which] || [which];
    document.querySelectorAll('[data-nav]').forEach(function (a) {
      a.classList.toggle('active', active.indexOf(a.getAttribute('data-nav')) !== -1);
    });
  }

  // Bar atas desktop: transparan menutupi hero di puncak Beranda,
  // hitam blur setelah scroll melewati hero (ala Idlix). Halaman
  // tanpa hero selalu hitam blur.
  var topbarTicking = false;
  function updateTopbar() {
    var hero = document.getElementById('spotlight');
    var hasHero = !!(hero && !hero.hidden && hero.offsetHeight > 0);
    document.body.classList.toggle('has-hero', hasHero);
    // Bar hitam blur hanya muncul setelah halaman di-scroll;
    // di paling atas selalu transparan tanpa bar (ala Idlix).
    // Ambang dua arah supaya tidak berkedip di batas scroll.
    var wasSolid = document.body.classList.contains('topbar-solid');
    var solid = wasSolid ? window.scrollY > 8 : window.scrollY > 24;
    document.body.classList.toggle('topbar-solid', solid);
    document.body.classList.toggle('home-at-top',
      hasHero && window.scrollY <= 24 && (location.hash === '#/' || location.hash === ''));
  }
  function queueTopbarUpdate() {
    if (topbarTicking) return;
    topbarTicking = true;
    window.requestAnimationFrame(function () {
      topbarTicking = false;
      updateTopbar();
    });
  }
  window.addEventListener('scroll', queueTopbarUpdate, { passive: true });
  window.addEventListener('resize', queueTopbarUpdate);

  function route() {
    if (!appReady) return;
    if (cleanupView) {
      try { cleanupView(); } catch (e) { /* abaikan */ }
      cleanupView = null;
    }
    var hash = location.hash || '#/';
    var parts = hash.replace(/^#\//, '').split('/');
    var page = parts[0] || '';
    window.scrollTo(0, 0);
    document.body.classList.toggle('player-mode', page === 'player');
    if (page !== 'player') document.body.classList.remove('player-locked');
    if (page !== 'addons') pinUnlocked = false;
    if (page === 'addons') {
      viewAddons();
    } else if (page === 'library') {
      viewLibrary();
    } else if (page === 'settings') {
      viewSettings();
    } else if (page === 'profile') {
      viewProfile();
    } else if (page === 'discover') {
      viewDiscover();
    } else if (page === 'search') {
      viewSearch(decodeURIComponent(parts.slice(1).join('/') || ''));
    } else if (page === 'detail') {
      viewDetail(
        decodeURIComponent(parts[1] || 'movie'),
        decodeURIComponent(parts.slice(2).join('/') || '')
      );
    } else if (page === 'pilih-server') {
      viewServerPicker();
    } else if (page === 'player') {
      viewPlayer();
    } else {
      viewHome();
    }
    updateTopbar();
  }

  function renderProfile() {
    var prof = typeof activeProfile === 'function' ? activeProfile() : null;
    var displayName = prof ? prof.name : (currentUsername || 'Tamu');
    var initial = displayName.charAt(0).toUpperCase() || '?';
    var card = document.getElementById('profile-card');
    var mobile = document.getElementById('mobile-profile');
    var avatar = document.getElementById('profile-avatar');
    var name = document.getElementById('profile-name');
    var menuName = document.getElementById('profile-menu-name');
    var logoutButton = document.getElementById('logout-button');
    var mobileAvatar = document.getElementById('mobile-profile-avatar');
    var mobileName = document.getElementById('mobile-profile-name');
    var mobileLogoutButton = document.getElementById('mobile-logout-button');
    var navAvatar = document.getElementById('nav-profile-avatar');

    if (avatar) avatar.innerHTML = prof ? avatarSVG(prof.avatar, 34) : esc(initial);
    if (name) {
      name.textContent = displayName;
      name.title = displayName;
    }
    if (menuName) menuName.textContent = displayName;
    if (logoutButton) logoutButton.hidden = profileOpen;
    if (card) card.hidden = false;

    if (mobileAvatar) mobileAvatar.textContent = initial;
    if (mobileName) {
      mobileName.textContent = displayName;
      mobileName.title = displayName;
    }
    if (mobileLogoutButton) mobileLogoutButton.hidden = profileOpen;
    if (mobile) mobile.hidden = false;
    if (navAvatar) navAvatar.innerHTML = prof ? avatarSVG(prof.avatar, 28) : esc(initial);
  }

  async function logout() {
    document.querySelectorAll('[data-logout]').forEach(function (button) {
      button.disabled = true;
    });

    if (syncPending) {
      clearTimeout(syncTimer);
      syncTimer = null;
      syncPending = false;
      await pushAddonsToServer();
    } else {
      await syncChain.catch(function () { return false; });
    }
    if (userdataSyncPending) {
      clearTimeout(userdataSyncTimer);
      userdataSyncTimer = null;
      userdataSyncPending = false;
      await pushUserDataToServer();
    } else {
      await userdataSyncChain.catch(function () { return false; });
    }

    try {
      await fetchWithTimeout('/api/logout', { method: 'POST' }, 8000);
    } catch (e) {
      // Tetap arahkan ke login; cookie kedaluwarsa/ditolak server akan ditangani middleware.
    } finally {
      window.location.replace('/login.html');
    }
  }

  async function initializeApp() {
    var identity = { username: null, open: true };
    try {
      var res = await fetchWithTimeout('/api/me', { method: 'GET' }, 10000);
      if (res.status === 401) {
        window.location.replace('/login.html');
        return;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      identity = await res.json();
    } catch (e) {
      // Preview lokal tanpa serverless function tetap jalan sebagai Tamu.
      identity = { username: null, open: true };
    }

    currentUsername = identity && typeof identity.username === 'string' && identity.username
      ? identity.username
      : null;
    profileOpen = !currentUsername;
    configureProfileStorage(currentUsername);
    renderProfile();
    await initializeAddons();
    await initializeUserData();
    ensureProfiles();
    applySubtitleStyle();
    applyNavLanguage();
    renderProfile();
    appReady = true;
    updateSidebarCount();
    route();
    // Overlay loading (z-index 300) berada di atas picker profil (290),
    // jadi picker tidak boleh ditunggu sebelum overlay ditutup:
    // keduanya akan saling menunggu dan layar nyangkut di logo.
    var pickerPromise = !profileOpen ? showProfilePicker(false) : Promise.resolve();
    await finishLoadingScreen();
    await pickerPromise;
  }

  document.getElementById('search-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var q = document.getElementById('search-input').value.trim();
    if (!q) return;
    var target = '#/search/' + encodeURIComponent(q);
    if (location.hash === target) route();
    else location.hash = target;
  });

  document.querySelectorAll('[data-logout]').forEach(function (button) {
    button.addEventListener('click', logout);
  });

  /* Dropdown profil di bar atas desktop: Add-on, Pengaturan, Keluar.
     Tertutup saat klik di luar, Esc, memilih menu, atau pindah halaman. */
  (function bindProfileMenu() {
    var button = document.getElementById('profile-menu-button');
    var menu = document.getElementById('profile-menu');
    if (!button || !menu) return;
    function closeMenu() {
      menu.hidden = true;
      button.setAttribute('aria-expanded', 'false');
    }
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      var opening = menu.hidden;
      menu.hidden = !opening;
      button.setAttribute('aria-expanded', opening ? 'true' : 'false');
    });
    menu.addEventListener('click', function (event) {
      if (event.target.closest('a, button')) closeMenu();
    });
    document.addEventListener('click', function (event) {
      if (!menu.hidden && !event.target.closest('#profile-card')) closeMenu();
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !menu.hidden) {
        closeMenu();
        button.focus();
      }
    });
    window.addEventListener('hashchange', closeMenu);
  })();

  window.addEventListener('hashchange', route);

  initializeApp();
})();
