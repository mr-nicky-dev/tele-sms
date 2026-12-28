// Login GoPay Merchant (portal GoFood Merchant) via OTP dan simpan session ke DB.
// Jalankan: npm run gopay:login   (atau: node scripts/gopay-login.js 85649689059)
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { Db } from "../lib/db.js";
import { requestOtp, verifyOtp, GopayClient } from "../lib/gopay.js";

function loadEnv(path) {
  if (!fs.existsSync(path)) return;
  for (const raw of fs.readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

loadEnv(new URL("../.env", import.meta.url));

const DB_NOKOS = process.env.DB_NOKOS;
if (!DB_NOKOS) {
  console.error("DB_NOKOS belum diisi di .env.");
  process.exit(1);
}

const rl = readline.createInterface({ input, output });
const db = new Db(DB_NOKOS);

async function ask(question) {
  return (await rl.question(question)).trim();
}

async function main() {
  const phone = process.argv[2] || process.env.GOPAY_PHONE || (await ask("Nomor HP merchant (contoh 85649689059): "));
  if (!phone) throw new Error("Nomor HP wajib diisi.");

  const deviceId = randomUUID();
  console.log(`Mengirim OTP ke ${phone}...`);
  const { otpToken } = await requestOtp(phone, deviceId);
  const otp = await ask("Masukkan OTP: ");
  if (!otp) throw new Error("OTP wajib diisi.");

  const tokens = await verifyOtp({ otp, otpToken, deviceId });
  console.log("Login berhasil.");

  const client = new GopayClient({
    session: {
      tokens,
      deviceId,
      phone,
      merchantId: process.env.GOPAY_MERCHANT_ID || null,
      staticQris: null,
    },
  });

  const merchants = await client.searchMerchants();
  if (!merchants.length) throw new Error("Tidak ada merchant yang bisa diakses akun ini.");

  console.log("\nMerchant yang bisa diakses:");
  merchants.forEach((m, i) => {
    console.log(`  [${i}] ${m.id} — ${m.merchantName}${m.outletName ? ` / ${m.outletName}` : ""}${m.qrString ? " (ada QRIS)" : ""}`);
  });

  let chosen;
  if (process.env.GOPAY_MERCHANT_ID) {
    chosen = merchants.find((m) => m.id === process.env.GOPAY_MERCHANT_ID);
    if (!chosen) throw new Error(`GOPAY_MERCHANT_ID ${process.env.GOPAY_MERCHANT_ID} tidak ditemukan.`);
  } else {
    const idx = await ask("\nPilih nomor merchant (default 0): ");
    chosen = merchants[idx === "" ? 0 : Number(idx)];
    if (!chosen) throw new Error("Pilihan merchant tidak valid.");
  }

  const detail = await client.getMerchant(chosen.id);
  const qrString = detail.qrString || chosen.qrString;
  if (!qrString) throw new Error("Merchant ini tidak punya QRIS statis di outlet.");

  const session = {
    tokens: client.exportSession().tokens,
    deviceId,
    phone,
    merchantId: chosen.id,
    staticQris: qrString,
  };
  await db.saveGopaySession(session);
  console.log(`\nSession tersimpan di DB. Merchant: ${chosen.id} (${chosen.merchantName})`);
  console.log(`QRIS statis: ${qrString.slice(0, 32)}... (${qrString.length} karakter)`);
}

main()
  .catch((err) => {
    console.error("Gagal:", err.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    rl.close();
    await db.close().catch(() => {});
  });
