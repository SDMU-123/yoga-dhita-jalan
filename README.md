# Jalan-jalan Bandung

Peta pribadi untuk berdua: kuliner, relaksasi, oleh-oleh, hotel, stasiun KA, dan Whoosh di Bandung.
Kalian bisa menambah, mengedit, menghapus, dan menandai tempat yang sudah dikunjungi. Data tersimpan
bersama di database, jadi lokasi yang ditambahkan di HP kamu langsung muncul juga di HP pacarmu.

## Isi folder

| File | Wajib? | Fungsi |
|---|---|---|
| `index.html` | Wajib | Aplikasinya (peta, daftar, form tambah lokasi, 29 lokasi awal) |
| `api/places.js` | Wajib untuk sinkron | Simpan data ke database + baca link Google Maps (termasuk `maps.app.goo.gl`) |
| `manifest.webmanifest` | Opsional | Ikon "Tambahkan ke layar utama" + bisa dipilih dari tombol **Bagikan** Google Maps (Android) |
| `package.json`, `vendor/` | Opsional | Info proyek & cadangan pustaka peta |

## Cara pasang di Vercel (tanpa coding)

### 1. Upload ke GitHub
1. Buat akun di github.com kalau belum punya.
2. Klik **New repository** → beri nama `jalan-jalan-bandung` → pilih **Private** → **Create repository**.
3. Di halaman repo baru, klik **uploading an existing file**.
4. Ekstrak file ZIP, lalu seret **semua isi folder** `jalan-jalan-bandung` (bukan foldernya) ke halaman itu → **Commit changes**.
   Pastikan folder `api`, `icons`, dan `vendor` ikut ter-upload.

### 2. Deploy di Vercel
1. Masuk ke vercel.com pakai akun GitHub.
2. **Add New… → Project** → pilih repo `jalan-jalan-bandung` → **Import**.
3. Framework Preset: **Other**. Biarkan pengaturan lain apa adanya → **Deploy**.
4. Selesai — kamu dapat alamat seperti `https://jalan-jalan-bandung.vercel.app`.
   Peta OpenStreetMap langsung muncul. Tanpa langkah 3, aplikasi jalan dalam **mode lokal**
   (lokasi baru hanya tersimpan di browser masing-masing).

### 3. Sambungkan database (supaya data bisa dipakai berdua)
1. Di dashboard proyek Vercel, buka tab **Storage** → **Create Database**.
2. Pilih **Upstash for Redis** (dari Marketplace) → paket gratis → buat, lalu **Connect** ke proyek ini.
   Vercel otomatis menambahkan variabel `KV_REST_API_URL` dan `KV_REST_API_TOKEN`.
3. Buka **Settings → Environment Variables** → tambahkan:
   - Name: `APP_PASSCODE`
   - Value: kode sandi rahasia kalian berdua (mis. tanggal jadian)
4. Buka tab **Deployments** → titik tiga di deployment terbaru → **Redeploy**.
5. Buka alamat aplikasinya, masukkan kode sandi. Penanda di kanan atas harus berbunyi **"Tersinkron bersama"**.
   Kalau belum, ketuk penanda itu: aplikasi menjelaskan langkah mana yang belum beres.
   Lokasi yang sempat ditambahkan sebelum database tersambung otomatis dipindah ke database.

> Nama menu di Vercel kadang sedikit berubah. Intinya: buat database Upstash Redis lewat Vercel,
> sambungkan ke proyek, tambahkan `APP_PASSCODE`, lalu redeploy.

### 4. Pasang di HP seperti aplikasi
- **Android (Chrome):** buka alamat aplikasi → menu titik tiga → **Tambahkan ke layar utama**.
- **iPhone (Safari):** buka alamat aplikasi → tombol Bagikan → **Tambah ke Layar Utama**.

## Cara menambah lokasi
Tekan **+ Tambah Lokasi**, lalu tentukan titiknya dengan salah satu cara:
- **Dari Google Maps:** buka tempatnya di Google Maps → **Bagikan** → **Salin link** → tempel di kotak paling atas
  (atau tekan **Tempel**). Titik, nama, dan alamat terisi otomatis. Link pendek `maps.app.goo.gl` didukung.
- **Langsung dari aplikasi Google Maps (Android):** setelah aplikasi ini dipasang di layar utama, pilih
  **Bagikan → Jalan-jalan** di Google Maps; form tambah lokasi langsung terbuka dan terisi.
- ketik nama tempat lalu **Ambil lokasi** (pencarian OpenStreetMap), atau koordinat seperti `-6.9175, 107.6090`,
- **Pilih di peta** (ketuk peta), atau
- **Lokasi saya sekarang** (pakai GPS HP).

Pin merah bisa digeser untuk merapikan posisi. Isi nama, kategori (bisa bikin kategori baru),
jam buka, dan catatan → **Simpan Lokasi**. Data dari pasanganmu ikut diperbarui otomatis tiap 30 detik.

## Catatan
- Koordinat stasiun & hotel di data awal adalah perkiraan; garis jalur KA/Whoosh bersifat skematis.
- Mengganti kode sandi: ubah `APP_PASSCODE` di Vercel lalu redeploy.
- Peta dasar bisa diganti lewat tombol lapisan di pojok kanan atas peta (OpenStreetMap, CARTO, Humanitarian).
