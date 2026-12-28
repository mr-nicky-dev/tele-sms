// Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode v1.
// Saldo owner = saldo SMSCode. Saldo reseller = saldo deposit (QRIS GoPay Merchant).
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import { SmscodeClient, SmscodeError } from "./lib/smscode.js";
import { TelegramClient } from "./lib/telegram.js";
import { Db } from "./lib/db.js";
import { GopayClient, dynamicQris, requestOtp, verifyOtp } from "./lib/gopay.js";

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

loadEnv(new URL(".env", import.meta.url));

const TELE_TOKEN = process.env.TELE_TOKEN;
const OWNER_ID = Number(process.env.OWNER_ID);
const NOKOS_API = process.env.NOKOS_API;
const DB_NOKOS = process.env.DB_NOKOS;
const WA_PRODUCT_ID = Number(process.env.WA_PRODUCT_ID || 1369093714);
const WA_ID_PRICE_RESELLER = Number(process.env.WA_PRICE || 3000);
const WA_ID_PRICE_USER = Number(process.env.WA_USER_PRICE || 5000);
const TAX_RESELLER = 0.1;
const TAX_USER = 0.3;
const WA_PAGE_SIZE = 8;
const WA_COUNTRY_ID = 7;
const WA_PLATFORM_ID = 1;
const POLL_MS = Number(process.env.OTP_POLL_MS || 5000);
const DEPOSIT_POLL_MS = Number(process.env.DEPOSIT_POLL_MS || 5000);
const DEPOSIT_EXPIRY_MS = Number(process.env.DEPOSIT_EXPIRY_MS || 5 * 60 * 1000);
const CLOCK_SKEW_MS = 60000;
const MENU_IMAGE_URL = process.env.MENU_IMAGE_URL || "https://files.catbox.moe/pehvp4.jpeg";
const DEPOSIT_MIN = 5000;
const DEPOSIT_MIN_OWNER = 1;
const DEPOSIT_MAX = 10000000;

function depositMin(role) {
  return role === "owner" ? DEPOSIT_MIN_OWNER : DEPOSIT_MIN;
}

if (!TELE_TOKEN || !OWNER_ID || !NOKOS_API || !DB_NOKOS) {
  console.error("Isi TELE_TOKEN, OWNER_ID, NOKOS_API, dan DB_NOKOS di .env dulu.");
  process.exit(1);
}

const tg = new TelegramClient(TELE_TOKEN);
const sms = new SmscodeClient(NOKOS_API);
const db = new Db(DB_NOKOS);
let gopay = null;
let gopayLogin = null;
let depositTickBusy = false;

// orderId -> { chatId, messageId, isPhoto, timer, done, lastCode }
const watchers = new Map();
// id pesan yang dikirim sebagai foto menu
const photoMessages = new Set();
// user id yang sedang menunggu input nominal deposit
const awaitingDeposit = new Set();

const SMALLCAPS = {
  a: "ᴀ", b: "ʙ", c: "ᴄ", d: "ᴅ", e: "ᴇ", f: "ғ", g: "ɢ", h: "ʜ", i: "ɪ", j: "ᴊ",
  k: "ᴋ", l: "ʟ", m: "ᴍ", n: "ɴ", o: "ᴏ", p: "ᴘ", q: "ǫ", r: "ʀ", s: "s", t: "ᴛ",
  u: "ᴜ", v: "ᴠ", w: "ᴡ", x: "x", y: "ʏ", z: "ᴢ",
};

function sc(text) {
  return String(text).replace(/[a-z]/g, (c) => SMALLCAPS[c]);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function errorText(err) {
  if (err instanceof SmscodeError) return `${err.code}: ${err.message}`;
  return err.message || String(err);
}

function rupiah(n) {
  return `Rp${Number(n).toLocaleString("en-US")}`;
}

function menuKeyboard(role) {
  const rows = [
    [
      { text: "🛒 Beli OTP", callback_data: "buy_wa" },
      { text: "📋 Order Aktif", callback_data: "active" },
    ],
    [
      { text: "💰 Cek Saldo", callback_data: "balance" },
      { text: "🧾 Riwayat", callback_data: "history" },
    ],
    [{ text: role === "owner" ? "💳 Deposit (Tes)" : "💳 Deposit", callback_data: "deposit" }],
  ];
  return { inline_keyboard: rows };
}

// Harga jual per role. Indonesia punya harga tetap; negara lain ikut katalog + pajak.
function calcPrice(role, countryId, catalogPrice) {
  const base = Number(catalogPrice || 0);
  if (role === "owner") return { base, tax: 0, total: base };
  if (Number(countryId) === WA_COUNTRY_ID) {
    const total = role === "reseller" ? WA_ID_PRICE_RESELLER : WA_ID_PRICE_USER;
    return { base: total, tax: 0, total };
  }
  const rate = role === "reseller" ? TAX_RESELLER : TAX_USER;
  const tax = Math.round(base * rate);
  return { base, tax, total: base + tax };
}

// Cache katalog WhatsApp semua negara: negara -> produk termurah yang tersedia.
let waCatalog = { at: 0, list: [], byCountry: new Map() };
const WA_CATALOG_TTL_MS = 5 * 60 * 1000;

async function getWaCatalog(force = false) {
  if (!force && waCatalog.at && Date.now() - waCatalog.at < WA_CATALOG_TTL_MS) return waCatalog;
  const [countries, products] = await Promise.all([
    sms.request("GET", "/catalog/countries"),
    sms.request("GET", "/catalog/products?platform_id=1&sort=price_asc&limit=10000"),
  ]);
  const cMap = new Map((countries || []).map((c) => [Number(c.id), c]));
  const best = new Map();
  for (const p of products || []) {
    if (!p.active || Number(p.available) <= 0) continue;
    const cid = Number(p.country_id);
    const c = cMap.get(cid);
    if (!c || !c.active) continue;
    if (cid === WA_COUNTRY_ID) {
      // Indonesia pakai produk yang dikonfigurasi bila tersedia.
      if (Number(p.id) === WA_PRODUCT_ID) {
        best.set(cid, p);
        continue;
      }
      const curId = best.get(cid);
      if (!curId || (Number(curId.id) !== WA_PRODUCT_ID && Number(p.price) < Number(curId.price))) {
        best.set(cid, p);
      }
      continue;
    }
    const cur = best.get(cid);
    if (!cur || Number(p.price) < Number(cur.price)) best.set(cid, p);
  }
  const list = [...best.values()].map((p) => {
    const cid = Number(p.country_id);
    const c = cMap.get(cid);
    return {
      countryId: cid,
      code: c.code,
      name: c.name,
      emoji: c.emoji || "",
      productId: Number(p.id),
      catalogPrice: Number(p.price),
    };
  });
  list.sort((a, b) =>
    a.countryId === WA_COUNTRY_ID
      ? -1
      : b.countryId === WA_COUNTRY_ID
        ? 1
        : a.catalogPrice - b.catalogPrice || a.name.localeCompare(b.name),
  );
  waCatalog = { at: Date.now(), list, byCountry: new Map(list.map((x) => [x.countryId, x])) };
  return waCatalog;
}

function orderButtons(orderId, hasOtp = false) {
  const rows = [];
  rows.push([{ text: "🔄 Cek OTP", callback_data: `otp:${orderId}` }]);
  if (!hasOtp) rows[0].push({ text: "❌ Cancel", callback_data: `cancel:${orderId}` });
  if (hasOtp) rows.push([{ text: "✅ Selesai", callback_data: `finish:${orderId}` }]);
  rows.push([{ text: "⬅️ Menu", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

async function resolveUser(userId) {
  if (userId === OWNER_ID) return { userId, role: "owner", balance: null };
  const u = await db.getUser(userId);
  if (u && u.role === "reseller") return { userId, role: "reseller", balance: u.balance };
  return { userId, role: "user", balance: u ? u.balance : 0 };
}

async function sendPhotoView(chatId, text, markup) {
  const msg = await tg.sendPhoto(chatId, MENU_IMAGE_URL, text, markup);
  if (msg?.message_id) photoMessages.add(msg.message_id);
  return msg;
}

// Semua tampilan menu memakai foto. Jika pesan lama berupa foto, edit caption.
// Jika pesan lama berupa teks, hapus lalu kirim foto baru.
async function respond(chatId, messageId, text, markup, isPhoto = false) {
  if (messageId && (isPhoto || photoMessages.has(messageId))) {
    try {
      return await tg.editMessageCaption(chatId, messageId, text, markup);
    } catch (err) {
      const m = err.message || "";
      if (/message is not modified/i.test(m)) return null;
      if (!/message to edit not found|message can't be edited/i.test(m)) {
        log("editCaption error", m);
        throw err;
      }
    }
  } else if (messageId) {
    await tg.call("deleteMessage", { chat_id: chatId, message_id: messageId }).catch(() => {});
  }

  try {
    return await sendPhotoView(chatId, text, markup);
  } catch (err) {
    log("sendPhoto error", err.message || String(err));
    return tg.sendMessage(chatId, text, markup);
  }
}

async function buildMenuText(user) {
  const fresh = await db.getUser(user.userId).catch(() => null);
  const n = Number(fresh ? fresh.balance : user.balance ?? 0);
  const saldo = rupiah(n);
  return [
    `*🤖 ${sc("informations")}*`,
    `◦ ${sc("prefix")}: /`,
    `◦ ${sc("versi")}: 1.0`,
    `◦ ${sc("saldo")}: ${saldo}`,
    ``,
    `*${sc("list menu")}*`,
    `◦ 🛒 ${sc("beli otp")}`,
    `◦ 💰 ${sc("cek saldo")}`,
    `◦ 📋 ${sc("order aktif")}`,
    `◦ 🧾 ${sc("riwayat")}`,
    `◦ 💳 ${sc("deposit")}`,
    ``,
    `> © 2026`,
  ].join("\n");
}

async function sendMenu(user, messageId = null, isPhoto = false) {
  const text = await buildMenuText(user);
  return respond(user.userId, messageId, text, menuKeyboard(user.role), isPhoto);
}

function buyPriceNote(role) {
  if (role === "owner") return `Harga katalog SMSCode.`;
  const idPrice = role === "reseller" ? WA_ID_PRICE_RESELLER : WA_ID_PRICE_USER;
  const tax = role === "reseller" ? "10%" : "30%";
  return `Indonesia ${rupiah(idPrice)} (tanpa pajak).\nNegara lain: harga katalog + pajak ${tax}.`;
}

async function handleBuyMenu(ctx, page = 0) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    let cat = await getWaCatalog();
    if (!cat.list.length) cat = await getWaCatalog(true);
    if (!cat.list.length) {
      await respond(userId, messageId, "Belum ada produk OTP WhatsApp yang tersedia.", kb, isPhoto);
      return;
    }
    const pages = Math.ceil(cat.list.length / WA_PAGE_SIZE);
    const p = Math.min(Math.max(0, page), pages - 1);
    const slice = cat.list.slice(p * WA_PAGE_SIZE, p * WA_PAGE_SIZE + WA_PAGE_SIZE);
    const rows = slice.map((c) => [
      {
        text: `${c.emoji} ${c.name} ${rupiah(calcPrice(role, c.countryId, c.catalogPrice).total)}`,
        callback_data: `buyc:${c.countryId}`,
      },
    ]);
    const nav = [];
    if (p > 0) nav.push({ text: "⬅️ Sebelumnya", callback_data: `buy_page:${p - 1}` });
    if (p < pages - 1) nav.push({ text: "Berikutnya ➡️", callback_data: `buy_page:${p + 1}` });
    if (nav.length) rows.push(nav);
    rows.push([{ text: "⬅️ Menu", callback_data: "menu" }]);
    const text =
      `🛒 *Beli OTP WhatsApp*\n\n` +
      `${buyPriceNote(role)}\n\n` +
      `Pilih negara (${p + 1}/${pages}):`;
    await respond(userId, messageId, text, { inline_keyboard: rows }, isPhoto);
  } catch (err) {
    await respond(userId, messageId, `Gagal ambil katalog: ${errorText(err)}`, kb, isPhoto);
  }
}

async function handleBuy(ctx, countryId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  let entry = null;

  try {
    let cat = await getWaCatalog();
    entry = cat.byCountry.get(Number(countryId));
    if (!entry) {
      cat = await getWaCatalog(true);
      entry = cat.byCountry.get(Number(countryId));
    }
  } catch (err) {
    await respond(userId, messageId, `Gagal cek katalog: ${errorText(err)}`, kb, isPhoto);
    return;
  }
  if (!entry) {
    await respond(userId, messageId, "Produk negara ini sedang tidak tersedia di katalog. Coba lagi nanti.", kb, isPhoto);
    return;
  }

  const price = calcPrice(role, entry.countryId, entry.catalogPrice);

  // Reseller dan user biasa: potong saldo deposit dulu.
  if (role !== "owner") {
    const sisa = await db.reserveBalance(userId, price.total).catch((e) => {
      log("reserve error", errorText(e));
      return null;
    });
    if (sisa === null) {
      const u = await db.getUser(userId).catch(() => null);
      const saldo = u ? Number(u.balance) : 0;
      const label = role === "reseller" ? "Saldo reseller" : "Saldo";
      await respond(
        userId,
        messageId,
        `${label} tidak cukup.\nHarga: ${rupiah(price.total)}\nSaldo: ${rupiah(saldo)}\n\nTekan 💳 Deposit untuk isi saldo.`,
        kb,
        isPhoto,
      );
      return;
    }
  }

  let data;
  try {
    data = await sms.createOrder(entry.productId, 1);
  } catch (err) {
    if (role !== "owner") {
      await db.adjustBalance(userId, price.total).catch((e) => log("refund error", errorText(e)));
    }
    await respond(userId, messageId, `Gagal beli nomor: ${errorText(err)}`, kb, isPhoto);
    return;
  }

  const order = data.orders?.[0];
  if (!order) {
    if (role !== "owner") {
      await db.adjustBalance(userId, price.total).catch((e) => log("refund error", errorText(e)));
    }
    await respond(userId, messageId, "Order gagal dibuat.", kb, isPhoto);
    return;
  }

  const lines = [
    `Nomor WhatsApp ${entry.emoji} ${entry.name} kamu:`,
    `+${order.phone_number}`,
    ``,
    `Order ID: ${order.id}`,
  ];
  if (price.tax > 0) {
    lines.push(`Harga: ${rupiah(price.base)}`);
    lines.push(`Pajak: ${rupiah(price.tax)}`);
    lines.push(`Total: ${rupiah(price.total)}`);
  } else {
    lines.push(`Harga: ${rupiah(price.total)}`);
  }
  lines.push(`Kedaluwarsa: ${order.expires_at}`);
  lines.push(`Status: ${order.status}`);
  lines.push(``);
  lines.push(`Saya pantau OTP otomatis. Bisa juga tekan "Cek OTP".`);
  const text = lines.join("\n");

  try {
    await db.saveOrder({
      orderId: order.id,
      chatId: userId,
      productId: order.product_id,
      phoneNumber: order.phone_number,
      amount: order.amount,
      status: order.status,
      expiresAt: order.expires_at,
    });
  } catch (err) {
    log("db save error", errorText(err));
  }

  let orderMessageId = messageId;
  let orderIsPhoto = isPhoto;
  try {
    const msg = await respond(userId, messageId, text, orderButtons(order.id), isPhoto);
    if (msg?.message_id) {
      orderMessageId = msg.message_id;
      orderIsPhoto = Boolean(msg.photo) || photoMessages.has(msg.message_id);
    }
  } catch (err) {
    log("send order message error", errorText(err));
    await tg.sendMessage(
      userId,
      `Nomor dibuat (order ${order.id}), tapi gagal kirim pesan: ${errorText(err)}`,
      kb,
    );
  }
  watchOrder(order.id, userId, orderMessageId, orderIsPhoto, role);
}

function watchOrder(orderId, chatId, messageId, isPhoto = false, role = "owner") {
  if (watchers.has(orderId)) return;
  const state = { chatId, messageId, isPhoto, role, timer: null, done: false, lastCode: undefined };
  watchers.set(orderId, state);

  const tick = async () => {
    if (state.done) return;
    try {
      const order = await sms.getOrder(orderId);
      await db
        .updateOrder(orderId, {
          status: order.status,
          otpCode: order.otp_code,
          otpMessage: order.otp_message,
        })
        .catch((e) => log("db update error", errorText(e)));
      if (order.otp_code && order.otp_code !== state.lastCode) {
        state.lastCode = order.otp_code;
        state.done = true;
        clearTimeout(state.timer);
        await respond(
          chatId,
          state.messageId,
          `OTP WhatsApp masuk!\n\nNomor: +${order.phone_number}\nKode: ${order.otp_code}\nOrder ID: ${order.id}`,
          orderButtons(orderId, true),
          state.isPhoto,
        );
        return;
      }
      if (["CANCELED", "COMPLETED", "EXPIRED"].includes(order.status)) {
        state.done = true;
        clearTimeout(state.timer);
        await respond(
          chatId,
          state.messageId,
          `Order ${order.id} berstatus ${order.status}.` +
            (order.status === "CANCELED" ? "\nSaldo dikembalikan penuh." : ""),
          menuKeyboard(state.role),
          state.isPhoto,
        );
        return;
      }
    } catch (err) {
      log("poll error", orderId, errorText(err));
    }
    if (!state.done) state.timer = setTimeout(tick, POLL_MS);
  };

  state.timer = setTimeout(tick, POLL_MS);
}

async function handleBalance(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  if (role === "owner") {
    const u = await db.getUser(userId).catch(() => null);
    const n = Number(u ? u.balance : 0);
    await respond(
      userId,
      messageId,
      `Saldo Owner: ${rupiah(n)}\n\nUntuk saldo SMSCode, pakai /sms-saldo.`,
      kb,
      isPhoto,
    );
    return;
  }
  const u = await db.getUser(userId).catch(() => null);
  const n = Number(u ? u.balance : 0);
  const label = role === "reseller" ? "Saldo Reseller" : "Saldo";
  await respond(
    userId,
    messageId,
    `${label}: ${rupiah(n)}\n\nTekan 💳 Deposit untuk menambah saldo.`,
    kb,
    isPhoto,
  );
}

async function handleSmsBalance(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  if (role !== "owner") {
    await tg.sendMessage(userId, "Perintah /sms-saldo hanya untuk owner.");
    return;
  }
  const kb = menuKeyboard(role);
  try {
    const data = await sms.getBalance();
    await respond(userId, messageId, `Saldo SMSCode: ${rupiah(data.balance)}`, kb, isPhoto);
  } catch (err) {
    await respond(userId, messageId, `Gagal cek saldo SMSCode: ${errorText(err)}`, kb, isPhoto);
  }
}

async function handleActive(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    const orders = await sms.activeOrders();
    let list = orders;
    if (role !== "owner") {
      const ids = new Set(await db.listOrderIdsByChat(userId, ["ACTIVE", "OTP_RECEIVED"]));
      list = orders.filter((o) => ids.has(o.id));
    }
    if (!list.length) {
      await respond(userId, messageId, "Tidak ada order aktif.", kb, isPhoto);
      return;
    }
    const lines = list.map((o) => `• Order ${o.id} — ${o.status} — kedaluwarsa ${o.expires_at}`);
    await respond(userId, messageId, `Order aktif:\n${lines.join("\n")}`, kb, isPhoto);
  } catch (err) {
    await respond(userId, messageId, `Gagal ambil order aktif: ${errorText(err)}`, kb, isPhoto);
  }
}

async function handleHistory(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    const rows = await db.listRecent(userId, 10);
    if (!rows.length) {
      await respond(userId, messageId, "Belum ada riwayat order.", kb, isPhoto);
      return;
    }
    const lines = rows.map((r) => {
      const otp = r.otp_code ? ` | OTP ${r.otp_code}` : "";
      return `• ${r.order_id} — +${r.phone_number} — ${r.status}${otp} — ${r.amount} IDR`;
    });
    await respond(userId, messageId, `Riwayat order terakhir:\n${lines.join("\n")}`, kb, isPhoto);
  } catch (err) {
    await respond(userId, messageId, `Gagal ambil riwayat: ${errorText(err)}`, kb, isPhoto);
  }
}

async function handleOtp(ctx, orderId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    const order = await sms.getOrder(orderId);
    if (order.otp_code) {
      await respond(
        userId,
        messageId,
        `OTP WhatsApp:\n\nNomor: +${order.phone_number}\nKode: ${order.otp_code}\nOrder ID: ${order.id}`,
        orderButtons(orderId, true),
        isPhoto,
      );
    } else {
      await respond(
        userId,
        messageId,
        `OTP belum masuk. Status: ${order.status}. Kedaluwarsa: ${order.expires_at}`,
        orderButtons(orderId, false),
        isPhoto,
      );
    }
  } catch (err) {
    await respond(userId, messageId, `Gagal cek OTP: ${errorText(err)}`, kb, isPhoto);
  }
}

const CANCEL_WAIT_MS = 7 * 60 * 1000;

async function handleCancel(ctx, orderId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  let order = null;
  try {
    order = await sms.getOrder(orderId);
  } catch (err) {
    log("cancel getOrder error", orderId, errorText(err));
  }
  if (order && (order.otp_code || !["ACTIVE"].includes(order.status))) {
    const text = order.otp_code
      ? `OTP sudah masuk, order ${orderId} tidak bisa dibatalkan. Tekan ✅ Selesai untuk menutup order.`
      : `Order ${orderId} berstatus ${order.status}, tidak bisa dibatalkan.`;
    await respond(userId, messageId, text, orderButtons(orderId, Boolean(order.otp_code)), isPhoto);
    return;
  }
  const createdAt = await db.getOrderCreatedAt(orderId).catch(() => null);
  if (createdAt) {
    const waitMs = CANCEL_WAIT_MS - (Date.now() - new Date(createdAt).getTime());
    if (waitMs > 0) {
      const mins = Math.ceil(waitMs / 60000);
      await respond(
        userId,
        messageId,
        `Order ${orderId} belum bisa dibatalkan. Tunggu ${mins} menit lagi.`,
        orderButtons(orderId),
        isPhoto,
      );
      return;
    }
  }
  try {
    await sms.cancelOrder(orderId);
    await db.updateOrder(orderId, { status: "CANCELED" }).catch((e) => log("db update error", errorText(e)));
    await respond(userId, messageId, `Order ${orderId} dibatalkan. Saldo dikembalikan.`, kb, isPhoto);
  } catch (err) {
    await respond(
      userId,
      messageId,
      `Gagal cancel order ${orderId}: ${errorText(err)}`,
      orderButtons(orderId),
      isPhoto,
    );
  }
}

async function handleFinish(ctx, orderId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    await sms.finishOrder(orderId);
    await db.updateOrder(orderId, { status: "COMPLETED" }).catch((e) => log("db update error", errorText(e)));
    await respond(userId, messageId, `Order ${orderId} ditandai selesai.`, kb, isPhoto);
  } catch (err) {
    await respond(userId, messageId, `Gagal finish order ${orderId}: ${errorText(err)}`, kb, isPhoto);
  }
}

// --- Deposit saldo reseller (QRIS GoPay Merchant) ---

function depositButtons(txnId) {
  return {
    inline_keyboard: [
      [{ text: "🔄 Cek Status", callback_data: `dep:${txnId}` }],
      [{ text: "⬅️ Menu", callback_data: "menu" }],
    ],
  };
}

async function loadGopaySession() {
  try {
    const session = await db.getGopaySession();
    if (session?.tokens?.accessToken) {
      const client = new GopayClient({
        session,
        onSessionUpdate: async (s) => {
          await db.saveGopaySession(s).catch((e) => log("save gopay session error", errorText(e)));
        },
      });
      // Token tersimpan tapi merchant/QRIS belum ada: lengkapi otomatis tanpa login ulang.
      if (!session.merchantId || !session.staticQris) {
        try {
          const merchants = await client.searchMerchants();
          const chosen =
            (process.env.GOPAY_MERCHANT_ID && merchants.find((m) => m.id === process.env.GOPAY_MERCHANT_ID)) ||
            merchants.find((m) => m.qrString) ||
            merchants[0];
          if (chosen) {
            const detail = await client.getMerchant(chosen.id);
            const qrString = detail.qrString || chosen.qrString;
            if (qrString) {
              client.session.merchantId = chosen.id;
              client.session.staticQris = qrString;
              await db.saveGopaySession(client.exportSession());
            }
          }
        } catch (err) {
          log("lengkapi session gopay error", errorText(err));
        }
      }
      const saved = client.session;
      if (saved.merchantId && saved.staticQris) {
        gopay = client;
        return true;
      }
    }
  } catch (err) {
    log("load gopay session error", errorText(err));
  }
  gopay = null;
  return false;
}

async function handleDepositPrompt(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  const min = depositMin(role);
  log("deposit prompt", role, userId, gopay ? "gopay siap" : "gopay belum siap");
  if (!gopay) {
    await respond(
      userId,
      messageId,
      "Deposit belum aktif.\nOwner perlu login GoPay Merchant dulu: npm run gopay:login",
      kb,
      isPhoto,
    );
    return;
  }
  awaitingDeposit.add(userId);
  await respond(
    userId,
    messageId,
    `💳 *Deposit Saldo*\nKirim nominal deposit dalam angka, contoh: 25000\nMinimal ${rupiah(min)}, maksimal ${rupiah(DEPOSIT_MAX)}.\nKetik /batal untuk batal.`,
    kb,
    isPhoto,
  );
}

async function handleDepositAmount(user, amountText) {
  const chatId = user.userId;
  const kb = menuKeyboard(user.role);
  const min = depositMin(user.role);
  const amount = Number(String(amountText).replace(/[^0-9]/g, ""));
  log("deposit amount", user.role, amountText, amount, min);
  if (!Number.isInteger(amount) || amount < min || amount > DEPOSIT_MAX) {
    await sendPhotoView(
      chatId,
      `Nominal tidak valid. Kirim angka ${rupiah(min)} – ${rupiah(DEPOSIT_MAX)}.`,
      kb,
    );
    return;
  }
  awaitingDeposit.delete(chatId);
  if (!gopay) {
    await sendPhotoView(chatId, "Deposit belum aktif. Owner belum login GoPay Merchant.", kb);
    return;
  }

  try {
    const taken = new Set(await db.takenDepositAmounts());
    let offset = null;
    // Owner tes: tanpa kode unik dulu supaya nominal tetap persis (misal Rp1).
    const offsetStart = user.role === "owner" ? 0 : 1;
    for (let i = offsetStart; i <= 999; i++) {
      if (!taken.has(amount + i)) {
        offset = i;
        break;
      }
    }
    if (offset === null) {
      await sendPhotoView(chatId, "Slot nominal unik sedang penuh. Coba lagi beberapa menit.", kb);
      return;
    }
    const uniqueAmount = amount + offset;
    const txnId = `pay_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const orderId = `DEP-${chatId}-${Date.now()}`;
    const qrString = dynamicQris(gopay.staticQris, uniqueAmount);
    const expiresAt = new Date(Date.now() + DEPOSIT_EXPIRY_MS);

    await db.createDeposit({
      userId: chatId,
      txnId,
      orderId,
      amount,
      totalPayment: uniqueAmount,
      qrString,
      expiredAt: expiresAt.toISOString(),
    });

    const png = await QRCode.toBuffer(qrString, { width: 640, margin: 2 });
    const text =
      `💳 *Deposit Saldo*\n\n` +
      `Bayar tepat: ${rupiah(uniqueAmount)}\n` +
      `Deposit masuk: ${rupiah(amount)}\n` +
      `Kode unik: +${offset}\n` +
      `Order: ${orderId}\n` +
      `Kedaluwarsa: ${expiresAt.toISOString()}\n\n` +
      `Scan QRIS ini lalu bayar persis ${rupiah(uniqueAmount)}.\nSaldo masuk otomatis setelah pembayaran diterima.`;
    try {
      const msg = await tg.sendPhotoBuffer(chatId, png, text, depositButtons(txnId));
      if (msg?.message_id) {
        photoMessages.add(msg.message_id);
        await db.setDepositQrMessage(txnId, msg.message_id).catch((e) => log("save qr msg error", errorText(e)));
      }
    } catch (err) {
      log("send qr photo error", errorText(err));
      await tg.sendMessage(chatId, text, depositButtons(txnId));
    }
  } catch (err) {
    await sendPhotoView(chatId, `Gagal buat transaksi deposit: ${errorText(err)}`, kb);
  }
}

async function finishDeposit(txnId, providerTxId) {
  const res = await db.completeDeposit(txnId, providerTxId, "user").catch((e) => {
    log("completeDeposit error", errorText(e));
    return null;
  });
  if (!res) return null;
  if (res.qrMessageId) {
    await tg
      .call("deleteMessage", { chat_id: res.userId, message_id: res.qrMessageId })
      .catch((e) => log("hapus qr error", errorText(e)));
    photoMessages.delete(res.qrMessageId);
  }
  const isOwner = res.userId === OWNER_ID;
  if (isOwner) await db.setUserRole(res.userId, "owner").catch((e) => log("set owner role error", errorText(e)));
  const u = await db.getUser(res.userId).catch(() => null);
  const role = isOwner ? "owner" : u?.role === "reseller" ? "reseller" : "user";
  const saldoLabel = role === "reseller" ? "Saldo reseller kamu" : "Saldo kamu";
  const text = isOwner
    ? `✅ *Deposit tes owner berhasil!*\n\n` +
      `Nominal diterima: ${rupiah(res.amount)}\n` +
      `Saldo owner: ${rupiah(res.balance ?? 0)}\n` +
      `Pembayaran QRIS terdeteksi otomatis.`
    : `✅ *Deposit berhasil!*\n\n` +
      `Nominal masuk: ${rupiah(res.amount)}\n` +
      `${saldoLabel}: ${rupiah(res.balance)}`;
  try {
    await sendPhotoView(res.userId, text, menuKeyboard(role));
  } catch (err) {
    log("deposit notify error", errorText(err));
  }
  return res;
}

// Satu tick: ambil feed transaksi GoPay lalu cocokkan dengan deposit pending.
async function depositTick() {
  if (depositTickBusy || !gopay) return;
  depositTickBusy = true;
  try {
    const pending = await db.listPendingDeposits();
    if (!pending.length) return;
    const nowMs = Date.now();
    const earliest = Math.min(...pending.map((p) => new Date(p.created_at).getTime()));
    let txs = [];
    try {
      txs = await gopay.listTransactions({
        startTime: earliest - CLOCK_SKEW_MS,
        endTime: nowMs + CLOCK_SKEW_MS,
        size: 100,
      });
    } catch (err) {
      log("gopay feed error", errorText(err));
      return;
    }

    // Transaksi yang sudah dipakai deposit lain tidak boleh dipakai lagi.
    const usedTxIds = await db.listUsedProviderTxIds().catch(() => new Set());
    for (const dep of pending) {
      const uniqueAmount = Number(dep.total_payment);
      const createdMs = new Date(dep.created_at).getTime();
      const expiryMs = dep.expired_at ? new Date(dep.expired_at).getTime() : createdMs + DEPOSIT_EXPIRY_MS;
      const match = txs.find((t) => {
        if (usedTxIds.has(String(t.id))) return false;
        if (Number(t.grossAmount) !== uniqueAmount) return false;
        if (!["settlement", "capture"].includes(String(t.status || "").toLowerCase())) return false;
        const tt = t.transactionTime ? new Date(t.transactionTime).getTime() : NaN;
        if (!Number.isFinite(tt)) return true;
        return tt >= createdMs - CLOCK_SKEW_MS && tt <= expiryMs + CLOCK_SKEW_MS;
      });
      if (match) {
        usedTxIds.add(String(match.id));
        await finishDeposit(dep.txn_id, String(match.id));
      } else if (nowMs > expiryMs + CLOCK_SKEW_MS) {
        await db.expireDeposit(dep.txn_id).catch((e) => log("expire deposit error", errorText(e)));
      }
    }
  } catch (err) {
    log("deposit tick error", errorText(err));
  } finally {
    depositTickBusy = false;
  }
}

async function handleDepositCheck(ctx, txnId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    let dep = await db.getDeposit(txnId);
    if (!dep) {
      await respond(userId, messageId, "Transaksi deposit tidak ditemukan.", kb, isPhoto);
      return;
    }
    if (dep.status === "pending") {
      await depositTick();
      dep = await db.getDeposit(txnId);
    }
    if (dep.status === "completed") {
      await respond(userId, messageId, "✅ Deposit ini sudah lunas. Saldo sudah masuk.", kb, isPhoto);
      return;
    }
    const text =
      `Status deposit: ${dep.status}\n` +
      `Deposit: ${rupiah(dep.amount)}\n` +
      `Bayar tepat: ${rupiah(dep.total_payment)}\n` +
      `Order: ${dep.order_id}\n` +
      `Kedaluwarsa: ${dep.expired_at ? new Date(dep.expired_at).toISOString() : "-"}`;
    await respond(
      userId,
      messageId,
      text,
      dep.status === "pending" ? depositButtons(txnId) : kb,
      isPhoto,
    );
  } catch (err) {
    await respond(userId, messageId, `Gagal cek status deposit: ${errorText(err)}`, kb, isPhoto);
  }
}

// --- GoPay Merchant di dalam bot (owner) ---

function gopayKeyboard() {
  return {
    inline_keyboard: [
      [{ text: "🔐 Login GoPay", callback_data: "gopay_login" }],
      [{ text: "⬅️ Menu", callback_data: "menu" }],
    ],
  };
}

async function handleGopayStatus(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  if (role !== "owner") {
    await respond(userId, messageId, "Hanya owner yang bisa mengatur GoPay.", menuKeyboard(role), isPhoto);
    return;
  }
  const session = await db.getGopaySession().catch(() => null);
  let text;
  if (gopay && session?.merchantId) {
    text =
      `🔧 *GoPay Merchant*\n\n` +
      `Status: aktif\n` +
      `Merchant: ${session.merchantId}\n` +
      `QRIS statis: ada (${session.staticQris?.length || 0} karakter)\n\n` +
      `Pembayaran QRIS dicek otomatis tiap ${Math.round(DEPOSIT_POLL_MS / 1000)} detik.`;
  } else {
    text =
      `🔧 *GoPay Merchant*\n\n` +
      `Status: belum login\n` +
      `Tekan "🔐 Login GoPay" untuk login OTP di bot ini.\n` +
      `Bisa juga impor cookie: npm run gopay:cookie -- /path/cookies.txt`;
  }
  await respond(userId, messageId, text, gopayKeyboard(), isPhoto);
}

async function startGopayLogin(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  if (role !== "owner") {
    await respond(userId, messageId, "Hanya owner yang bisa login GoPay.", menuKeyboard(role), isPhoto);
    return;
  }
  gopayLogin = { step: "phone" };
  await respond(
    userId,
    messageId,
    `🔐 *Login GoPay Merchant*\nKirim nomor HP merchant (contoh 85649689059, tanpa 08/62).\nKetik /batal untuk batal.`,
    gopayKeyboard(),
    isPhoto,
  );
}

async function finishGopayLogin(chatId, client, chosen) {
  const detail = await client.getMerchant(chosen.id);
  const qrString = detail.qrString || chosen.qrString;
  if (!qrString) throw new Error("Merchant tidak punya QRIS statis di outlet.");
  const s = client.exportSession();
  const session = {
    tokens: s.tokens,
    deviceId: s.deviceId,
    phone: s.phone,
    merchantId: chosen.id,
    staticQris: qrString,
  };
  await db.saveGopaySession(session);
  gopayLogin = null;
  await loadGopaySession();
  await sendPhotoView(
    chatId,
    `✅ Login GoPay berhasil.\nMerchant: ${chosen.id} — ${chosen.merchantName}\nQRIS statis tersimpan.\n\nDeposit reseller sekarang aktif.`,
    menuKeyboard("owner"),
  );
}

// Mengembalikan true jika input sudah dipakai untuk proses login GoPay.
async function handleGopayLoginInput(chatId, text) {
  if (!gopayLogin) return false;
  if (gopayLogin.step === "phone") {
    try {
      const deviceId = randomUUID();
      const { otpToken } = await requestOtp(text, deviceId);
      gopayLogin = { step: "otp", phone: text, otpToken, deviceId };
      await sendPhotoView(
        chatId,
        `OTP dikirim ke ${text}.\nKirim kode OTP dari SMS/WhatsApp GoPay.\nKetik /batal untuk batal.`,
        gopayKeyboard(),
      );
    } catch (err) {
      await sendPhotoView(chatId, `Gagal kirim OTP: ${errorText(err)}\nKirim ulang nomor atau ketik /batal.`, gopayKeyboard());
    }
    return true;
  }
  if (gopayLogin.step === "otp") {
    const code = text.replace(/\s+/g, "");
    if (!/^\d{4,6}$/.test(code)) {
      await tg.sendMessage(chatId, "OTP harus berupa angka. Kirim lagi kode OTP atau /batal.");
      return true;
    }
    try {
      const tokens = await verifyOtp({ otp: code, otpToken: gopayLogin.otpToken, deviceId: gopayLogin.deviceId });
      const client = new GopayClient({
        session: {
          tokens,
          deviceId: gopayLogin.deviceId,
          phone: gopayLogin.phone,
          merchantId: null,
          staticQris: null,
        },
      });
      // Simpan token segera supaya tidak perlu login ulang kalau proses berikutnya gagal.
      await db.saveGopaySession(client.exportSession()).catch((e) => log("save token gopay error", errorText(e)));
      const merchants = await client.searchMerchants();
      if (!merchants.length) throw new Error("Tidak ada merchant yang bisa diakses.");
      const preferred =
        process.env.GOPAY_MERCHANT_ID && merchants.find((m) => m.id === process.env.GOPAY_MERCHANT_ID);
      if (preferred || merchants.length === 1) {
        await finishGopayLogin(chatId, client, preferred || merchants[0]);
      } else {
        gopayLogin = { step: "merchant", session: client.exportSession(), merchants };
        const lines = merchants.map((m, i) => `${i + 1}. ${m.id} — ${m.merchantName}`).join("\n");
        await sendPhotoView(chatId, `Pilih merchant: kirim nomor urut.\n\n${lines}`, gopayKeyboard());
      }
    } catch (err) {
      await sendPhotoView(chatId, `Verifikasi gagal: ${errorText(err)}\nKirim kode OTP lagi atau /batal.`, gopayKeyboard());
    }
    return true;
  }
  if (gopayLogin.step === "merchant") {
    const idx = Number(text) - 1;
    const chosen = gopayLogin.merchants[idx];
    if (!chosen) {
      await tg.sendMessage(chatId, "Nomor tidak valid. Kirim nomor urut merchant atau /batal.");
      return true;
    }
    try {
      const client = new GopayClient({ session: gopayLogin.session });
      await finishGopayLogin(chatId, client, chosen);
    } catch (err) {
      await sendPhotoView(chatId, `Gagal menyimpan session: ${errorText(err)}`, menuKeyboard("owner"));
    }
    return true;
  }
  return false;
}

// --- Owner mengelola reseller ---

async function handleOwnerResellerCommand(chatId, text) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  if (cmd === "/addreseller") {
    const id = Number(rest[0]);
    if (!id) return tg.sendMessage(chatId, "Format: /addreseller <user_id>");
    if (id === OWNER_ID) return tg.sendMessage(chatId, "Itu user_id owner.");
    const added = await db.addReseller(id);
    return tg.sendMessage(
      chatId,
      added ? `Reseller ${id} ditambahkan. Saldo: ${rupiah(added.balance)}` : `User ${id} sudah terdaftar sebagai reseller.`,
    );
  }
  if (cmd === "/delreseller") {
    const id = Number(rest[0]);
    if (!id) return tg.sendMessage(chatId, "Format: /delreseller <user_id>");
    const removed = await db.removeReseller(id);
    return tg.sendMessage(chatId, removed ? `Reseller ${id} dihapus.` : `User ${id} bukan reseller.`);
  }
  if (cmd === "/listreseller") {
    const rows = await db.listResellers();
    if (!rows.length) return tg.sendMessage(chatId, "Belum ada reseller.");
    const lines = rows.map((r) => `• ${r.userId} — ${rupiah(r.balance)} (${r.balance})`);
    return tg.sendMessage(chatId, `Daftar reseller:\n${lines.join("\n")}`);
  }
}

async function handleUpdate(update) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    const user = await resolveUser(Number(cq.from?.id));
    await tg.answerCallbackQuery(cq.id);
    const ctx = {
      userId: chatId,
      role: user.role,
      messageId: cq.message?.message_id,
      isPhoto: Boolean(cq.message?.photo) || photoMessages.has(cq.message?.message_id),
    };
    const [cmd, arg] = String(cq.data || "").split(":");
    log("callback", cmd, user.role, chatId);

    if (cmd === "buy_wa") return handleBuyMenu(ctx);
    if (cmd === "buy_page") return handleBuyMenu(ctx, Number(arg) || 0);
    if (cmd === "buyc" && arg) return handleBuy(ctx, Number(arg));
    if (cmd === "balance") return handleBalance(ctx);
    if (cmd === "active") return handleActive(ctx);
    if (cmd === "history") return handleHistory(ctx);
    if (cmd === "deposit") return handleDepositPrompt(ctx);
    if (cmd === "gopay") return handleGopayStatus(ctx);
    if (cmd === "gopay_login") return startGopayLogin(ctx);
    if (cmd === "menu") return sendMenu(user, ctx.messageId, ctx.isPhoto);
    if (cmd === "otp" && arg) return handleOtp(ctx, Number(arg));
    if (cmd === "cancel" && arg) return handleCancel(ctx, Number(arg));
    if (cmd === "finish" && arg) return handleFinish(ctx, Number(arg));
    if (cmd === "dep" && arg) return handleDepositCheck(ctx, arg);
    return;
  }

  const msg = update.message;
  if (!msg || !msg.text) return;
  const chatId = msg.chat.id;
  const user = await resolveUser(Number(msg.from?.id));
  const text = msg.text.trim();

  if (awaitingDeposit.has(user.userId)) {
    if (text.startsWith("/")) {
      awaitingDeposit.delete(user.userId);
    } else {
      await handleDepositAmount(user, text);
      return;
    }
  }

  if (text.startsWith("/batal")) {
    awaitingDeposit.delete(user.userId);
    gopayLogin = null;
    await sendMenu(user);
    return;
  }

  if (user.role === "owner" && gopayLogin && !text.startsWith("/")) {
    const handled = await handleGopayLoginInput(chatId, text);
    if (handled) return;
  }

  if (user.role === "owner" && /^\/(addreseller|delreseller|listreseller)(\s|$)/.test(text)) {
    await handleOwnerResellerCommand(chatId, text);
    return;
  }
  if (text.startsWith("/start") || text.startsWith("/menu")) {
    await sendMenu(user);
  } else if (text.startsWith("/beli")) {
    await handleBuyMenu({ userId: chatId, role: user.role });
  } else if (text.startsWith("/saldo")) {
    await handleBalance({ userId: chatId, role: user.role });
  } else if (text.startsWith("/sms-saldo")) {
    await handleSmsBalance({ userId: chatId, role: user.role });
  } else if (text.startsWith("/aktif")) {
    await handleActive({ userId: chatId, role: user.role });
  } else if (text.startsWith("/riwayat")) {
    await handleHistory({ userId: chatId, role: user.role });
  } else if (text.startsWith("/deposit")) {
    const arg = text.replace(/^\/deposit(@\S+)?\s*/, "").trim();
    if (arg) {
      awaitingDeposit.delete(chatId);
      await handleDepositAmount({ userId: chatId, role: user.role }, arg);
    } else {
      await handleDepositPrompt({ userId: chatId, role: user.role });
    }
  } else if (text.startsWith("/gopay")) {
    await handleGopayStatus({ userId: chatId, role: user.role });
  } else if (text.startsWith("/login")) {
    await startGopayLogin({ userId: chatId, role: user.role });
  } else {
    await sendMenu(user);
  }
}

async function resumePending() {
  try {
    const rows = await db.listWaiting();
    for (const r of rows) {
      if (!watchers.has(r.orderId)) watchOrder(r.orderId, r.chatId, null, false);
    }
  } catch (err) {
    log("resume db error", errorText(err));
  }
  try {
    const orders = await sms.activeOrders();
    for (const o of orders) {
      if (o.status === "ACTIVE" && !watchers.has(o.id)) watchOrder(o.id, OWNER_ID, null, false);
    }
  } catch (err) {
    log("resume api error", errorText(err));
  }
}

async function main() {
  log(`Bot mulai. Produk WA: ${WA_PRODUCT_ID}.`);
  await db.init();
  log("Database siap.");
  const gopayReady = await loadGopaySession();
  log(`GoPay Merchant: ${gopayReady ? "siap" : "belum login (npm run gopay:login)"}`);
  await resumePending();
  depositTick().catch((e) => log("deposit tick error", errorText(e)));
  setInterval(() => {
    depositTick().catch((e) => log("deposit tick error", errorText(e)));
  }, DEPOSIT_POLL_MS);
  let offset = 0;
  for (;;) {
    let updates;
    try {
      updates = await tg.getUpdates(offset, 30);
    } catch (err) {
      log("getUpdates error", errorText(err));
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      try {
        await handleUpdate(u);
      } catch (err) {
        log("handle error", errorText(err));
      }
    }
  }
}

main();
