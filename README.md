# tele-sms

Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode API v1.

## Isi `.env`

```env
NOKOS_API=token_smscode
TELE_TOKEN=token_bot_telegram
OWNER_ID=chat_id_telegram
DB_NOKOS=postgresql://user:pass@host:5432/postgres
```

Untuk deposit saldo reseller (QRIS via Pakasir):

```env
PAKASIR_SLUG=slug_proyek_pakasir
PAKASIR_API_KEY=api_key_pakasir
```

Opsional: `WA_PRODUCT_ID` (default `1369211578`), `OTP_POLL_MS` (default `5000`),
`DEPOSIT_POLL_MS` (default `5000`),
`DB_POOLER_HOST` (default `aws-0-us-east-2.pooler.supabase.com`),
`MENU_IMAGE_URL` (default `https://files.catbox.moe/pehvp4.jpeg`).

Jika `DB_NOKOS` memakai host Supabase `db.<ref>.supabase.co` (biasanya hanya IPv6),
bot otomatis konek lewat pooler Supabase (`postgres.<ref>` di port 6543).
Tabel `nokos_orders` dibuat otomatis saat bot mulai.

## Jalankan

```bash
npm start
```

Butuh Node.js 22+. Dependensi: `pg`.

## Dua jenis saldo

- Saldo owner: saldo SMSCode (`GET /balance`), dipakai saat owner membeli nomor.
- Saldo reseller: saldo di tabel `nokos_users`, diisi lewat deposit QRIS Pakasir.
  Saat reseller membeli, saldo reseller dipotong sebesar harga produk.

Reseller hanya bisa ditambahkan oleh owner:

- `/addreseller <user_id>`
- `/delreseller <user_id>`
- `/listreseller`

User lain yang chat bot akan mendapat pesan "Akses ditolak".

## Deposit reseller

1. Reseller tekan tombol 💳 Deposit dan kirim nominal (Rp1.000 – Rp10.000.000).
2. Bot membuat transaksi QRIS Pakasir dan mengirim tombol "Bayar QRIS".
3. Bot cek status tiap 5 detik. Saat `completed`, saldo reseller langsung ditambah.
   Tombol "Cek Status" juga tersedia untuk cek manual.

## Perintah dan tombol

- `/start` atau `/menu` — tampilkan menu tombol dengan foto menu.
  Semua tampilan menu (saldo, order aktif, riwayat, beli, OTP) memakai foto yang sama.
  Saat tombol ditekan, caption foto diganti dengan isi menu yang dipilih.
- Tombol "🛒 Beli OTP WhatsApp Indonesia" — beli nomor, lalu bot kirim nomor dan memantau OTP.
- Tombol "🔄 Cek OTP", "❌ Cancel", "✅ Selesai" — aksi per order.
- Tombol "💰 Cek Saldo", "📋 Order Aktif", dan "🧾 Riwayat Order" (dari tabel `nokos_orders`).
- `/beli`, `/saldo`, `/aktif`, `/riwayat` — versi teks.

Hanya `OWNER_ID` yang bisa memakai bot.

## Dokumentasi API

Lihat [docs/smscode.md](docs/smscode.md).
