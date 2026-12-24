# Joyplay

Pemutar media kosong ala Stremio, versi website. Situs ini tidak punya isi
sendiri: katalog, stream, dan subtitle semuanya datang dari add-on Stremio
yang dipasang user dengan menempel URL manifest di halaman Add-on.
Daftar add-on tersimpan hanya di localStorage browser.

Bawaan terpasang hanya Cinemeta (katalog film/series) dan OpenSubtitles v3
(subtitle), keduanya bisa dihapus. Add-on stream dan subtitle lain dipasang
sendiri oleh user, tidak ada yang ditanam di kode.

## Akses & profil

Joyplay bisa dilindungi profil supaya hanya pemilik dan teman yang diberi
username/password yang bisa membuka situs. Tanpa database user dan tanpa
layanan login pihak ketiga: daftar user dibaca dari environment variable
Vercel `JOYPLAY_USERS`, sesi disimpan sebagai cookie HttpOnly.

### Mengaktifkan login

1. Di Vercel, buka proyek Joyplay → **Settings** → **Environment Variables**.
2. Tambahkan `JOYPLAY_USERS` dengan JSON object username → password, misalnya:

   ```json
   {"iqbal":"password-pemilik","budi":"password-budi","sari":"password-sari"}
   ```

   Ganti contoh di atas dengan password asli yang kuat dan berbeda untuk
   tiap orang. Username tidak peka huruf besar/kecil. Nilai password juga
   boleh berupa hash SHA-256 hex dengan awalan `sha256:`, misalnya
   `"budi":"sha256:<hash-hex-64-karakter>"`.
3. **Redeploy** proyek setelah menambah atau mengubah environment variable.
   Perubahan env tidak berlaku untuk deployment lama.
4. Beri tiap teman username/password miliknya sendiri. Untuk menambah teman,
   tambahkan pasangan username/password ke JSON lalu redeploy. Untuk mencabut
   akses, hapus pasangan itu atau ganti password-nya lalu redeploy.

Sebelum `JOYPLAY_USERS` diset (atau bila nilainya kosong), situs berada dalam
**mode terbuka**: semua orang yang punya link bisa masuk sebagai Tamu dan
fitur berjalan seperti sebelumnya. Ini disengaja supaya pemilik tidak
terkunci sebelum env var siap. Setelah env var diset dan redeploy selesai,
halaman dan API dilindungi middleware; pengunjung tanpa sesi valid diarahkan
ke `/login.html`.

Cookie sesi bernama `joyplay_session`, berlaku 30 hari, dengan format
`username.expiry.signature`. Signature adalah HMAC-SHA256 memakai kunci
turunan SHA-256 dari prefix versi dan isi persis `JOYPLAY_USERS`. Karena itu,
mengubah isi `JOYPLAY_USERS` (termasuk mengganti password atau menghapus user)
otomatis membatalkan semua sesi lama setelah redeploy.

### Sinkron daftar add-on antar perangkat

Daftar add-on tiap akun bisa disinkronkan lewat Vercel KV (Upstash Redis),
sehingga login di browser/perangkat mana pun memunculkan add-on akun itu.
Yang disinkronkan hanya array URL manifest; snapshot manifest tetap cache
lokal di browser.

Cara mengaktifkan:

1. Di Vercel, buka proyek Joyplay → tab **Storage** → **Create Database**.
2. Pilih **KV** (Upstash Redis), buat database-nya, lalu **Connect** ke
   proyek Joyplay. Integrasi ini menambahkan env `KV_REST_API_URL` dan
   `KV_REST_API_TOKEN` (nama Upstash `UPSTASH_REDIS_REST_URL` dan
   `UPSTASH_REDIS_REST_TOKEN` juga didukung).
3. **Redeploy** proyek.

Sebelum KV dibuat, situs tetap jalan penuh: daftar add-on tersimpan di
localStorage per profil pada browser itu saja, dan halaman Add-on menampilkan
status “Hanya tersimpan di perangkat ini”. Setelah KV aktif, statusnya menjadi
“Tersinkron ke akun”; tambah/hapus add-on disimpan lokal lalu dikirim ke
server (last-write-wins).

Catatan jujur: URL add-on yang dipasang, termasuk URL konfigurasi yang
mengandung API key pribadi, akan tersimpan apa adanya di KV milik pemilik
proyek. URL itu hanya dikembalikan API ke akun pemilik daftar tersebut setelah
login, tetapi siapa pun yang punya akses ke proyek Vercel/KV pemilik bisa
membacanya dari dashboard. Perlakukan akses dashboard Vercel seperti akses ke
password add-on tersebut.

## Tampilan

Layout katalog media dengan kode dan aset sendiri, termasuk logo
Joyplay (`logo.svg`/`favicon.svg`: segitiga play hijau di kotak hitam).
Palet hitam dengan aksen hijau. Di HP, bilah bawah pill melayang berisi
Beranda, Pencarian, Pustaka, dan Profil; Add-on dan Pengaturan
ada di dalam Profil. Halaman Pencarian punya kolom pencarian
besar di atas dan fungsi Jelajah di bawahnya. Detail memakai tombol
Putar besar lalu layar Pilih Server, dan player tampil full-screen.
Ukuran subtitle bisa diatur langsung dari panel subtitle di player (slider
Kecil–Besar, tombol −/+, pratinjau) dan tersimpan ke pengaturan yang
sama dengan halaman Pengaturan.

Pustaka (Lanjut Menonton + Daftar Saya), progres putar, tanda sudah
ditonton, dan pengaturan
(spotlight, subtitle, autoplay episode berikut, seek keyboard)
tersimpan per akun dan disinkronkan lewat KV yang sama
(`api/userdata.js`, key `joyplay:userdata:<username>`). Tanpa KV atau
dalam mode terbuka, semuanya tetap jalan dari localStorage perangkat
ini.

## Struktur

- `index.html` — kerangka SPA (hash routing): bar atas desktop
  (logo, Beranda/Jelajah/Pustaka, pencarian, dropdown profil berisi
  Add-on/Pengaturan/Keluar) + pill bawah mobile
  (Beranda/Pencarian/Pustaka/Profil); hero beranda desktop menampilkan
  sinopsis metadata (clamp 3 baris), mobile tanpa sinopsis
- `login.html` — halaman masuk profil
- `style.css` — tema hitam, aksen hijau
- `app.js` — router, profil, klien protokol add-on Stremio, sinkron add-on,
  player + subtitle
- `middleware.js` — Vercel Edge Middleware, gerbang login
- `api/login.js`, `api/logout.js`, `api/me.js` — sesi profil
- `api/addons.js` — sinkron daftar URL add-on per akun via KV/Upstash REST
- `api/userdata.js` — sinkron pustaka/progres/ditonton/pengaturan per akun
- `logo.svg`, `favicon.svg` — logo dan ikon Joyplay
- `api/proxy.js` — Vercel serverless function, CORS proxy fallback
  untuk add-on yang tidak mengirim header CORS; meneruskan header
  `Range` dan mengalirkan body (streaming) untuk potongan file media
- `audio-assist.js` — bantuan audio AC3/EAC3/DTS: parser
  EBML/Matroska sendiri (unduhan per potongan/range), pilihan trek
  bahasa dari metadata file, dan penjadwalan PCM lewat Web Audio
  mengikuti jam `<video>`
- `vendor/decode-eac3/` — komponen dekoder pihak ketiga yang
  dimasukkan ke repo (vendor), tanpa CDN saat runtime:
  `@audio/decode-eac3` versi **1.0.0**, lisensi **LGPL-2.1-or-later**
  (berisi dekoder AC3/EAC3 FFmpeg; teks lisensi di
  `vendor/decode-eac3/LICENSE` dan `LICENSE.ffmpeg`), ukuran total
  **476.042 byte** (modul WASM-nya 442.415 byte)
- `vendor/decode-dts/` — dekoder DTS inti yang di-vendor tanpa CDN
  saat runtime: `@audio/decode-dts` versi **1.0.0**, lisensi
  **GPL-2.0-or-later** (berisi libdca; teks lisensi di
  `vendor/decode-dts/LICENSE` dan `LICENSE.libdca`, keterangan
  sumber di `vendor/decode-dts/README.md` dan `package.json`),
  ukuran total **231.564 byte** (modul WASM-nya 204.559 byte).
  DTS-HD dibaca lewat inti DTS-nya; ekstensi lossless diabaikan

Tanpa build step. Deploy sebagai situs statis di Vercel (folder `api/`
otomatis jadi serverless function).

## Catatan pemutaran di browser

- MP4 dan HLS (via hls.js) aman diputar.
- Server file langsung **H.264/x264 + AC3/EAC3/DDP/DTS** yang
  biasanya bisu di Chrome diberi label **“Audio dibantu”** di Pilih
  Server, termasuk label gaya HDHub seperti `Multi.DDP5.1.H.264`
  tanpa token MKV dan URL tokenized tanpa ekstensi. Saat diputar,
  video native dibisukan dan trek audio AC3/EAC3/DTS dipilih dari
  metadata file mengikuti pengaturan dubbing (metadata kosong:
  trek yang bisa dibantu pertama), didemux per potongan, didekode di
  browser, lalu dimainkan lewat Web Audio mengikuti posisi video.
  Tombol bantuan audio di bar kontrol sebelah Subtitle menunjukkan
  kode bahasa saat aktif; ketuk untuk panel status lengkap dan
  tombol Matikan/Nyalakan bantuan.
  Pause/seek/buffering/volume/mute mengikuti player. Pipa buffernya
  mengunduh potongan 512 KiB dengan prefetch paralel mendahului
  demuxer, dekode mendahului posisi putar sampai ~12 detik, frame
  yang sudah lewat dilewati sebelum dekode, dan kelaparan buffer
  dipulihkan resync lembut (tanpa membatalkan unduhan) atau jeda
  isi ulang berindikator bila berulang. AudioContext bersama
  dibuka di gestur klik supaya tidak tertahan autoplay; tombol/panelnya
  menyebut keadaan tertahan/senyap dan bisa diketuk untuk suara.
  Bila gagal di
  titik mana pun, bantuan mati bersih, video kembali seperti semula,
  dan muncul saran memilih server AAC/HLS atau berlabel Audio dibantu.
- Label bukan penentu akhir. File langsung non-HLS yang videonya
  terbukti jalan tapi audionya bisu di-probe header Matroska-nya,
  termasuk label Atmos/DTS/HEVC dan label tanpa format. Atmos
  berinti EAC3/DTS dibantu; Atmos/trek yang isinya hanya TrueHD
  gagal dengan pesan spesifik karena TrueHD belum bisa dibantu.
  Server AAC yang benar-benar bunyi tidak di-probe. Host file harus
  mendukung unduhan per potongan (HTTP Range), langsung atau lewat
  `api/proxy.js`; karena audio dan video berselang-seling di dalam
  MKV, unduhan bisa bertambah dibanding putar biasa. Header khusus
  yang dinyatakan stream sendiri (`behaviorHints.proxyHeaders`,
  mis. Referer/User-Agent wajib) diteruskan ke unduhan potongan
  lewat proxy setelah disaring daftar putih (Cookie/Authorization
  tidak pernah diteruskan). Bila probe/bantuan gagal, toast dan
  tombol/panel bantuan audio menyebut alasan spesifiknya (Range ditolak,
  HTTP upstream, file bukan MKV, codec isi file, TrueHD, timeout),
  bukan pesan bisu generik. Ini prototipe: sinkron di HP pemilik
  dan dukungan Range server aslinya masih perlu dibuktikan lewat
  uji putar nyata.
- MKV/HEVC tertentu bisa gagal di browser walaupun jalan di
  aplikasi TV; bila videonya nyatanya jalan di perangkat itu tapi
  bisu, probe bantuan audio tetap dicoba.
- Video file langsung yang host-nya mewajibkan header khusus
  deklarasi stream, atau yang muatan langsungnya gagal sebelum
  metadata tiba (mis. server HDHub PixelDrain/FSL), dimuat ulang
  otomatis lewat `api/proxy.js` mode media: header khusus
  diteruskan setelah disaring daftar putih, Range elemen video
  diteruskan dengan batas 8 MiB per respons supaya satu invokasi
  fungsi serverless tidak mengalirkan file utuh, dan timer proxy
  bersifat idle (streaming sehat tidak dipotong). Tanpa header
  khusus, video tetap dicoba langsung dulu; proxy hanya fallback,
  karena video lewat proxy memakai bandwidth fungsi serverless
  (seluruh byte film melewati Vercel). Bila kedua jalur gagal,
  pesan error membedakan host menolak (HTTP upstream), proxy
  error, jaringan, dan format tidak didukung.
- Stream torrent tanpa debrid tidak bisa diputar; ditampilkan
  sebagai tidak tersedia beserta alasannya.
- Subtitle SRT dikonversi ke WebVTT di browser sebelum dipasang.
