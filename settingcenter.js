'use strict';
var panel = document.getElementById('panel');
var gate = document.getElementById('gate');
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function fmt(ts) {
  if (!ts) return '-';
  try { return new Date(ts).toLocaleString('id-ID', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); }
  catch (e) { return '-'; }
}
async function api(method, body) {
  var res = await fetch('/api/admin', {
    method: method, headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  var data = await res.json().catch(function () { return {}; });
  if (!res.ok) throw new Error(data.error || 'Gagal.');
  return data;
}
async function act(body) {
  try { render(await api('POST', body)); }
  catch (e) { alert(e.message); }
}
function historyHTML(list) {
  if (!list || !list.length) return '<p class="muted">Belum ada riwayat tonton.</p>';
  return list.map(function (h) {
    var ep = h.season != null ? ' S' + h.season + 'E' + h.episode : '';
    return '<div class="small">' + esc(h.name) + ep +
      (h.episodeTitle ? ' · ' + esc(h.episodeTitle) : '') +
      ' <span class="muted">(' + (h.kind === 'watched' ? 'selesai' : 'terakhir ditonton') +
      ' ' + fmt(h.at) + ')</span></div>';
  }).join('');
}
function render(data) {
  gate.hidden = true;
  panel.hidden = false;
  var html = '';
  html += '<section class="card"><h2>Pengumuman &amp; Paksa Update</h2>' +
    '<p class="muted">Pengumuman tampil di web Joyplay. Paksa update: versi aplikasi di bawah batas ini wajib update.</p>' +
    '<textarea id="announcement" placeholder="Tulis pengumuman untuk semua pengguna…">' +
    esc(data.announcement && data.announcement.text) + '</textarea>' +
    '<div class="row" style="margin-top:10px"><button data-act="announcement">Simpan Pengumuman</button></div>' +
    '<div class="row" style="margin-top:16px">' +
    '<label class="small">Android minimal versionCode <input id="force-android" type="number" min="46" value="' +
    esc(data.forceUpdate && data.forceUpdate.androidMinVersionCode || 0) + '" style="width:90px"></label>' +
    '<label class="small">TV minimal versionCode <input id="force-tv" type="number" min="11" value="' +
    esc(data.forceUpdate && data.forceUpdate.tvMinVersionCode || 0) + '" style="width:90px"></label>' +
    '<input id="force-notes" class="grow" placeholder="Catatan update" value="' +
    esc(data.forceUpdate && data.forceUpdate.notes) + '">' +
    '<button data-act="force">Simpan Paksa Update</button></div></section>';

  data.accounts.forEach(function (a) {
    html += '<section class="card"><div class="row"><h2 class="grow">' + esc(a.username) + '</h2>' +
      (a.blocked ? '<span class="badge red">Terblokir</span>' : '<span class="badge green">Aktif</span>') +
      '<button class="' + (a.blocked ? 'ghost' : 'danger') + '" data-act="block" data-user="' + esc(a.username) +
      '" data-blocked="' + (a.blocked ? '0' : '1') + '">' + (a.blocked ? 'Buka Blokir' : 'Blokir Akun') + '</button></div>';

    html += '<div class="row" style="margin-top:10px"><label class="small">Batas perangkat (maksimal ' +
      data.maxDeviceLimit + ') <input type="number" min="1" max="' + data.maxDeviceLimit +
      '" value="' + a.deviceLimit + '" id="limit-' + esc(a.username) + '" style="width:70px"></label>' +
      '<button class="ghost" data-act="limit" data-user="' + esc(a.username) + '">Simpan Batas</button>' +
      '<span class="muted">' + a.sessions.length + ' perangkat login</span>' +
      '<button class="ghost" data-act="kickAll" data-user="' + esc(a.username) + '">Keluarkan Semua Perangkat</button></div>';

    html += '<h3>Profil (' + a.profiles.length + '/5)</h3>';
    if (!a.profiles.length) html += '<p class="muted">Belum ada profil (dibuat dari aplikasi Android/TV).</p>' + historyHTML(a.accountHistory);
    a.profiles.forEach(function (p) {
      html += '<div class="item"><div class="row"><strong class="grow">' + esc(p.name) + '</strong>' +
        (p.disabled ? '<span class="badge red">Nonaktif</span>' : '') +
        '<span class="small">PIN ' + (p.hasPin
          ? '<span class="pin">' + esc(p.pin || '????') + '</span>'
          : '<span class="muted">tidak ada</span>') + '</span></div>' +
        '<div class="row" style="margin-top:8px">' +
        '<input id="name-' + esc(a.username) + '-' + esc(p.id) + '" value="' + esc(p.name) + '" placeholder="Nama profil">' +
        '<button class="ghost" data-act="rename" data-user="' + esc(a.username) + '" data-profile="' + esc(p.id) + '">Ganti Nama</button>' +
        '<input id="pin-' + esc(a.username) + '-' + esc(p.id) + '" inputmode="numeric" maxlength="4" placeholder="PIN baru 4 angka" style="width:150px">' +
        '<button class="ghost" data-act="setPin" data-user="' + esc(a.username) + '" data-profile="' + esc(p.id) + '">Atur PIN</button>' +
        (p.hasPin ? '<button class="ghost" data-act="removePin" data-user="' + esc(a.username) + '" data-profile="' + esc(p.id) + '">Hapus PIN</button>' : '') +
        '<button class="' + (p.disabled ? 'ghost' : 'danger') + '" data-act="disableProfile" data-user="' + esc(a.username) +
        '" data-profile="' + esc(p.id) + '" data-disabled="' + (p.disabled ? '0' : '1') + '">' +
        (p.disabled ? 'Aktifkan Profil' : 'Nonaktifkan Profil') + '</button></div>' +
        '<div style="margin-top:8px">' + historyHTML(p.history) + '</div></div>';
    });

    html += '<h3>Perangkat yang Login</h3>';
    if (!a.sessions.length) html += '<p class="muted">Belum ada sesi tercatat.</p>';
    a.sessions.forEach(function (s) {
      html += '<div class="item row"><span class="grow"><strong>' + esc(s.device || 'Perangkat') + '</strong>' +
        (s.current ? ' <span class="badge green">perangkat ini</span>' : '') +
        '<br><span class="small">Profil: ' + (s.profileName
          ? '<strong>' + esc(s.profileName) + '</strong>'
          : '<span class="muted">' + (s.platform === 'web'
            ? 'web, tanpa profil' : 'belum tercatat, menunggu sinkron aplikasi') + '</span>') +
        '</span>' +
        '<br><span class="muted">' + esc(s.platform || '') + ' · Login ' + fmt(s.loginAt) +
        ' · Terakhir aktif ' + fmt(s.lastActive) + '</span></span>' +
        '<button class="danger" data-act="kick" data-sid="' + esc(s.sid) + '">Kick</button></div>';
    });

    html += '<h3>Add-on</h3>';
    html += '<div class="row"><span class="small">PIN add-on ' + (a.addonPin
      ? '<span class="pin">' + esc(a.addonPin) + '</span>' : '<span class="muted">belum diatur dari panel</span>') + '</span>' +
      '<input id="addonpin-' + esc(a.username) + '" inputmode="numeric" maxlength="4" placeholder="PIN add-on 4 angka" style="width:170px">' +
      '<button class="ghost" data-act="addonPin" data-user="' + esc(a.username) + '">Atur PIN Add-on</button>' +
      (a.addonPin ? '<button class="ghost" data-act="addonPinClear" data-user="' + esc(a.username) + '">Hapus</button>' : '') + '</div>';
    if (!a.addons.length) html += '<p class="muted">Tidak ada add-on tersinkron.</p>';
    a.addons.forEach(function (ad) {
      html += '<div class="item row"><span class="grow">' + esc(ad.host) +
        (ad.disabled ? ' <span class="badge red">Nonaktif</span>' : '') + '</span>' +
        '<button class="ghost" data-act="toggleAddon" data-user="' + esc(a.username) +
        '" data-index="' + ad.index + '" data-disabled="' + (ad.disabled ? '0' : '1') + '">' +
        (ad.disabled ? 'Aktifkan' : 'Nonaktifkan') + '</button></div>';
    });
    html += '</section>';
  });
  panel.innerHTML = html;

  panel.querySelectorAll('[data-act]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var kind = btn.getAttribute('data-act');
      var user = btn.getAttribute('data-user');
      var profile = btn.getAttribute('data-profile');
      if (kind === 'announcement') act({ action: 'setAnnouncement', text: document.getElementById('announcement').value });
      else if (kind === 'force') act({ action: 'setForceUpdate',
        androidMinVersionCode: document.getElementById('force-android').value,
        tvMinVersionCode: document.getElementById('force-tv').value,
        notes: document.getElementById('force-notes').value });
      else if (kind === 'block') {
        if (btn.getAttribute('data-blocked') === '1' && !confirm('Blokir akun ' + user + '? Semua perangkatnya dikeluarkan.')) return;
        act({ action: 'blockAccount', username: user, blocked: btn.getAttribute('data-blocked') === '1' });
      }
      else if (kind === 'limit') act({ action: 'setDeviceLimit', username: user,
        limit: document.getElementById('limit-' + user).value });
      else if (kind === 'kickAll') { if (confirm('Keluarkan semua perangkat ' + user + '?')) act({ action: 'kickAll', username: user }); }
      else if (kind === 'kick') act({ action: 'kick', sid: btn.getAttribute('data-sid') });
      else if (kind === 'rename') act({ action: 'renameProfile', username: user, profileId: profile,
        name: document.getElementById('name-' + user + '-' + profile).value });
      else if (kind === 'setPin') act({ action: 'setProfilePin', username: user, profileId: profile,
        pin: document.getElementById('pin-' + user + '-' + profile).value });
      else if (kind === 'removePin') act({ action: 'removeProfilePin', username: user, profileId: profile });
      else if (kind === 'disableProfile') act({ action: 'disableProfile', username: user, profileId: profile,
        disabled: btn.getAttribute('data-disabled') === '1' });
      else if (kind === 'addonPin') act({ action: 'setAddonPin', username: user,
        pin: document.getElementById('addonpin-' + user).value });
      else if (kind === 'addonPinClear') act({ action: 'setAddonPin', username: user, pin: '' });
      else if (kind === 'toggleAddon') act({ action: 'toggleAddon', username: user,
        index: Number(btn.getAttribute('data-index')), disabled: btn.getAttribute('data-disabled') === '1' });
    });
  });
}
document.getElementById('gate-form').addEventListener('submit', async function (ev) {
  ev.preventDefault();
  var err = document.getElementById('gate-error');
  err.textContent = '';
  try {
    await api('POST', { password: document.getElementById('gate-password').value });
    render(await api('GET'));
  } catch (e) { err.textContent = e.message; }
});
// Sudah membuka panel dalam 1 jam terakhir: langsung tampil.
api('GET').then(render).catch(function () {});
