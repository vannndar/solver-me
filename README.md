
# Solver.me

Solver.me memakai Node.js 24 di Vercel dan Supabase untuk Auth, Postgres, dan Storage.

- **Block Blast** di / menghitung penempatan legal di perangkat pengguna. Pilih preset atau gambar bentuk secara manual. Screenshot PNG, JPEG, atau WebP hingga 15 MiB diproses dengan Web Worker, bisa dikoreksi, lalu diterapkan ke papan. Jalankan langkah pada papan yang sama dan lanjutkan dari hasil akhir. Analisis giliran berikutnya bergantung pada skenario simulasi.
- **Papan Teks** di /paste memindahkan memo hingga 1 MB UTF-8 dan hingga lima file. Semua ekstensi diterima, termasuk file tanpa ekstensi. Batasnya 10 MB (10.000.000 byte) per file dan 50 MB per memo. Buat ruang atau masuk dengan kode enam angka. Perangkat yang terhubung langsung menampilkan kode yang sama. Kode berlaku lima menit, dapat dipakai sekali, dan diperbarui otomatis. Pembuat ruang juga dapat berbagi QR atau tautan sekali pakai. Pilih waktu kedaluwarsa memo (10 menit, 1 jam, 4 jam, atau 24 jam). Ruang berlaku tujuh hari. Pembuat ruang dapat mencabut akses perangkat. Kode dan tautan ruang lama dinonaktifkan.
- **Chat AI** di /chat memerlukan password pemilik. Server memakai identitas Supabase internal untuk membuka sesi. Riwayat, cabang, preferensi, dan ekspor hanya tersedia setelah verifikasi UUID. Kolom pesan selalu terlihat. Pengiriman, pemilih model, dan penalaran aktif sesuai ketersediaan model. Saat client OAuth hosted dikonfigurasi, pemilik dapat membuka login OpenAI dan menempelkan URL callback di Solver.me.

## Pengembangan

Gunakan Node.js 24 dan npm. Jalankan dari root repo.

    npm ci
    npm run dev
    npm test
    npm run check:chat
    npm run check:paste
    npm run check:paste-ui
    npm run smoke

Dev server memakai http://127.0.0.1:3018. Solver dapat digunakan tanpa Supabase. Untuk menguji fitur lain, salin .env.example ke .env.local dan gunakan proyek Supabase test. npm run build menghasilkan aset CSS dan JavaScript di public/static dengan nama direktori yang berasal dari hash konten. HTML, autentikasi, dan API memakai no-store.

| Environment | Nilai |
| --- | --- |
| SUPABASE_URL | URL project Supabase test untuk lokal dan Preview. |
| SUPABASE_SECRET_KEY | Secret backend sb_secret_… atau service-role key lama. Server saja. |
| SUPABASE_PUBLISHABLE_KEY | Publishable key atau gunakan SUPABASE_ANON_KEY untuk key lama. Server memakai key ini bersama JWT pengguna saat mengakses Auth dan Data API. |
| OWNER_USER_ID | UUID akun Auth pemilik yang sama dengan chat_private.owner.user_id. |
| OWNER_AUTH_EMAIL | Email akun Supabase Auth internal yang disiapkan administrator. Server saja. |
| OWNER_AUTH_PASSWORD | Password acak akun Auth internal, minimal 32 karakter. Server saja. |
| OWNER_LOGIN_PASSWORD | Password yang dimasukkan pemilik pada halaman Chat AI. Server saja. |
| PASTE_PAIRING_SECRET | Secret acak minimal 32 byte, terpisah antar-environment. Rotasi akan membatalkan kode pairing yang belum dipakai. |
| SOLVER_LOCAL_SUPABASE | Set ke 1 hanya untuk Supabase CLI di http://127.0.0.1. Ini mengizinkan cookie HTTP untuk tes loopback. |
| PORT | Port dev server opsional. |

Buat secret pairing dengan perintah berikut dan simpan hasilnya di secret manager yang digunakan untuk deployment.

    node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"

## Supabase dan Preview Vercel

1. Pilih proyek Supabase test yang terpisah dari produksi. Cadangkan database sebelum rollout produksi. Terapkan migrasi dalam folder supabase/migrations secara berurutan ke database yang dituju. Migrasi 20261206 menambahkan akses Papan Teks dan tabel chat. Migrasi 202612070001 menambahkan beberapa lampiran per memo dan waktu kedaluwarsa 4 jam. Periksa target sebelum menjalankan perintah Supabase CLI.
2. Di Supabase Auth, buat satu identitas internal dengan email terverifikasi dan password acak melalui Admin API. Isi environment pemilik dan ambil UUID dari daftar pengguna. Provision singleton dengan SQL berikut menggunakan akun administrasi database. Ganti UUID contoh dengan UUID pemilik yang akan memakai lingkungan tersebut.

       insert into chat_private.owner (singleton, user_id)
       values (true, '00000000-0000-0000-0000-000000000000')
       on conflict (singleton) do update set user_id = excluded.user_id;

3. Pastikan bucket paste-files dan chat-attachments privat. Jika menyiapkan proyek baru, pasang Edge Function paste-file-cleanup dan isi secret Vault sesuai migrasi 202611130004. Verifikasi dua job pembersihan yang ada dan job paste-room-cleanup berjalan. Penyelesaian dan penghapusan file tetap memakai antrean pembersihan lama. Supabase Cron dan Vault harus aktif bila dipakai.
4. Di Vercel, tautkan checkout ke proyek yang dituju dengan vercel link. Atur Node.js 24, Fluid Compute, region sin1, dan isi environment Preview dengan konfigurasi Supabase test. Gunakan vercel deploy untuk Preview. Setelah mendapat URL, jalankan npm run smoke -- --url URL_PREVIEW dan uji pengiriman teks, upload, expiry, login pemilik, penolakan akun kedua, serta logout. Server dev fixture dan PostgreSQL lokal tidak menggantikan pemeriksaan ini.
5. Untuk rollout produksi yang sudah disetujui, terapkan migrasi aditif dan pengaturan Auth terlebih dahulu, lalu promosikan build terverifikasi. Hapus variabel RELAY_API_KEY, UPSTREAM_API_KEY, dan UPSTREAM_ORIGIN dari konfigurasi aplikasi. Semua rute /v1/* mengembalikan 404. Gunakan deploy aman yang menolak akses lama jika perlu rollback, karena mengaktifkan build sebelum redesign akan membuka kontrak relay dan ruang lama. Biarkan tabel aditif tetap ada saat rollback. Room v4 memakai identitas terpisah; memo lama mengikuti expiry lama dan tidak dimigrasikan otomatis.

## Keamanan, kapasitas, dan batas verifikasi

- Papan Teks menyimpan hash capability dan HMAC kode. Kode dan tautan hanya dapat ditukar sekali. API memvalidasi room di setiap operasi. Polling aktif mulai dari 15 detik, melakukan backoff saat gagal, dan berhenti ketika tab tersembunyi atau offline. Download bertanda tangan berlaku paling lama 60 detik atau hingga izin/memo kedaluwarsa, mana yang lebih dahulu. Pencabutan menghentikan penerbitan URL baru. URL yang sudah diterbitkan tetap berlaku sampai TTL-nya habis. Validasi tanda pengenal file memeriksa format umum dan tidak melakukan pemindaian malware.
- Chat membatasi login menjadi lima percobaan per jaringan per jam. Di Vercel, pembatas memakai alamat dari edge dengan pengelompokan IPv6 /64. Setelah login, server memvalidasi Supabase Auth, UUID pemilik, dan sesi aplikasi pada setiap rute privat. Cookie HttpOnly dan SameSite Strict. Sesi perangkat berlaku 30 hari dan memperbarui access token Supabase saat dibutuhkan. **Keluar** mencabut sesi perangkat. **Putuskan Codex di semua perangkat** menghapus koneksi Codex milik pemilik. Mutasi chat memerlukan Origin yang sama. PostgreSQL juga memeriksa UUID melalui RLS. Mode chat sementara tidak menulis pesan atau lampiran ke Supabase. Penyedia model tetap mempunyai kebijakan retensinya sendiri.
- Batas Vercel Function 4,5 MB berlaku pada payload HTTP. File Papan Teks memakai unggah langsung bertanda tangan hingga 10 MB per file. Format yang belum dikenal disimpan sebagai `application/octet-stream`. Tautan bertanda tangan mengunduh file sebagai lampiran dengan nama aslinya. Terapkan migrasi `202612090001_paste_file_limit.sql` sebelum merilis aplikasi dan pastikan batas ukuran file global Supabase Storage minimal 10.000.000 byte. Vercel Hobby dengan Fluid Compute mendukung hingga 300 detik untuk fungsi pada konfigurasi ini. Supabase Free menyertakan 500 MB database per project, 1 GB Storage, 5 GB egress biasa dan 5 GB egress cache. Dua tab aktif terus selama 8 jam per hari selama 30 hari menghasilkan paling banyak sekitar 115.200 polling pada interval 15 detik. Tutup atau sembunyikan tab untuk menghentikan polling. Papan Teks mempertahankan batas Storage aplikasi sebesar 250 MB. [Vercel Functions](https://vercel.com/docs/functions/limitations) · [Vercel Fluid Compute](https://vercel.com/docs/fluid-compute) · [Supabase pricing](https://supabase.com/pricing) · [Supabase egress](https://supabase.com/docs/guides/storage/serving/bandwidth).
### Login Codex

- Isi `OPENAI_CODEX_STORAGE_KEY` dengan kunci enkripsi 32 byte base64url. `CODEX_AUTH_MODE=loopback` memakai provider Codex CLI dengan katalog dan streaming Codex. Mode ini aktif secara default jika `OPENAI_CODEX_CLIENT_ID` kosong. Vercel menyediakan origin aplikasi. Gunakan `APP_ORIGIN` jika deployment memakai domain lain. [Referensi provider 9Router](https://github.com/decolua/9router/blob/1f3117cd4102fa576654301a7d7f7b207361492b/open-sse/providers/registry/codex.js).
- Di Chat AI, klik **Hubungkan Codex**, lalu **Login ke OpenAI**. Salin alamat lengkap `http://localhost:1455/auth/callback?...` dari bilah alamat dan tempel di Solver.me. URL tetap bisa disalin jika halaman localhost gagal dimuat. Server memvalidasi URL sebagai data dan menukar kode dengan OpenAI. Transaksi terenkripsi, terikat pada sesi pemilik, berlaku 10 menit, dan hanya bisa digunakan sekali.
- Deployment dengan client HTTPS terdaftar tetap dapat memakai `CODEX_AUTH_MODE=hosted` untuk callback otomatis atau `manual` untuk menempel callback HTTPS. [Arsitektur Codex](docs/CODEX-AUTH-ARCHITECTURE.md).

**Diagnostik Codex** menampilkan konfigurasi, izin client, callback, pertukaran dan pembaruan token, katalog model, inference, streaming, dan riwayat respons. **Tes inference** meminta jawaban streaming singkat dari provider. Tes tidak menulis riwayat. Baris riwayat menunjukkan apakah respons yang sudah tersimpan dapat dibaca dari Supabase. Status **Siap** memerlukan model aktif dan balasan streaming lengkap.

### Workspace Chat AI

- Terapkan migrasi `202612090002_chat_workspace.sql` untuk workspace dan `202612090003_chat_preferences_and_metadata.sql` sebelum merilis preferensi jawaban dan detail respons. Pustaka memakai bucket privat `chat-attachments`. Unggahan per file maksimal 3 MB, dengan ekstraksi teks dari PDF hingga 100 halaman, DOCX, dan file teks. PDF hasil pindai memerlukan teks yang sudah diekstrak.
- Terapkan `202612090004_chat_skills.sql` untuk Skill Manager. Ketik `/` di composer untuk melihat perintah dan skill tersimpan. Skill memakai frontmatter `name` dan `description` serta instruksi Markdown. Pemilik meninjau dan menyimpan proposal sebelum dapat mengaktifkannya.
- Terapkan `202612090005_chat_delivery.sql` sebelum merilis pembatas login per jaringan dan penyimpanan draf pesan pertama. Codex memilih pencarian bawaan secara otomatis. Tombol **Web** atau `/web` meminta pencarian secara eksplisit. Jika jawaban perlu riwayat, lampiran, atau memori, tahap pencarian hanya membawa teks pesan saat ini dan konteks tanggal. Codex memakai temuan dan konteks tersimpan untuk menyusun jawaban dengan alat web dinonaktifkan. GitHub dan opsi workspace tersedia di **Pengaturan → Umum → Fitur tambahan**.
- Perintah `/excel`, `/word`, `/pdf`, dan `/powerpoint` membuat berkas Office atau PDF dari data terstruktur. Hasil chat tersimpan tersedia di respons dan Pustaka. Hasil chat sementara tersedia untuk diunduh selama chat sementara terbuka.
- **Pengaturan** menampilkan koneksi, kuota jika provider mengirimnya, serta statistik chat tersimpan selama tujuh hari. Mode sementara dan perbandingan tidak menulis isi chat atau statistik.
- **Alat** menyediakan pencarian web, riset dengan sumber, dan pembacaan file GitHub. Gunakan referensi `pemilik/repo:jalur/file@ref`. Repositori privat dapat dibaca dengan `CHAT_GITHUB_TOKEN` bertipe fine-grained dan izin **Contents: read**. Simpan token hanya di Vercel.
- Pembuatan gambar bergantung pada dukungan akun Codex. Dikte dan pembacaan teks memakai kemampuan browser.
- npm run check:supabase-sql menjalankan role, constraint, expiry, penyimpanan dan transaksi terhadap database uji. Mode default memakai Docker. Untuk cluster PostgreSQL loopback terisolasi, sediakan role anon, authenticated dan service_role, buat database kosong dengan nama solver_test_*, lalu set SOLVER_TEST_PG_PORT dan SOLVER_TEST_PG_DATABASE. Jangan arahkan script ke database operasional.
- npm run check:chat dan npm run check:paste menjalankan regresi HTTP tanpa provider eksternal. npm run check:paste-ui menguji pergantian ruang dan publish tertunda. scripts/verify-solver.mjs menerima path checkout baseline untuk evaluasi 1.000 papan seeded.

Dependencies browser di-lock di package-lock.json. Marked dan qrcode-generator berlisensi MIT, highlight.js BSD-3-Clause, KaTeX MIT, dan DOMPurify tersedia dengan Apache-2.0 atau MPL-2.0. Renderer Markdown dan QR dimuat saat dipakai.
