// Impor session GoPay Merchant dari file cookie Netscape (export dari browser).
// Jalankan: node scripts/gopay-cookie.js /path/cookies.txt
// File cookie berisi kredensial: jangan pernah di-commit atau dibagikan.
import fs from "node:fs";
import { Db } from "../lib/db.js";
import { GopayClient } from "../lib/gopay.js";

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

function parseNetscapeCookies(text) {
  const map = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
    const parts = line.replace(/^#HttpOnly_/, "").split(/\t/);
    if (parts.length < 7) continue;
    const name = parts[5];
    const value = parts.slice(6).join("\t");
    map[name] = value;
  }
  return map;
}

async function main() {
  const file = process.argv[2] || process.env.GOPAY_COOKIE_FILE || "";
  if (!file) throw new Error("Path file cookie wajib: node scripts/gopay-cookie.js /path/cookies.txt");
  if (!fs.existsSync(file)) throw new Error(`File cookie tidak ditemukan: ${file}`);
  if (!process.env.DB_NOKOS) throw new Error("DB_NOKOS belum diisi di .env");

  const cookies = parseNetscapeCookies(fs.readFileSync(file, "utf8"));
  const accessToken = cookies.access_token;
  const refreshToken = cookies.refresh_token || "";
  if (!accessToken) throw new Error("Cookie access_token tidak ada di file.");

  const deviceId = cookies.browser_id || crypto.randomUUID();
  const db = new Db(process.env.DB_NOKOS);
  try {
    const client = new GopayClient({
      session: {
        tokens: { accessToken, refreshToken, expiresAt: Date.now() + 10 * 60 * 1000 },
        deviceId,
        merchantId: process.env.GOPAY_MERCHANT_ID || null,
        staticQris: null,
        phone: null,
      },
      onSessionUpdate: async (s) => db.saveGopaySession(s),
    });

    const merchants = await client.searchMerchants();
    if (!merchants.length) throw new Error("Tidak ada merchant yang bisa diakses token ini.");
    console.log("Merchant yang bisa diakses:");
    merchants.forEach((m, i) => {
      console.log(`  [${i}] ${m.id} — ${m.merchantName}${m.qrString ? " (ada QRIS)" : ""}`);
    });

    let chosen;
    if (process.env.GOPAY_MERCHANT_ID) {
      chosen = merchants.find((m) => m.id === process.env.GOPAY_MERCHANT_ID);
    } else {
      chosen = merchants.find((m) => m.qrString) || merchants[0];
    }
    if (!chosen) throw new Error("Merchant tidak ditemukan.");

    const detail = await client.getMerchant(chosen.id);
    const qrString = detail.qrString || chosen.qrString;
    if (!qrString) throw new Error("Merchant tidak punya QRIS statis.");

    const session = {
      tokens: client.exportSession().tokens,
      deviceId,
      phone: null,
      merchantId: chosen.id,
      staticQris: qrString,
    };
    await db.saveGopaySession(session);
    console.log(`\nSession tersimpan di DB. Merchant: ${chosen.id} (${chosen.merchantName})`);
    console.log(`QRIS statis tersimpan (${qrString.length} karakter).`);
  } finally {
    await db.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Gagal:", err.message || err);
  process.exitCode = 1;
});
