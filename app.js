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
  var playerState = null;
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
  function toast(message) {
    var el = document.getElementById('toast');
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 3200);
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
    if (!addon.manifest) return false;
    return resourcesOf(addon.manifest).some(function (r) {
      if (r.name !== resource) return false;
      if (type && r.types && r.types.length && r.types.indexOf(type) === -1) return false;
      if (id && r.idPrefixes && r.idPrefixes.length) {
        return r.idPrefixes.some(function (p) { return id.indexOf(p) === 0; });
      }
      return true;
    });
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
      activeAddonKey = LS_ADDONS;
      activeSeededKey = LS_SEEDED;
      activeSeededSubsKey = LS_SEEDED_SUBS;
      return;
    }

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
    return addons.map(function (addon) { return addon.manifestUrl; });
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
      var serverUrls = data.addons.filter(function (url) {
        if (typeof url !== 'string' || !url || seen[url]) return false;
        seen[url] = true;
        return true;
      });

      if (serverUrls.length || data.exists) {
        var localByUrl = {};
        localList.forEach(function (addon) { localByUrl[addon.manifestUrl] = addon; });
        addons = serverUrls.map(function (url) {
          return localByUrl[url] || { manifestUrl: url, manifest: null };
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
    var el = document.getElementById('addon-count');
    if (el) el.textContent = addons.length + ' add-on terpasang';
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
    var missing = addons.filter(function (a) { return !a.manifest; });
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
      if (!addon.manifest || !Array.isArray(addon.manifest.catalogs)) return;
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

  function posterCard(meta, fallbackType) {
    var type = meta.type || fallbackType || 'movie';
    var year = meta.releaseInfo || meta.year || '';
    var rating = meta.imdbRating
      ? '<span class="poster-rating">★ ' + esc(meta.imdbRating) + '</span>' : '';
    var poster = meta.poster
      ? '<img src="' + esc(meta.poster) + '" alt="Poster ' + esc(meta.name || '') +
        '" loading="lazy" onerror="this.remove()">'
      : '';
    return '<a class="poster-card" href="#/detail/' + encodeURIComponent(type) + '/' +
      encodeURIComponent(meta.id) + '">' +
      '<div class="poster-frame"><div class="poster-fallback">' + esc(meta.name || '?') + '</div>' +
      poster + rating + '</div>' +
      '<p class="poster-name">' + esc(meta.name || 'Tanpa judul') + '</p>' +
      (year ? '<p class="poster-meta">' + esc(String(year)) + '</p>' : '') +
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

  function catalogSectionHTML(entry, index) {
    var cat = entry.catalog;
    var title = (cat.name || cat.id) + ' · ' + typeLabel(cat.type);
    return '<section class="catalog-section" data-catalog-index="' + index + '">' +
      '<div class="catalog-head">' +
      '<h2 class="catalog-title">' + esc(title) + '</h2>' +
      '<span class="catalog-source">' + esc(entry.addon.manifest.name) + '</span>' +
      '<div class="catalog-nav">' +
      '<button type="button" data-scroll="-1" aria-label="Geser katalog ke kiri">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m14 6-6 6 6 6"/></svg></button>' +
      '<button type="button" data-scroll="1" aria-label="Geser katalog ke kanan">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m10 6 6 6-6 6"/></svg></button>' +
      '</div></div>' +
      '<div class="catalog-body">' + skeletonRow() + '</div>' +
      '</section>';
  }

  function fillCatalogSection(sectionEl, entry, metas) {
    var body = sectionEl.querySelector('.catalog-body');
    if (!metas || !metas.length) {
      sectionEl.remove();
      return false;
    }
    body.innerHTML = '<div class="poster-row">' +
      metas.map(function (m) { return posterCard(m, entry.catalog.type); }).join('') +
      '</div>';
    var row = body.querySelector('.poster-row');
    sectionEl.querySelectorAll('[data-scroll]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        row.scrollBy({ left: Number(btn.getAttribute('data-scroll')) * row.clientWidth * 0.8, behavior: 'smooth' });
      });
    });
    return true;
  }

  /* ---------------- View: Beranda ---------------- */

  async function viewHome() {
    var seq = ++renderSeq;
    setActiveNav('home');
    app.innerHTML = '<div id="catalogs">' + skeletonRow() + '</div>';

    await ensureManifests();
    if (seq !== renderSeq) return;

    var cats = catalogList().filter(function (entry) { return !catalogNeedsExtra(entry.catalog); });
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
    setActiveNav('');
    var input = document.getElementById('search-input');
    if (input && input.value !== query) input.value = query;

    app.innerHTML =
      '<p class="eyebrow">Pencarian</p>' +
      '<h1 class="page-title">Hasil untuk “' + esc(query) + '”</h1>' +
      '<div id="search-results">' + skeletonRow() + '</div>';

    if (!query.trim()) {
      document.getElementById('search-results').innerHTML =
        '<p class="inline-note">Ketik judul film atau series di kotak pencarian di atas.</p>';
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

    var nonEmpty = results.filter(function (r) { return r.metas && r.metas.length; });
    if (!nonEmpty.length) {
      container.innerHTML =
        '<div class="empty-state"><h2>Tidak ada hasil</h2>' +
        '<p>Tidak ada judul yang cocok dengan “' + esc(query) + '” di add-on yang terpasang. ' +
        'Coba kata kunci lain, atau periksa ejaannya.</p></div>';
      return;
    }

    container.innerHTML = nonEmpty.map(function (r) {
      var cat = r.entry.catalog;
      return '<section class="catalog-section">' +
        '<div class="catalog-head"><h2 class="catalog-title">' +
        esc((cat.name || cat.id) + ' · ' + typeLabel(cat.type)) + '</h2>' +
        '<span class="catalog-source">' + esc(r.entry.addon.manifest.name) + '</span></div>' +
        '<div class="poster-grid">' +
        r.metas.map(function (m) { return posterCard(m, cat.type); }).join('') +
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

  function discoverCatalogs(type) {
    return catalogList().filter(function (entry) {
      if (entry.catalog.type !== type) return false;
      // Katalog yang mewajibkan extra selain genre (mis. search) tidak bisa dijelajahi.
      return !extraList(entry.catalog).some(function (e) {
        return e.isRequired && e.name !== 'genre';
      });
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

  async function viewDiscover() {
    var seq = ++renderSeq;
    setActiveNav('discover');
    app.innerHTML =
      '<div class="discover-head">' +
      '<h1 class="page-title">Jelajah</h1>' +
      '<div class="segmented" role="tablist" aria-label="Tipe konten">' +
      '<button type="button" data-discover-type="movie">Film</button>' +
      '<button type="button" data-discover-type="series">Series</button>' +
      '</div></div>' +
      '<div class="discover-filters">' +
      '<label class="filter-field"><span>Katalog</span>' +
      '<select id="discover-catalog" class="text-input"><option value="">Memuat…</option></select></label>' +
      '<label class="filter-field" id="discover-genre-field" hidden><span>Genre</span>' +
      '<select id="discover-genre" class="text-input"></select></label>' +
      '</div>' +
      '<div id="discover-results"><p class="inline-note">Memuat katalog…</p></div>';

    var typeBtns = app.querySelectorAll('[data-discover-type]');
    var catalogSelect = document.getElementById('discover-catalog');
    var genreField = document.getElementById('discover-genre-field');
    var genreSelect = document.getElementById('discover-genre');
    var resultsEl = document.getElementById('discover-results');
    var entries = [];

    function syncTypeButtons() {
      typeBtns.forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-discover-type') === discoverState.type);
      });
    }

    function currentEntry() {
      return entries.filter(function (e) {
        return catalogKeyOf(e) === discoverState.catalogKey;
      })[0] || entries[0] || null;
    }

    function syncGenreOptions(entry) {
      var options = entry ? genreOptionsOf(entry.catalog) : [];
      var genreRequired = !!(entry && extraList(entry.catalog).some(function (e) {
        return e.name === 'genre' && e.isRequired;
      }));
      if (!options.length) {
        genreField.hidden = true;
        discoverState.genre = '';
        return;
      }
      genreField.hidden = false;
      genreSelect.innerHTML =
        (genreRequired ? '' : '<option value="">Semua genre</option>') +
        options.map(function (g) {
          return '<option value="' + esc(g) + '">' + esc(g) + '</option>';
        }).join('');
      if (options.indexOf(discoverState.genre) === -1) {
        discoverState.genre = genreRequired ? options[0] : '';
      }
      genreSelect.value = discoverState.genre;
    }

    function syncCatalogOptions() {
      entries = discoverCatalogs(discoverState.type);
      if (!entries.length) {
        catalogSelect.innerHTML = '<option value="">Tidak ada katalog</option>';
        catalogSelect.disabled = true;
        genreField.hidden = true;
        return;
      }
      catalogSelect.disabled = false;
      catalogSelect.innerHTML = entries.map(function (entry) {
        var cat = entry.catalog;
        return '<option value="' + esc(catalogKeyOf(entry)) + '">' +
          esc((cat.name || cat.id) + ' · ' + entry.addon.manifest.name) + '</option>';
      }).join('');
      var entry = currentEntry();
      discoverState.catalogKey = catalogKeyOf(entry);
      catalogSelect.value = discoverState.catalogKey;
      syncGenreOptions(entry);
    }

    function renderGrid() {
      if (!discoverState.metas.length) {
        resultsEl.innerHTML = '<p class="inline-note">Tidak ada judul di katalog ini.</p>';
        return;
      }
      var entry = currentEntry();
      var canLoadMore = !!(entry && catalogSupportsSkip(entry.catalog) && !discoverState.exhausted);
      resultsEl.innerHTML =
        '<div class="poster-grid">' +
        discoverState.metas.map(function (m) { return posterCard(m, discoverState.type); }).join('') +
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

    typeBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var type = btn.getAttribute('data-discover-type');
        if (type === discoverState.type && discoverState.loaded) return;
        discoverState.type = type;
        discoverState.catalogKey = null;
        discoverState.genre = '';
        discoverState.loaded = false;
        syncTypeButtons();
        syncCatalogOptions();
        loadPage(false);
      });
    });
    catalogSelect.addEventListener('change', function () {
      discoverState.catalogKey = catalogSelect.value;
      discoverState.genre = '';
      discoverState.loaded = false;
      syncGenreOptions(currentEntry());
      loadPage(false);
    });
    genreSelect.addEventListener('change', function () {
      discoverState.genre = genreSelect.value;
      discoverState.loaded = false;
      loadPage(false);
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
    for (var i = 0; i < providers.length && !meta; i++) {
      try {
        var data = await fetchJSON(baseOf(providers[i].manifestUrl) + '/meta/' + type + '/' + id + '.json');
        if (data && data.meta) meta = data.meta;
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
    var cast = Array.isArray(meta.cast) ? meta.cast.join(', ') : (meta.cast || '');
    var director = Array.isArray(meta.director) ? meta.director.join(', ') : (meta.director || '');
    var year = meta.releaseInfo || meta.year || '';

    var heroHTML =
      '<section class="detail-hero">' +
      (meta.background ? '<img class="detail-backdrop" src="' + esc(meta.background) + '" alt="" onerror="this.remove()">' : '') +
      '<div class="detail-hero-shade"></div>' +
      '<div class="detail-hero-inner">' +
      (meta.poster ? '<img class="detail-poster" src="' + esc(meta.poster) + '" alt="Poster ' + esc(meta.name || '') + '" onerror="this.remove()">' : '') +
      '<div class="detail-info">' +
      '<p class="eyebrow">' + esc(typeLabel(type)) + '</p>' +
      '<h1 class="detail-title">' + esc(meta.name || 'Tanpa judul') + '</h1>' +
      '<div class="detail-meta-line">' +
      (meta.imdbRating ? '<span class="rating">★ ' + esc(meta.imdbRating) + '</span>' : '') +
      (year ? '<span>' + esc(String(year)) + '</span>' : '') +
      (meta.runtime ? '<span>' + esc(meta.runtime) + '</span>' : '') +
      '</div>' +
      (genres.length ? '<div class="chip-row">' + genres.map(function (g) {
        return '<span class="chip">' + esc(g) + '</span>';
      }).join('') + '</div>' : '') +
      '</div></div></section>';

    var aboutHTML = '';
    if (meta.description || director || cast) {
      aboutHTML = '<section class="about-panel"><h2 class="section-title">Sinopsis</h2>' +
        (meta.description ? '<p class="detail-desc">' + esc(meta.description) + '</p>' : '') +
        (director ? '<p class="detail-credits"><strong>Sutradara:</strong> ' + esc(director) + '</p>' : '') +
        (cast ? '<p class="detail-credits"><strong>Pemeran:</strong> ' + esc(cast) + '</p>' : '') +
        '</section>';
    }

    var isSeries = type === 'series' && Array.isArray(meta.videos) && meta.videos.length;
    var hasMain = !!(aboutHTML || isSeries);
    app.innerHTML = heroHTML +
      '<div class="detail-grid' + (hasMain ? '' : ' detail-grid-single') + '">' +
      '<div class="detail-main">' + aboutHTML +
      (isSeries ? '<h2 class="section-title">Episode</h2><div id="episodes"></div>' : '') +
      '</div>' +
      '<aside class="stream-panel"><h2 class="section-title">Stream</h2><div id="streams"></div></aside>' +
      '</div>';

    if (isSeries) {
      renderEpisodes(meta, type, seq);
    } else {
      loadStreams(type, id, meta.name || 'Tanpa judul', seq);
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
        return '<button type="button" class="season-tab" data-season="' + s + '">' +
          (s === 0 ? 'Spesial' : 'Season ' + s) + '</button>';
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
        return '<button type="button" class="episode-item" data-episode-id="' + esc(v.id) + '">' +
          '<span class="episode-number">' + esc(v.episode != null ? v.episode : '–') + '</span>' +
          '<span class="episode-body">' +
          '<span class="episode-title">' + esc(v.title || v.name || 'Episode ' + (v.episode || '')) + '</span>' +
          '<span class="episode-sub">' +
          esc([date, v.overview || ''].filter(Boolean).join(' · ')) +
          '</span></span></button>';
      }).join('');
      listEl.querySelectorAll('.episode-item').forEach(function (btn) {
        btn.addEventListener('click', function () {
          selectEpisode(btn, meta, type, seq);
        });
      });
    }

    function selectEpisode(btn, metaRef, typeRef, seqRef) {
      listEl.querySelectorAll('.episode-item').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      var episodeId = btn.getAttribute('data-episode-id');
      var label = btn.querySelector('.episode-title').textContent;
      loadStreams(typeRef, episodeId, (metaRef.name || '') + ' — ' + label, seqRef);
      var streamsEl = document.getElementById('streams');
      if (streamsEl && window.innerWidth < 1100) {
        streamsEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        selectSeason(Number(tab.getAttribute('data-season')));
      });
    });

    var firstSeason = seasonKeys.filter(function (s) { return s !== 0; })[0];
    if (firstSeason == null) firstSeason = seasonKeys[0];
    selectSeason(firstSeason);
    var firstBtn = listEl.querySelector('.episode-item');
    if (firstBtn) {
      firstBtn.classList.add('active');
      loadStreams(type, firstBtn.getAttribute('data-episode-id'),
        (meta.name || '') + ' — ' + firstBtn.querySelector('.episode-title').textContent, seq);
    }
  }

  /* ---------------- Stream ---------------- */

  var streamsSeq = 0;

  function loadStreams(type, videoId, contextTitle, viewSeq) {
    var mySeq = ++streamsSeq;
    var container = document.getElementById('streams');
    if (!container) return;

    var providers = addons.filter(function (a) { return supports(a, 'stream', type, videoId); });
    if (!providers.length) {
      container.innerHTML =
        '<div class="empty-state"><h2>Belum ada add-on stream</h2>' +
        '<p>Judul ini belum bisa diputar karena belum ada add-on stream yang terpasang. ' +
        'Pasang add-on stream kamu di halaman Add-on.</p>' +
        '<a class="btn btn-primary" href="#/addons">Pasang add-on stream</a></div>';
      return;
    }

    container.innerHTML = providers.map(function (addon, i) {
      return '<div class="stream-group" data-stream-group="' + i + '">' +
        '<h3 class="stream-group-head">' + esc(addon.manifest.name) + '</h3>' +
        '<p class="inline-note">Memuat stream…</p></div>';
    }).join('');

    providers.forEach(function (addon, i) {
      var url = baseOf(addon.manifestUrl) + '/stream/' + type + '/' + videoId + '.json';
      fetchJSON(url).then(function (data) {
        if (mySeq !== streamsSeq || viewSeq !== renderSeq) return;
        var groupEl = container.querySelector('[data-stream-group="' + i + '"]');
        if (!groupEl) return;
        var streams = (data && data.streams) || [];
        if (!streams.length) {
          groupEl.innerHTML =
            '<h3 class="stream-group-head">' + esc(addon.manifest.name) + '</h3>' +
            '<p class="inline-note">Tidak ada stream dari add-on ini untuk judul ini.</p>';
          return;
        }
        groupEl.innerHTML =
          '<h3 class="stream-group-head">' + esc(addon.manifest.name) + '</h3>' +
          '<div class="stream-list">' +
          streams.map(function (s) { return streamItemHTML(s, type, videoId, contextTitle); }).join('') +
          '</div>';
        bindStreamButtons(groupEl);
      }).catch(function () {
        if (mySeq !== streamsSeq || viewSeq !== renderSeq) return;
        var groupEl = container.querySelector('[data-stream-group="' + i + '"]');
        if (!groupEl) return;
        groupEl.innerHTML =
          '<h3 class="stream-group-head">' + esc(addon.manifest.name) + '</h3>' +
          '<p class="inline-error">Add-on ini tidak terjangkau saat memuat stream.</p>';
      });
    });
  }

  function streamItemHTML(stream, type, videoId, contextTitle) {
    var name = stream.name || 'Stream';
    var title = stream.description || stream.title || '';
    var playIcon = '<span class="stream-play"><svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></span>';
    var body = '<span class="stream-body"><span class="stream-name">' + esc(name) + '</span>' +
      (title ? '<span class="stream-title">' + esc(title) + '</span>' : '');

    if (stream.url) {
      var key = 's' + (++streamCounter);
      streamRegistry[key] = {
        stream: stream, type: type, videoId: videoId,
        contextTitle: contextTitle, backHash: location.hash
      };
      return '<button type="button" class="stream-item" data-stream-key="' + key + '">' +
        playIcon + body + '</span></button>';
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

  function srtToVtt(text) {
    var t = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (/^\s*WEBVTT/.test(t)) return t;
    t = t.replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    t = t.replace(/(^|\n)(\d{2}:\d{2}),(\d{3})/g, '$1$2.$3');
    return 'WEBVTT\n\n' + t.trim() + '\n';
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

    app.innerHTML =
      '<div class="player-shell">' +
      '<div class="player-top">' +
      '<button type="button" class="player-back" id="player-back">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>' +
      '<span>Kembali</span></button>' +
      '<div class="player-heading"><h1 class="player-title">' + esc(playerState.contextTitle || 'Memutar') + '</h1>' +
      '<p class="player-stream-name">' + esc(stream.name || 'Stream') + '</p></div>' +
      '</div>' +
      '<div class="video-wrap">' +
      '<video id="video" controls playsinline></video>' +
      '<div class="video-overlay" id="video-loading"><div><div class="spinner"></div>' +
      '<p style="margin-top:16px">Memuat stream…</p></div></div>' +
      '<div class="video-overlay" id="video-error" hidden><div>' +
      '<h2>Video tidak bisa diputar</h2><p id="video-error-text"></p>' +
      '<button type="button" class="btn btn-primary" id="video-error-back">Pilih stream lain</button>' +
      '</div></div>' +
      '</div>' +
      '<div class="player-bar">' +
      '<svg class="subtitle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M6 12h4M13 12h5M6 15.5h7M16 15.5h2"/></svg>' +
      '<label for="subtitle-select">Subtitle</label>' +
      '<select id="subtitle-select" class="text-input" disabled>' +
      '<option value="">Memuat daftar subtitle…</option></select>' +
      '<span class="player-status" id="subtitle-status"></span>' +
      '</div></div>';

    var video = document.getElementById('video');
    var loadingEl = document.getElementById('video-loading');
    var errorEl = document.getElementById('video-error');
    var errorText = document.getElementById('video-error-text');
    var hls = null;
    var subtitleBlobUrl = null;
    var failed = false;

    function goBack() { location.hash = backHash; }
    document.getElementById('player-back').addEventListener('click', goBack);
    document.getElementById('video-error-back').addEventListener('click', goBack);

    function showError(message) {
      if (failed) return;
      failed = true;
      loadingEl.hidden = true;
      errorText.textContent = message;
      errorEl.hidden = false;
    }

    video.addEventListener('playing', function () { loadingEl.hidden = true; });
    video.addEventListener('canplay', function () { loadingEl.hidden = true; });
    video.addEventListener('error', function () {
      var code = video.error && video.error.code;
      if (code === 2) {
        showError('Stream tidak bisa dimuat. Koneksi atau sumber stream-nya bermasalah. Coba stream lain.');
      } else if (code === 3) {
        showError('Format video ini tidak bisa didekode oleh browser. Coba stream lain dengan format berbeda.');
      } else {
        showError('Format stream ini tidak didukung browser (misalnya MKV/HEVC atau audio tertentu). Coba stream lain.');
      }
    });

    var url = stream.url;
    var isHls = /\.m3u8(\?|#|$)/i.test(url);
    if (isHls && window.Hls && window.Hls.isSupported()) {
      hls = new window.Hls();
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(window.Hls.Events.ERROR, function (event, data) {
        if (!data || !data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) {
          showError('Stream HLS tidak bisa dimuat. Sumbernya mungkin menolak akses dari browser atau sedang tidak terjangkau. Coba stream lain.');
        } else {
          showError('Format stream HLS ini tidak bisa diputar di browser. Coba stream lain.');
        }
      });
    } else {
      video.src = url;
    }
    var playPromise = video.play();
    if (playPromise && playPromise.catch) playPromise.catch(function () { /* autoplay diblokir, user tekan play */ });

    cleanupView = function () {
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
    if (!select) return;

    await ensureManifests();
    if (seq !== renderSeq) return;

    var type = playerState.type;
    var videoId = playerState.videoId;
    var providers = addons.filter(function (a) { return supports(a, 'subtitles', type, videoId); });

    if (!providers.length) {
      select.innerHTML = '<option value="">Tidak ada add-on subtitle</option>';
      status.textContent = 'Pasang add-on subtitle di halaman Add-on untuk menampilkan subtitle.';
      return;
    }

    var all = [];
    await Promise.all(providers.map(function (addon) {
      var url = baseOf(addon.manifestUrl) + '/subtitles/' + type + '/' + videoId + '.json';
      return fetchJSON(url).then(function (data) {
        ((data && data.subtitles) || []).forEach(function (s) {
          if (s && s.url) {
            all.push({
              url: s.url,
              lang: String(s.lang || '').toLowerCase(),
              addonName: addon.manifest.name
            });
          }
        });
      }).catch(function () { /* add-on subtitle ini dilewati */ });
    }));
    if (seq !== renderSeq) return;

    var seen = {};
    all = all.filter(function (s) {
      if (seen[s.url]) return false;
      seen[s.url] = true;
      return true;
    });
    var rank = function (lang) {
      if (lang === 'ind' || lang === 'id') return 0;
      if (lang === 'eng' || lang === 'en') return 1;
      return 2;
    };
    all.sort(function (a, b) {
      return rank(a.lang) - rank(b.lang) || langLabel(a.lang).localeCompare(langLabel(b.lang));
    });

    if (!all.length) {
      select.innerHTML = '<option value="">Tidak ada subtitle</option>';
      status.textContent = 'Add-on subtitle tidak menemukan subtitle untuk judul ini.';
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

    select.addEventListener('change', async function () {
      var value = select.value;
      Array.prototype.slice.call(video.querySelectorAll('track')).forEach(function (t) { t.remove(); });
      if (value === '') {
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
        var blob = new Blob([srtToVtt(text)], { type: 'text/vtt' });
        var blobUrl = URL.createObjectURL(blob);
        onBlobUrl(blobUrl);
        var track = document.createElement('track');
        track.kind = 'subtitles';
        track.label = langLabel(sub.lang);
        track.srclang = sub.lang || 'id';
        track.src = blobUrl;
        track.default = true;
        video.appendChild(track);
        if (video.textTracks && video.textTracks.length) {
          video.textTracks[video.textTracks.length - 1].mode = 'showing';
        }
        status.textContent = 'Subtitle aktif: ' + langLabel(sub.lang) + '.';
      } catch (e) {
        if (seq !== renderSeq) return;
        status.textContent = 'Subtitle gagal dimuat. Coba pilihan subtitle lain.';
        status.classList.add('error');
        select.value = '';
      }
    });

    // Fokus Indonesia: langsung aktifkan subtitle Indonesia pertama bila ada.
    var indoIndex = -1;
    for (var i = 0; i < all.length; i++) {
      if (rank(all[i].lang) === 0) { indoIndex = i; break; }
    }
    if (indoIndex >= 0) {
      select.value = String(indoIndex);
      select.dispatchEvent(new Event('change'));
    } else {
      status.textContent = all.length + ' subtitle tersedia, belum ada bahasa Indonesia.';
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

  function addonItemHTML(addon, index) {
    var m = addon.manifest;
    var logo = m && m.logo
      ? '<img class="addon-logo" src="' + esc(m.logo) + '" alt="Logo ' + esc(m.name) + '" onerror="this.outerHTML=\'<div class=&quot;addon-logo addon-logo-fallback&quot;>' + esc((m.name || '?').charAt(0).toUpperCase()) + '</div>\'">'
      : '<div class="addon-logo addon-logo-fallback">' + esc(((m && m.name) || '?').charAt(0).toUpperCase()) + '</div>';

    if (!m) {
      return '<article class="addon-item">' + logo +
        '<div class="addon-body">' +
        '<div class="addon-name-row"><h3 class="addon-name">Manifest belum termuat</h3></div>' +
        '<p class="addon-desc">Add-on ini tersimpan, tapi manifest-nya belum berhasil dimuat. ' +
        'Periksa koneksi atau URL-nya, lalu muat ulang.</p>' +
        '<p class="addon-url">' + esc(addon.manifestUrl) + '</p>' +
        '</div>' +
        '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
        '<button type="button" class="btn" data-retry-addon="' + index + '">Muat ulang</button>' +
        '<button type="button" class="btn btn-danger" data-remove-addon="' + index + '">Hapus</button>' +
        '</div></article>';
    }

    var chips = resourcesOf(m).map(function (r) {
      var label = RESOURCE_LABELS[r.name] || r.name;
      var cls = (r.name === 'stream' || r.name === 'subtitles') ? 'chip chip-accent' : 'chip';
      return '<span class="' + cls + '">' + esc(label) + '</span>';
    }).join('');

    return '<article class="addon-item">' + logo +
      '<div class="addon-body">' +
      '<div class="addon-name-row"><h3 class="addon-name">' + esc(m.name) + '</h3>' +
      (m.version ? '<span class="addon-version">v' + esc(m.version) + '</span>' : '') + '</div>' +
      (m.description ? '<p class="addon-desc">' + esc(m.description) + '</p>' : '') +
      '<div class="chip-row">' + chips + '</div>' +
      '<p class="addon-url">' + esc(addon.manifestUrl) + '</p>' +
      '</div>' +
      '<button type="button" class="btn btn-danger" data-remove-addon="' + index + '">Hapus</button>' +
      '</article>';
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
    listEl.innerHTML = addons.map(addonItemHTML).join('');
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

  async function viewAddons() {
    var seq = ++renderSeq;
    setActiveNav('addons');
    app.innerHTML =
      '<p class="eyebrow">Pengaturan</p>' +
      '<h1 class="page-title">Add-on</h1>' +
      '<p class="page-sub">Joyplay datang dalam keadaan kosong. Katalog, stream, dan subtitle ' +
      'semuanya datang dari add-on yang kamu pasang di sini.</p>' +
      '<p id="sync-status" class="sync-status sync-' + syncStatus + '" role="status" aria-live="polite">' +
      esc(syncStatusText()) + '</p>' +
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
      '<h2 class="section-title">Terpasang</h2>' +
      '<div class="addon-list" id="addon-list"></div>';

    renderAddonList();
    await ensureManifests();
    if (seq !== renderSeq) return;
    renderAddonList();

    var form = document.getElementById('addon-form');
    var input = document.getElementById('addon-url');
    var submit = document.getElementById('addon-submit');
    var status = document.getElementById('addon-status');

    form.addEventListener('submit', async function (event) {
      event.preventDefault();
      var url = normalizeManifestUrl(input.value);
      status.className = 'form-status';
      if (!url) {
        status.textContent = 'URL tidak valid. Tempel URL manifest yang benar, misalnya https://contoh-addon.com/manifest.json';
        status.classList.add('error');
        return;
      }
      if (addons.some(function (a) { return a.manifestUrl === url; })) {
        status.textContent = 'Add-on dengan URL ini sudah terpasang.';
        status.classList.add('error');
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Memuat…';
      status.textContent = 'Mengambil manifest add-on…';
      try {
        var manifest = await fetchJSON(url);
        if (!validateManifest(manifest)) {
          throw new Error('Manifest tidak valid.');
        }
        if (addons.some(function (a) { return a.manifest && a.manifest.id === manifest.id; })) {
          status.textContent = 'Add-on “' + manifest.name + '” sudah terpasang.';
          status.classList.add('error');
          return;
        }
        addons.push({ manifestUrl: url, manifest: manifest });
        saveAddons();
        queueAddonSync();
        renderAddonList();
        updateSidebarCount();
        input.value = '';
        status.textContent = 'Add-on “' + manifest.name + '” terpasang.';
        status.classList.add('ok');
        toast('Add-on ' + manifest.name + ' terpasang.');
      } catch (e) {
        status.textContent = 'Gagal memasang add-on. Pastikan URL manifest-nya benar dan add-on-nya bisa dijangkau, lalu coba lagi.';
        status.classList.add('error');
      } finally {
        submit.disabled = false;
        submit.textContent = 'Pasang';
      }
    });
  }

  /* ---------------- Router & init ---------------- */

  function setActiveNav(which) {
    document.querySelectorAll('[data-nav]').forEach(function (a) {
      a.classList.toggle('active', a.getAttribute('data-nav') === which);
    });
  }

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
    if (page === 'addons') {
      viewAddons();
    } else if (page === 'discover') {
      viewDiscover();
    } else if (page === 'search') {
      viewSearch(decodeURIComponent(parts.slice(1).join('/') || ''));
    } else if (page === 'detail') {
      viewDetail(
        decodeURIComponent(parts[1] || 'movie'),
        decodeURIComponent(parts.slice(2).join('/') || '')
      );
    } else if (page === 'player') {
      viewPlayer();
    } else {
      viewHome();
    }
  }

  function renderProfile() {
    var displayName = currentUsername || 'Tamu';
    var initial = displayName.charAt(0).toUpperCase() || '?';
    var card = document.getElementById('profile-card');
    var mobile = document.getElementById('mobile-profile');
    var avatar = document.getElementById('profile-avatar');
    var name = document.getElementById('profile-name');
    var logoutButton = document.getElementById('logout-button');
    var mobileAvatar = document.getElementById('mobile-profile-avatar');
    var mobileName = document.getElementById('mobile-profile-name');
    var mobileLogoutButton = document.getElementById('mobile-logout-button');

    if (avatar) avatar.textContent = initial;
    if (name) name.textContent = displayName;
    if (logoutButton) logoutButton.hidden = profileOpen;
    if (card) card.hidden = false;

    if (mobileAvatar) mobileAvatar.textContent = initial;
    if (mobileName) {
      mobileName.textContent = displayName;
      mobileName.title = displayName;
    }
    if (mobileLogoutButton) mobileLogoutButton.hidden = profileOpen;
    if (mobile) mobile.hidden = false;
  }

  async function logout() {
    var buttons = [
      document.getElementById('logout-button'),
      document.getElementById('mobile-logout-button')
    ];
    buttons.forEach(function (button) { if (button) button.disabled = true; });

    if (syncPending) {
      clearTimeout(syncTimer);
      syncTimer = null;
      syncPending = false;
      await pushAddonsToServer();
    } else {
      await syncChain.catch(function () { return false; });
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
    appReady = true;
    updateSidebarCount();
    route();
  }

  document.getElementById('search-form').addEventListener('submit', function (event) {
    event.preventDefault();
    var q = document.getElementById('search-input').value.trim();
    if (!q) return;
    var target = '#/search/' + encodeURIComponent(q);
    if (location.hash === target) route();
    else location.hash = target;
  });

  var logoutButton = document.getElementById('logout-button');
  var mobileLogoutButton = document.getElementById('mobile-logout-button');
  if (logoutButton) logoutButton.addEventListener('click', logout);
  if (mobileLogoutButton) mobileLogoutButton.addEventListener('click', logout);

  window.addEventListener('hashchange', route);
  initializeApp();
})();
