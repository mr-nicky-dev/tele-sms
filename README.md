# tele-sms

Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode API v1.

## Isi `.env`

```env
NOKOS_API=token_smscode
TELE_TOKEN=token_bot_telegram
OWNER_ID=chat_id_telegram
DB_NOKOS=postgresql://user:pass@host:5432/postgres
```

Untuk deposit saldo reseller, owner perlu login akun GoPay Merchant (GoFood Merchant) sekali.
Bisa langsung dari bot: owner ketik `/login` →
kirim nomor HP → kirim OTP. Token (access + refresh), `merchantId`, dan QRIS statis disimpan
di tabel `nokos_gopay_session`, jadi tidak perlu login ulang tiap restart. Access token
di-refresh otomatis dan hasilnya langsung disimpan. Kalau token ada tapi `merchantId`/QRIS
belum ada, bot melengkapinya otomatis tanpa login ulang. Atau lewat CLI:

```bash
npm run gopay:login
```

Alternatif tanpa OTP: impor cookie hasil export browser dari portal GoFood Merchant
(file Netscape cookie, berisi `access_token` dan `refresh_token`):

```bash
npm run gopay:cookie -- /path/cookies.txt
```

File cookie berisi kredensial. Jangan di-commit dan hapus setelah diimpor.

Opsional: `GOPAY_PHONE`, `GOPAY_MERCHANT_ID`, `WA_PRODUCT_ID` (default `1369093714`), `WA_PRICE` (harga jual OTP WA ke reseller, default `3000`),
`OTP_POLL_MS` (default `5000`), `DEPOSIT_POLL_MS` (default `5000`),
`DEPOSIT_EXPIRY_MS` (default `300000`),
`DB_POOLER_HOST` (default `aws-0-us-east-2.pooler.supabase.com`),
`MENU_IMAGE_URL` (default `https://files.catbox.moe/pehvp4.jpeg`).

Jika `DB_NOKOS` memakai host Supabase `db.<ref>.supabase.co` (biasanya hanya IPv6),
bot otomatis konek lewat pooler Supabase (`postgres.<ref>` di port 6543).
Tabel `nokos_orders` dibuat otomatis saat bot mulai.

## Jalankan

```bash
npm start
```

Butuh Node.js 22+. Dependensi: `pg`, `qrcode`.

## Dua jenis saldo

- Saldo owner: saldo SMSCode (`GET /balance`), dipakai saat owner membeli nomor.
  Angka saldo SMSCode tidak ditampilkan di menu atau tombol Cek Saldo. Owner cek lewat `/sms-saldo` (khusus owner).
- Saldo owner deposit: disimpan di `nokos_users` (role `owner`), bertambah saat owner deposit QRIS. `/saldo` dan tombol Cek Saldo owner menampilkan saldo ini.
- Saldo reseller: saldo di tabel `nokos_users`, diisi lewat deposit QRIS GoPay Merchant.
  Saat reseller membeli, saldo reseller dipotong sebesar `WA_PRICE` (default Rp3.000), bukan harga katalog SMSCode. Owner memakai saldo SMSCode.

Reseller hanya bisa ditambahkan oleh owner:

- `/addreseller <user_id>`
- `/delreseller <user_id>`
- `/listreseller`

User lain yang chat bot akan mendapat pesan "Akses ditolak".

## Deposit reseller (sistem sendiri, QRIS GoPay Merchant)

1. Reseller tekan tombol 💳 Deposit dan kirim nominal (Rp5.000 – Rp10.000.000). Owner bisa tekan 💳 Deposit (Tes) dengan minimal Rp1 untuk tes.
2. Bot memilih nominal unik (nominal + offset 1–999), membuat QRIS dinamis dari
   QRIS statis outlet, lalu mengirim gambar QR + nominal yang harus dibayar persis.
3. Bot polling feed transaksi merchant tiap 5 detik (`lib/gopay.js`, data dari
   akun GoFood Merchant). Jika ada transaksi lunas dengan nominal unik cocok,
   deposit ditandai `completed` dan saldo reseller langsung ditambah.
4. Deposit kedaluwarsa setelah `DEPOSIT_EXPIRY_MS` (default 5 menit).

Catatan: sistem ini memakai endpoint tidak resmi portal GoFood Merchant
(login OTP, merchant search, feed transaksi). Pakai hanya dengan akun merchant sendiri.

### Cara verifikasi pembayaran QRIS

Portal GoFood Merchant tidak punya webhook pembayaran. Status pembayaran dicek dari
feed transaksi merchant (`GET api.gojekapi.com/merchant-analytics/v2/merchants/transactions`)
yang dipakai portal sendiri. Feed hanya memberi nominal dan waktu transaksi, bukan
referensi deposit. Karena itu:

- Setiap deposit diberi nominal unik (`amount + offset`), jadi satu nominal mewakili
  satu deposit.
- Transaksi dianggap cocok jika `status` = `SETTLEMENT`/`CAPTURE`, `gross_amount`
  (dibagi 100) sama dengan nominal unik, dan `transaction_time` berada di antara
  `created_at - 60s` dan `expired_at + 60s`.
- `provider_tx_id` diberi unique index, jadi satu transaksi tidak bisa melunasi dua deposit.
- Tombol "Cek Status" menjalankan pengecekan yang sama secara manual.

## Perintah dan tombol

- `/start` atau `/menu` — tampilkan menu tombol dengan foto menu.
  Semua tampilan menu (saldo, order aktif, riwayat, beli, OTP) memakai foto yang sama.
  Saat tombol ditekan, caption foto diganti dengan isi menu yang dipilih.
- Tombol "🛒 Beli OTP WhatsApp Indonesia" — beli nomor, lalu bot kirim nomor dan memantau OTP.
- Tombol "🔄 Cek OTP", "❌ Cancel", "✅ Selesai" — aksi per order.
- Tombol "💰 Cek Saldo", "📋 Order Aktif", dan "🧾 Riwayat Order" (dari tabel `nokos_orders`).
- `/beli`, `/saldo`, `/aktif`, `/riwayat` — versi teks.
- `/saldo` — reseller melihat saldo deposit; owner melihat saldo owner deposit.
- `/sms-saldo` — cek saldo SMSCode, khusus owner. User lain ditolak.

Hanya owner (`OWNER_ID`) dan reseller yang ditambahkan owner yang bisa memakai bot.

## Dokumentasi API

Lihat [docs/smscode.md](docs/smscode.md).
