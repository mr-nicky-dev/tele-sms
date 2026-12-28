# tele-sms

Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode API v1.

## Isi `.env`

```env
NOKOS_API=token_smscode
TELE_TOKEN=token_bot_telegram
OWNER_ID=chat_id_telegram
DB_NOKOS=postgresql://user:pass@host:5432/postgres
```

Untuk deposit saldo reseller, owner perlu login akun GoPay Merchant (GoFood Merchant) sekali:

```bash
npm run gopay:login
```

Login memakai nomor HP merchant (`GOPAY_PHONE`) dan OTP. Session, `merchantId`, dan
QRIS statis outlet disimpan di tabel `nokos_gopay_session`.

Opsional: `GOPAY_PHONE`, `GOPAY_MERCHANT_ID`, `WA_PRODUCT_ID` (default `1369211578`),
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
- Saldo reseller: saldo di tabel `nokos_users`, diisi lewat deposit QRIS GoPay Merchant.
  Saat reseller membeli, saldo reseller dipotong sebesar harga produk.

Reseller hanya bisa ditambahkan oleh owner:

- `/addreseller <user_id>`
- `/delreseller <user_id>`
- `/listreseller`

User lain yang chat bot akan mendapat pesan "Akses ditolak".

## Deposit reseller (sistem sendiri, QRIS GoPay Merchant)

1. Reseller tekan tombol 💳 Deposit dan kirim nominal (Rp1.000 – Rp10.000.000).
2. Bot memilih nominal unik (nominal + offset 1–999), membuat QRIS dinamis dari
   QRIS statis outlet, lalu mengirim gambar QR + nominal yang harus dibayar persis.
3. Bot polling feed transaksi merchant tiap 5 detik (`lib/gopay.js`, data dari
   akun GoFood Merchant). Jika ada transaksi lunas dengan nominal unik cocok,
   deposit ditandai `completed` dan saldo reseller langsung ditambah.
4. Deposit kedaluwarsa setelah `DEPOSIT_EXPIRY_MS` (default 5 menit).

Catatan: sistem ini memakai endpoint tidak resmi portal GoFood Merchant
(login OTP, merchant search, feed transaksi). Pakai hanya dengan akun merchant sendiri.

## Perintah dan tombol

- `/start` atau `/menu` — tampilkan menu tombol dengan foto menu.
  Semua tampilan menu (saldo, order aktif, riwayat, beli, OTP) memakai foto yang sama.
  Saat tombol ditekan, caption foto diganti dengan isi menu yang dipilih.
- Tombol "🛒 Beli OTP WhatsApp Indonesia" — beli nomor, lalu bot kirim nomor dan memantau OTP.
- Tombol "🔄 Cek OTP", "❌ Cancel", "✅ Selesai" — aksi per order.
- Tombol "💰 Cek Saldo", "📋 Order Aktif", dan "🧾 Riwayat Order" (dari tabel `nokos_orders`).
- `/beli`, `/saldo`, `/aktif`, `/riwayat` — versi teks.

Hanya owner (`OWNER_ID`) dan reseller yang ditambahkan owner yang bisa memakai bot.

## Dokumentasi API

Lihat [docs/smscode.md](docs/smscode.md).
