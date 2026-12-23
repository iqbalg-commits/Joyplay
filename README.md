# Joyplay

Pemutar media kosong ala Stremio, versi website. Situs ini tidak punya isi
sendiri: katalog, stream, dan subtitle semuanya datang dari add-on Stremio
yang dipasang user dengan menempel URL manifest di halaman Add-on.
Daftar add-on tersimpan hanya di localStorage browser.

Bawaan terpasang hanya Cinemeta (katalog film/series, bisa dihapus).
Add-on stream dan subtitle dipasang sendiri oleh user, tidak ada yang
ditanam di kode.

## Tampilan

Layout terinspirasi Stremio Web (sidebar, board katalog, jelajah,
detail dengan panel stream, player full-screen) dengan kode dan aset
sendiri. Palet hijau gelap dengan aksen oranye.

## Struktur

- `index.html` — kerangka SPA (hash routing): sidebar + top bar pencarian
- `style.css` — tema hijau gelap, aksen oranye
- `app.js` — router, klien protokol add-on Stremio, player + subtitle
- `api/proxy.js` — Vercel serverless function, CORS proxy fallback
  untuk add-on yang tidak mengirim header CORS

Tanpa build step. Deploy sebagai situs statis di Vercel (folder `api/`
otomatis jadi serverless function).

## Catatan pemutaran di browser

- MP4 dan HLS (via hls.js) aman diputar.
- MKV/HEVC atau audio AC3/DTS tertentu bisa gagal di browser,
  walaupun jalan di aplikasi TV.
- Stream torrent tanpa debrid tidak bisa diputar; ditampilkan
  sebagai tidak tersedia beserta alasannya.
- Subtitle SRT dikonversi ke WebVTT di browser sebelum dipasang.
