# SMSCode API Reference

Rangkuman dokumentasi resmi [smscode.gg/docs](https://smscode.gg/docs).
Sumber utama: [openapi.yaml](https://smscode.gg/openapi.yaml) dan [AI guide](https://smscode.gg/docs/ai.md).

SMSCode menjual nomor virtual untuk menerima SMS OTP dan verifikasi.

## Base URL

```
https://api.smscode.gg/v1   (legacy, IDR integer)
https://api.smscode.gg/v2   (USD, direkomendasikan)
```

Pilih satu versi per integrasi. Jangan campur bentuk (shape) respons v1 dan v2.

## Authentication

Semua request memakai header:

```
Authorization: Bearer <API_TOKEN>
```

Token diambil dari Account Settings. Tidak ada cookie dan tidak ada header API key terpisah.

## Response format

Semua respons JSON memakai envelope yang sama. Setiap respons punya header `x-request-id` untuk debugging.

Sukses:

```json
{ "success": true, "data": { ... } }
```

Error:

```json
{ "success": false, "error": { "code": "ERROR_CODE", "message": "Human-readable message" } }
```

Branching selalu pakai `error.code`, bukan `error.message`.

## Money shapes

### v1 (IDR integer)

```json
{ "currency": "IDR", "balance": 500000 }
```

### v2 (USD decimal string + canonical IDR)

```json
{
  "amount": "0.9231",
  "currency": "USD",
  "canonical_amount": 15000,
  "canonical_currency": "IDR"
}
```

Setiap respons v2 yang berisi uang juga punya `meta.fx`:

```json
{ "pair": "USD/IDR", "rate": 16250, "rate_as_of": "2026-05-27T08:00:00+00:00" }
```

`canonical_amount` adalah nilai IDR exact untuk ledger. USD hanya proyeksi tampilan.
Pada request v2, `min_price` dan `max_price` adalah string desimal USD (contoh `"0.50"`).
Pada request v1, nilai yang sama adalah integer IDR.

## Idempotency

Order create (dan reactivate) menerima header `Idempotency-Key`.

- Pada error transport, timeout, atau `409 REQUEST_IN_PROGRESS`: ulangi dengan **key yang sama**.
- Jangan membuat key baru saat hasil masih belum diketahui. Key baru bisa menyebabkan double charge.
- Dengan SDK, key ada di `error.idempotencyKey`.
- Setelah terminal `409 INSUFFICIENT_BALANCE`: top up lalu coba lagi dengan key baru.
- Key yang sama dengan body berbeda menghasilkan `422 IDEMPOTENCY_KEY_REUSED`.

## Retry dan rate limit

- Honor header `Retry-After` pada `429` dan `503`.
- Tanpa header, pilih jeda sendiri dan perpanjang di setiap percobaan.
- SDK menyediakan `error.retryAfterSeconds`. Dengan `maxRetries > 0`, SDK mengurus retry.
- Abaikan field yang tidak dikenal. Field baru bisa muncul tanpa perubahan versi.

## Catalog endpoints

Semua path di bawah relatif ke base URL `/v1` atau `/v2`. Bentuk respons sama di kedua versi kecuali path.

### GET `/catalog/countries`

Contoh respons:

```json
{
  "success": true,
  "data": [
    { "id": 7, "code": "ID", "name": "Indonesia", "dial_code": "+62", "emoji": "🇮🇩", "active": true }
  ]
}
```

### GET `/catalog/services`

Query parameter:

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `country_id` | integer | No | Filter layanan untuk negara ini |

Contoh respons:

```json
{ "success": true, "data": [ { "id": 1, "code": "whatsapp", "name": "WhatsApp", "active": true } ] }
```

Catatan: `id` layanan adalah `platform_id`. Di respons nyata, WhatsApp punya `id: 1` dan `code: "whatsapp"`.

### GET `/catalog/operators`

Query parameter:

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `country_id` | integer | Yes | ID negara |
| `platform_id` | integer | Yes | ID platform/layanan |

Contoh respons:

```json
{
  "success": true,
  "data": [
    { "operator_id": null, "code": "any", "name": "Any", "local_name": null },
    { "operator_id": 433, "code": "axis", "name": "AXIS (XL Axiata)", "local_name": "AXIS (XL Axiata)" }
  ]
}
```

`operator_id` bernilai `null` untuk entri `any`. Daftar kosong berarti tidak ada pilihan operator.

### GET `/catalog/products`

Daftar produk tersedia (paginated).

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `country_id` | integer | No | Filter ID negara |
| `platform_id` | integer | No | Filter ID platform/layanan |
| `operator_id` | integer | No | Operator ID dari `/catalog/operators`. Kosongkan untuk Any. |
| `sort` | string | No | `price_asc` (default), `price_desc`, `available_asc`, `available_desc`, `name_asc`, `name_desc` |
| `limit` | integer | No | Hasil per halaman (1-10,000, default 1,000) |
| `page` | integer | No | Nomor halaman (min 1, default 1) |

Dua jenis ID produk:

- `product_id`: ID tier-slot yang stabil. Harga dan ketersediaan bisa berubah di tempat.
- `catalog_product_id`: umbrella negara+platform untuk routed ordering. Server memilih tier yang cocok saat ini.

### GET `/catalog/exchange-rate`

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `pair` | string | No | Pasangan mata uang (default `USD/IDR`) |

## Balance & orders

### GET `/balance`

v1:

```json
{ "success": true, "data": { "currency": "IDR", "balance": 500000 } }
```

v2:

```json
{
  "success": true,
  "data": { "balance": { "amount": "30.77", "currency": "USD", "canonical_amount": 500000, "canonical_currency": "IDR" } },
  "meta": { "fx": { "pair": "USD/IDR", "rate": 16250, "rate_as_of": "2026-05-27T08:00:00+00:00" } }
}
```

### GET `/orders`

Query parameter:

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `limit` | integer | No | Maks hasil (1-100, default 20) |
| `offset` | integer | No | Jumlah hasil yang dilewati (default 0) |
| `status` | string | No | `ACTIVE`, `OTP_RECEIVED`, `COMPLETED`, `CANCELED`, `EXPIRED` (case-insensitive) |

### GET `/orders/{id}`

Path parameter: `id` (integer, order ID).

Field v2 penting: `status`, `amount`, `otp_code`, `otp_message`, `otp_message_decoded`, `sms_revision`, `expires_at`, `can_finish`, `can_resend`, `can_cancel`, `can_replace`, `can_reactivate`, `resend_available_at`, `cancel_available_at`, `replace_available_at`, `resend_mode`.

### GET `/orders/active`

Daftar semua order aktif (`ACTIVE` + `OTP_RECEIVED`). Cocok untuk polling status OTP.

### POST `/orders/create`

Membuat order nomor virtual baru. Saldo dipotong otomatis. Mendukung header `Idempotency-Key`.

Request body (pilih `product_id` ATAU `catalog_product_id`, jangan keduanya):

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `product_id` | integer | No | ID tier-slot exact untuk order langsung |
| `catalog_product_id` | integer | No | ID umbrella negara+platform (routed) |
| `operator_id` | integer | No | Operator ID. Hanya valid dengan `catalog_product_id`. |
| `min_price` | integer (v1) / string USD (v2) | No | Batas bawah harga. Hanya valid dengan `catalog_product_id`. |
| `max_price` | integer (v1) / string USD (v2) | No | Batas atas harga. Hanya valid dengan `catalog_product_id`. |
| `prefer_provider` | string | No | Kode provider yang diutamakan saat offer seri |
| `quantity` | integer | No | Jumlah item (1-100, default 1) |

Contoh v2:

```bash
curl -s -X POST https://api.smscode.gg/v2/orders/create \
  -H "Authorization: Bearer YOUR_API_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: unique-request-id-123" \
  -d '{"catalog_product_id":87,"min_price":"0.30","max_price":"0.50","operator_id":433,"quantity":1}'
```

Respons:

```json
{
  "success": true,
  "data": {
    "orders": [
      {
        "id": 1002,
        "status": "ACTIVE",
        "product_id": 142,
        "catalog_product_id": 87,
        "amount": { "amount": "0.9231", "currency": "USD", "canonical_amount": 15000, "canonical_currency": "IDR" },
        "phone_number": "+6281234567891",
        "otp_code": null,
        "otp_received_at": null,
        "expires_at": "2026-02-25T10:50:00+00:00",
        "failed_reason": null,
        "operator_id": null,
        "operator_name": null
      }
    ],
    "failed_count": 0
  },
  "meta": { "fx": { "pair": "USD/IDR", "rate": 16250, "rate_as_of": "2026-05-27T08:00:00+00:00" } }
}
```

Untuk batch (`quantity > 1`): server cek `balance >= quantity * unit_price` dulu. Batch yang tidak cukup saldo mengembalikan `409 INSUFFICIENT_BALANCE` tanpa order dan tanpa potongan.

### POST `/orders/cancel`

Membatalkan order dan mengembalikan saldo. Body: `{ "id": 1001 }`.

Cancel tidak bisa dilakukan setelah SMS masuk. Cancel juga bisa gagal dengan `409 CANCEL_TOO_EARLY` (tunggu 2 menit).

### POST `/orders/finish`

Menandai order sebagai selesai. Body: `{ "id": 1001 }`.

Respons:

```json
{ "success": true, "data": { "order_id": 1001, "status": "COMPLETED" } }
```

Setelah ada SMS, cancel ditutup. Panggil finish, jangan cancel.

### POST `/orders/resend`

Meminta platform mengirim ulang SMS. Tidak semua platform mendukung. Cek field `resent` pada respons.

Body: `{ "id": 1001 }`.

Gunakan `can_resend` dan `resend_available_at` untuk waktu resend. Setelah resend, tunggu kode baru dengan `afterCode` (TypeScript) atau `after_code` (Python).

`resend_mode`: `auto` berarti SMS berikutnya datang sendiri (`can_resend` tetap false, resend mengembalikan `resent: false`). `manual` berarti resend bisa diminta.

### POST `/orders/reactivate`

Mengaktifkan kembali nomor dari order `COMPLETED` untuk kode baru, tanpa menyewa nomor baru.

- Cek `can_reactivate` pada order.
- Pratinjau biaya dengan `GET /orders/{id}/reactivate-options` (read-only, tanpa charge).
- `reactivate` adalah mutasi uang dengan aturan idempotency yang sama seperti `create`.
- Hasilnya order anak (NEW order) dengan bentuk yang sama seperti `create`.

Contoh:

```bash
curl -s -X POST https://api.smscode.gg/v2/orders/reactivate \
  -H "Authorization: Bearer YOUR_API_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: unique-request-id-901" \
  -d '{"id":1001,"max_price":"0.50"}'
```

### GET `/orders/{id}/reactivate-options`

Pratinjau biaya reactivate. Di v2, `cost` adalah money object USD. Di v1, integer IDR.

## Webhook

Gunakan webhook untuk notifikasi push real-time, bukan polling. Ini cara yang direkomendasikan untuk bot.

Endpoint webhook (di `/v1` dan `/v2`, bentuk sama):

- `GET /webhook` — lihat konfigurasi saat ini.
- `PATCH /webhook` — set URL dan secret.

| Name | Type | Required | Description |
| --- | --- | --- | --- |
| `webhook_url` | string | No | URL HTTPS penerima event (string kosong untuk menghapus) |
| `webhook_secret` | string | No | Secret HMAC-SHA256 (auto-generate jika dikosongkan saat pertama kali set) |

Respons:

```json
{ "success": true, "data": { "webhook_url": "https://example.com/webhook", "webhook_secret": "a1b2c3d4e5f6..." } }
```

- `POST /webhook/test` — kirim event uji ke URL webhook. Mengembalikan status HTTP dari server Anda.

### Events

| Event | Trigger |
| --- | --- |
| `order.otp_received` | SMS baru masuk; kode hasil parsing bisa null |
| `order.completed` | Order ditandai selesai (manual atau karena expiry) |
| `order.expired` | Order expired sebelum ada SMS (saldo dikembalikan) |
| `order.canceled` | Order dibatalkan user (saldo dikembalikan) |

Setiap SMS baru memicu `order.otp_received`. `otp_code` bisa null walaupun `otp_message` ada.
Gunakan `sms_revision`: tolak pasangan agregat yang lebih lama.

### Payload

```json
{
  "event": "order.otp_received",
  "timestamp": "2026-02-25T12:00:00+00:00",
  "data": {
    "order_id": 1001,
    "phone_number": "+628123456789",
    "otp_code": null,
    "otp_message": "Confirm your login: https://example.com/confirm",
    "otp_message_decoded": null,
    "sms_revision": 1,
    "product_id": 142,
    "catalog_product_id": 87,
    "country": "Indonesia",
    "platform": "WhatsApp"
  }
}
```

`otp_message` adalah teks SMS mentah setelah U+0000 dihapus. `otp_message_decoded` berisi versi teks polos (hex/HTML entity sudah didekode) bila tersedia. Tampilkan sebagai plain text.

### Signature verification

Header `X-Webhook-Signature` berisi HMAC-SHA256 dari body mentah dengan `webhook_secret` sebagai key:

```
X-Webhook-Signature: sha256={HMAC-SHA256(body, webhook_secret)}
```

Verifikasi **raw body bytes** (bukan JSON yang di-serialize ulang).

## Error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `UNAUTHORIZED` | 401 | Token API hilang atau tidak valid |
| `FORBIDDEN` | 403 | Terautentikasi, tetapi tidak diizinkan |
| `NOT_FOUND` | 404 | Resource tidak ada |
| `VALIDATION_ERROR` | 422 | Request gagal validasi |
| `PROVIDER_ERROR` | 422 | Provider SMS upstream menolak atau gagal |
| `NO_OFFER_AVAILABLE` | 422 | Tidak ada offer yang cocok dengan produk dan policy |
| `IDEMPOTENCY_KEY_REUSED` | 422 | Key dipakai ulang dengan body request berbeda |
| `INSUFFICIENT_BALANCE` | 409 | Saldo terlalu rendah |
| `CONFLICT` | 409 | Konflik dengan state resource saat ini |
| `CANCEL_TOO_EARLY` | 409 | Cancel terlalu awal; tunggu lalu coba lagi |
| `REQUEST_IN_PROGRESS` | 409 | Request dengan key ini masih berjalan; retry key yang sama |
| `RATE_LIMIT_EXCEEDED` | 429 | Terlalu banyak request; baca `Retry-After` |
| `TEMP_BANNED_ABUSE_GUARD` | 429 | Abuse guard aktif; lihat `details` + `Retry-After` |
| `SERVICE_UNAVAILABLE` | 503 | Sementara tidak tersedia; coba lagi nanti |
| `FX_RATE_UNAVAILABLE` | 503 | Kurs USD/IDR tidak tersedia (khusus v2); coba lagi atau pakai v1 |
| `INTERNAL_ERROR` | 500 | Error server tak terduga |

Pada `PROVIDER_ERROR` untuk create, `details` bisa berisi `cause_counts` (order `product_id`) atau `attempts` (order `catalog_product_id`). Nilainya: `ok`, `no_numbers`, `insufficient_balance`, `price_rejected`, `provider_unavailable`, `provider_account_balance`, `provider_error`.

## Alur aman: create → waitForOtp → finish

1. Buat order dengan `Idempotency-Key`, pilih `catalog_product_id` dan batas `max_price`.
2. Tunggu OTP (polling `GET /orders/{id}` atau webhook).
3. Pakai kode di aplikasi target.
4. Panggil `finish`.
5. Jika helper timeout, baca ulang state server. Jika `can_cancel` true, panggil `cancel`. Jika tidak, jangan cancel.

## Catatan lapangan: WhatsApp Indonesia (v1)

Bagian ini berasal dari pemakaian nyata endpoint v1 (bukan dari contoh dokumentasi).
Pakai v1 kalau ingin nilai uang dalam integer IDR.

### ID yang dipakai

| Data | Nilai |
| --- | --- |
| `country_id` Indonesia | `7` |
| `platform_id` WhatsApp | `1` |
| `catalog_product_id` WhatsApp Indonesia | `450` |
| `product_id` pilihan tetap (contoh) | `1369211578` |

Harga `product_id: 1369211578` saat pengujian: 1.674 IDR (bisa berubah).
`operator_id` kosong (`null`) berarti Any.

Operator yang tersedia untuk Indonesia: `any` (null), Axis (`308`), Indosat (`310`),
Telkomsel (`312`), Three (`313`), Smartfren (`311`).

### Alur beli dan cek OTP

1. Cek stok dan harga: `GET /v1/catalog/products?country_id=7&platform_id=1&sort=price_asc`.
2. Buat order: `POST /v1/orders/create` dengan `{"product_id":1369211578,"quantity":1}` dan header `Idempotency-Key`.
3. Ambil `phone_number` dari `data.orders[0]` (tanpa tanda `+`). Kirim ke pengguna.
4. Polling `GET /v1/orders/{id}` sampai `status` jadi `OTP_RECEIVED`.
   Kode ada di `otp_code` (6 digit) dan teks SMS di `otp_message`.
5. Setelah OTP masuk, panggil `POST /v1/orders/finish` bila perlu. (`cancel` sudah ditutup.)

### Perilaku yang terlihat

- Order yang belum menerima OTP bisa berubah jadi `CANCELED` dengan sendirinya.
  Saldo yang dipotong dikembalikan penuh. Cek saldo setelah order dibatalkan.
- `GET /v1/orders/active` tidak berisi `phone_number`, `amount`, dan `otp_code`.
  Untuk detail itu, panggil `GET /v1/orders/{id}`.
- Jika `product_id` sudah habis, katalog tidak lagi memuat ID itu.
  `POST /v1/orders/create` membalas `422 VALIDATION_ERROR` dengan pesan
  "Product is not available". Tidak ada order dan tidak ada saldo yang dipotong.
  Sebelum membeli, cek ulang katalog atau tangani error ini.
- `Idempotency-Key` diterima di v1 dan aman untuk retry dengan key yang sama.
- `balance` v1 adalah integer IDR, contoh: `{ "currency": "IDR", "balance": 8212 }`.

## SDK

TypeScript/JavaScript:

```bash
bun add @smscode/sdk    # atau: npm i @smscode/sdk
```

Python:

```bash
pip install smscode
```

Repositori SDK: <https://github.com/smscode-gg/sdks>

Contoh TypeScript:

```ts
import { SmscodeClient, OtpTimeoutError } from "@smscode/sdk";

const client = new SmscodeClient({ token: process.env.SMSCODE_TOKEN! });

let orderId: number | undefined;
try {
  const created = await client.orders.create({
    catalog_product_id: Number(process.env.SMSCODE_CATALOG_PRODUCT_ID),
    max_price: "0.50",
    quantity: 1,
  });
  const order = created.orders[0]!;
  orderId = order.id;
  const first = await client.orders.waitForOtp(orderId, { timeoutMs: 120_000 });
  console.log(first.otpCode);
  await client.orders.finish(orderId);
} catch (err) {
  if (err instanceof OtpTimeoutError && orderId !== undefined) {
    const current = await client.orders.get(orderId);
    if (current.can_cancel) await client.orders.cancel(orderId);
  }
  throw err;
}
```

Contoh Python:

```python
import os
from smscode import OtpTimeoutError, SmscodeClient

with SmscodeClient(token=os.environ["SMSCODE_TOKEN"]) as client:
    created = client.orders.create(
        catalog_product_id=int(os.environ["SMSCODE_CATALOG_PRODUCT_ID"]),
        max_price="0.50",
        quantity=1,
    )
    order = created.orders[0]
    order_id = int(order["id"])
    try:
        first = client.orders.wait_for_otp(order_id, timeout_ms=120_000)
        print(first.otp_code)
        client.orders.finish(order_id)
    except OtpTimeoutError:
        current = client.orders.get(order_id)
        if current["can_cancel"]:
            client.orders.cancel(order_id)
        raise
```

Pemetaan error di SDK: setiap `error.code` adalah subclass `SmscodeError` (contoh `RateLimitError`, `InsufficientBalanceError`, `IdempotencyKeyReuseError`). Error transport: `NetworkError`, `TimeoutError`, `AbortError`. Helper `waitForOtp` menambah `OrderTerminalError` dan `OtpTimeoutError`.

## Migrasi v1 → v2

Checklist:

1. Ganti base path `/v1` → `/v2`.
2. Parse field uang sebagai **object**. Baca `amount` sebagai string desimal; `currency` adalah `"USD"`.
3. Untuk rekonsiliasi ledger, pakai `canonical_amount` (IDR exact). `amount` USD adalah proyeksi tampilan; `rate` ada di `meta.fx`.
4. Tangani error baru `FX_RATE_UNAVAILABLE` (503) dengan `Retry-After`.

Perbedaan utama:

- v1: saldo dan amount adalah integer IDR.
- v2: saldo dan amount adalah money object USD + canonical IDR, plus `meta.fx`.

## Referensi

- Dokumentasi: <https://smscode.gg/docs>
- OpenAPI: <https://smscode.gg/openapi.yaml>
- AI guide: <https://smscode.gg/docs/ai.md>
- SDK: <https://github.com/smscode-gg/sdks>
