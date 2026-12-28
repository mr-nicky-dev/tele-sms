// Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode v1.
// Saldo owner = saldo SMSCode. Saldo reseller = saldo deposit (Pakasir QRIS).
import fs from "node:fs";
import { SmscodeClient, SmscodeError } from "./lib/smscode.js";
import { TelegramClient } from "./lib/telegram.js";
import { Db } from "./lib/db.js";
import { PakasirClient } from "./lib/pakasir.js";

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
const WA_PRODUCT_ID = Number(process.env.WA_PRODUCT_ID || 1369211578);
const WA_COUNTRY_ID = 7;
const WA_PLATFORM_ID = 1;
const POLL_MS = Number(process.env.OTP_POLL_MS || 5000);
const DEPOSIT_POLL_MS = Number(process.env.DEPOSIT_POLL_MS || 5000);
const MENU_IMAGE_URL = process.env.MENU_IMAGE_URL || "https://files.catbox.moe/pehvp4.jpeg";
const PAKASIR_SLUG = process.env.PAKASIR_SLUG || "";
const PAKASIR_API_KEY = process.env.PAKASIR_API_KEY || "";
const DEPOSIT_MIN = 1000;
const DEPOSIT_MAX = 10000000;

if (!TELE_TOKEN || !OWNER_ID || !NOKOS_API || !DB_NOKOS) {
  console.error("Isi TELE_TOKEN, OWNER_ID, NOKOS_API, dan DB_NOKOS di .env dulu.");
  process.exit(1);
}

const tg = new TelegramClient(TELE_TOKEN);
const sms = new SmscodeClient(NOKOS_API);
const db = new Db(DB_NOKOS);
const pakasir = PAKASIR_SLUG && PAKASIR_API_KEY ? new PakasirClient({ slug: PAKASIR_SLUG, apiKey: PAKASIR_API_KEY }) : null;

// orderId -> { chatId, messageId, isPhoto, timer, done, lastCode }
const watchers = new Map();
// txnId -> { timer, done }
const depositWatchers = new Map();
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
    [{ text: "🛒 Beli OTP WhatsApp Indonesia", callback_data: "buy_wa" }],
    [
      { text: "💰 Cek Saldo", callback_data: "balance" },
      { text: "📋 Order Aktif", callback_data: "active" },
    ],
  ];
  if (role === "reseller") rows.push([{ text: "💳 Deposit", callback_data: "deposit" }]);
  rows.push([{ text: "🧾 Riwayat Order", callback_data: "history" }]);
  return { inline_keyboard: rows };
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
  if (u) return { userId, role: "reseller", balance: u.balance };
  return null;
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
  let saldo = "-";
  if (user.role === "owner") {
    try {
      const b = await sms.getBalance();
      const n = Number(b.balance);
      saldo = `💰 Saldo Owner (SMSCode): ${rupiah(n)} (${n} + 0)`;
    } catch (err) {
      log("menu balance error", errorText(err));
    }
  } else {
    const fresh = await db.getUser(user.userId).catch(() => null);
    const n = Number(fresh ? fresh.balance : user.balance ?? 0);
    saldo = `💰 Saldo Reseller: ${rupiah(n)} (${n} + 0)`;
  }
  return [
    `*— 🤖 ${sc("informations")}*`,
    `┌  ◦ ${sc("prefix")}: /`,
    `│  ◦ ${sc("version")}: 1.0`,
    `│  ◦ ${sc("total fitur")}: ${user.role === "reseller" ? 6 : 5}`,
    `│  ◦ ${sc("saldo")}: ${saldo}`,
    `└  ◦ ${sc("type")}: Node.js (ESM)`,
    ``,
    `*LIST MENU*`,
    `🛒 ${sc("beli otp whatsapp indonesia")}`,
    `💰 ${sc("cek saldo")}`,
    `📋 ${sc("order aktif")}`,
    ...(user.role === "reseller" ? [`💳 ${sc("deposit")}`] : []),
    `🧾 ${sc("riwayat order")}`,
    ``,
    `> © 2026`,
  ].join("\n");
}

async function sendMenu(user, messageId = null, isPhoto = false) {
  const text = await buildMenuText(user);
  return respond(user.userId, messageId, text, menuKeyboard(user.role), isPhoto);
}

async function handleBuy(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  let price = null;

  // Cek produk masih ada di katalog sebelum beli.
  try {
    const products = await sms.catalogProducts({
      country_id: WA_COUNTRY_ID,
      platform_id: WA_PLATFORM_ID,
      limit: 1000,
    });
    const product = products.find((p) => p.id === WA_PRODUCT_ID);
    if (!product) {
      await respond(userId, messageId, `Produk ${WA_PRODUCT_ID} sedang tidak tersedia di katalog. Coba lagi nanti.`, kb, isPhoto);
      return;
    }
    price = Number(product.price);
  } catch (err) {
    await respond(userId, messageId, `Gagal cek katalog: ${errorText(err)}`, kb, isPhoto);
    return;
  }

  // Reseller: potong saldo reseller dulu.
  if (role === "reseller") {
    const sisa = await db.reserveBalance(userId, price).catch((e) => {
      log("reserve error", errorText(e));
      return null;
    });
    if (sisa === null) {
      const u = await db.getUser(userId).catch(() => null);
      const saldo = u ? Number(u.balance) : 0;
      await respond(
        userId,
        messageId,
        `Saldo reseller tidak cukup.\nHarga: ${rupiah(price)}\nSaldo: ${rupiah(saldo)}\n\nTekan 💳 Deposit untuk isi saldo.`,
        kb,
        isPhoto,
      );
      return;
    }
  }

  let data;
  try {
    data = await sms.createOrder(WA_PRODUCT_ID, 1);
  } catch (err) {
    if (role === "reseller" && price !== null) {
      await db.adjustBalance(userId, price).catch((e) => log("refund error", errorText(e)));
    }
    await respond(userId, messageId, `Gagal beli nomor: ${errorText(err)}`, kb, isPhoto);
    return;
  }

  const order = data.orders?.[0];
  if (!order) {
    if (role === "reseller" && price !== null) {
      await db.adjustBalance(userId, price).catch((e) => log("refund error", errorText(e)));
    }
    await respond(userId, messageId, "Order gagal dibuat.", kb, isPhoto);
    return;
  }

  // Sesuaikan saldo reseller jika harga aktual beda dengan harga katalog.
  if (role === "reseller" && price !== null) {
    const diff = price - Number(order.amount);
    if (diff !== 0) {
      await db.adjustBalance(userId, diff).catch((e) => log("adjust error", errorText(e)));
    }
  }

  const text =
    `Nomor WhatsApp Indonesia kamu:\n+${order.phone_number}\n\n` +
    `Order ID: ${order.id}\nHarga: ${order.amount} IDR\n` +
    `Kedaluwarsa: ${order.expires_at}\nStatus: ${order.status}\n\n` +
    `Saya pantau OTP otomatis. Bisa juga tekan "Cek OTP".`;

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
    try {
      const data = await sms.getBalance();
      await respond(userId, messageId, `Saldo Owner (SMSCode): ${rupiah(data.balance)} (${data.balance} IDR)`, kb, isPhoto);
    } catch (err) {
      await respond(userId, messageId, `Gagal cek saldo: ${errorText(err)}`, kb, isPhoto);
    }
    return;
  }
  const u = await db.getUser(userId).catch(() => null);
  const n = Number(u ? u.balance : 0);
  await respond(
    userId,
    messageId,
    `Saldo Reseller: ${rupiah(n)} (${n} + 0)\n\nTekan 💳 Deposit untuk menambah saldo.`,
    kb,
    isPhoto,
  );
}

async function handleActive(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  try {
    const orders = await sms.activeOrders();
    let list = orders;
    if (role === "reseller") {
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

async function handleCancel(ctx, orderId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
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

// --- Deposit saldo reseller (Pakasir QRIS) ---

function depositButtons(txnId) {
  return {
    inline_keyboard: [
      [{ text: "💳 Bayar QRIS", url: pakasir.paymentLink(txnId) }],
      [{ text: "🔄 Cek Status", callback_data: `dep:${txnId}` }],
      [{ text: "⬅️ Menu", callback_data: "menu" }],
    ],
  };
}

async function handleDepositPrompt(ctx) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  if (role !== "reseller") {
    await respond(userId, messageId, "Deposit hanya untuk reseller.\nSaldo owner berasal dari SMSCode.", kb, isPhoto);
    return;
  }
  if (!pakasir) {
    await respond(
      userId,
      messageId,
      "Deposit belum aktif.\nOwner perlu mengisi PAKASIR_SLUG dan PAKASIR_API_KEY di .env.",
      kb,
      isPhoto,
    );
    return;
  }
  awaitingDeposit.add(userId);
  await respond(
    userId,
    messageId,
    `💳 *Deposit Saldo*\nKirim nominal deposit dalam angka, contoh: 25000\nMinimal ${rupiah(DEPOSIT_MIN)}, maksimal ${rupiah(DEPOSIT_MAX)}.\nKetik /batal untuk batal.`,
    kb,
    isPhoto,
  );
}

async function handleDepositAmount(user, amountText) {
  const chatId = user.userId;
  const kb = menuKeyboard("reseller");
  const amount = Number(String(amountText).replace(/[^0-9]/g, ""));
  if (!Number.isInteger(amount) || amount < DEPOSIT_MIN || amount > DEPOSIT_MAX) {
    await sendPhotoView(
      chatId,
      `Nominal tidak valid. Kirim angka ${rupiah(DEPOSIT_MIN)} – ${rupiah(DEPOSIT_MAX)}.`,
      kb,
    );
    return;
  }
  awaitingDeposit.delete(chatId);

  let tx;
  try {
    const orderId = `DEP-${chatId}-${Date.now()}`;
    tx = await pakasir.createQris(orderId, amount);
    await db.createDeposit({
      userId: chatId,
      txnId: tx.txn_id,
      orderId: tx.order_id || orderId,
      amount: tx.amount ?? amount,
      totalPayment: tx.total_payment ?? null,
      qrString: tx.qr_string ?? null,
      expiredAt: tx.expired_at ?? null,
    });
    const text =
      `💳 *Deposit Saldo*\n\n` +
      `Nominal: ${rupiah(tx.amount ?? amount)}\n` +
      `Total bayar: ${rupiah(tx.total_payment ?? amount)}\n` +
      `Order: ${tx.order_id || orderId}\n` +
      `Kedaluwarsa: ${tx.expired_at ?? "-"}\n\n` +
      `Tekan "Bayar QRIS" lalu selesaikan pembayaran.\nSaldo masuk otomatis setelah pembayaran diterima.`;
    const msg = await sendPhotoView(chatId, text, depositButtons(tx.txn_id));
    watchDeposit(tx.txn_id);
    return msg;
  } catch (err) {
    await sendPhotoView(chatId, `Gagal buat transaksi deposit: ${errorText(err)}`, kb);
  }
}

async function finishDeposit(txnId, detail) {
  const dep = await db.getDeposit(txnId).catch(() => null);
  if (!dep) return null;
  if (detail && (detail.order_id !== dep.order_id || Number(detail.amount) !== Number(dep.amount))) {
    log("deposit mismatch", txnId, detail.order_id, dep.order_id, detail.amount, dep.amount);
    return null;
  }
  const res = await db.completeDeposit(txnId).catch((e) => {
    log("completeDeposit error", errorText(e));
    return null;
  });
  if (!res) return null;
  const text =
    `✅ *Deposit berhasil!*\n\n` +
    `Nominal masuk: ${rupiah(res.amount)}\n` +
    `Saldo reseller kamu: ${rupiah(res.balance)} (${res.balance} + 0)`;
  try {
    await sendPhotoView(res.userId, text, menuKeyboard("reseller"));
  } catch (err) {
    log("deposit notify error", errorText(err));
  }
  return res;
}

function watchDeposit(txnId) {
  if (depositWatchers.has(txnId)) return;
  const state = { timer: null, done: false };
  depositWatchers.set(txnId, state);

  const tick = async () => {
    if (state.done) return;
    try {
      const detail = await pakasir.getStatus(txnId);
      if (detail.status === "completed") {
        state.done = true;
        clearTimeout(state.timer);
        await finishDeposit(txnId, detail);
        return;
      }
      if (detail.status === "canceled") {
        state.done = true;
        clearTimeout(state.timer);
        await db.cancelDeposit(txnId).catch(() => {});
        return;
      }
      const dep = await db.getDeposit(txnId).catch(() => null);
      if (dep?.expired_at && Date.now() > new Date(dep.expired_at).getTime() + 10 * 60 * 1000) {
        state.done = true;
        clearTimeout(state.timer);
        return;
      }
    } catch (err) {
      log("deposit poll error", txnId, errorText(err));
    }
    if (!state.done) state.timer = setTimeout(tick, DEPOSIT_POLL_MS);
  };

  state.timer = setTimeout(tick, DEPOSIT_POLL_MS);
}

async function handleDepositCheck(ctx, txnId) {
  const { userId, role, messageId, isPhoto } = ctx;
  const kb = menuKeyboard(role);
  if (!pakasir) {
    await respond(userId, messageId, "Deposit belum aktif.", kb, isPhoto);
    return;
  }
  try {
    const dep = await db.getDeposit(txnId);
    if (!dep) {
      await respond(userId, messageId, "Transaksi deposit tidak ditemukan.", kb, isPhoto);
      return;
    }
    if (dep.status === "completed") {
      await respond(userId, messageId, "✅ Deposit ini sudah lunas. Saldo sudah masuk.", kb, isPhoto);
      return;
    }
    const detail = await pakasir.getStatus(txnId);
    if (detail.status === "completed") {
      const res = await finishDeposit(txnId, detail);
      await respond(
        userId,
        messageId,
        res
          ? `✅ Deposit berhasil.\nNominal: ${rupiah(res.amount)}\nSaldo: ${rupiah(res.balance)}`
          : "Pembayaran terdeteksi, tapi data tidak cocok. Hubungi owner.",
        kb,
        isPhoto,
      );
      return;
    }
    await respond(
      userId,
      messageId,
      `Status deposit: ${detail.status || "pending"}\nNominal: ${rupiah(dep.amount)}`,
      depositButtons(txnId),
      isPhoto,
    );
  } catch (err) {
    await respond(userId, messageId, `Gagal cek status deposit: ${errorText(err)}`, kb, isPhoto);
  }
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
    if (!user) {
      await tg.answerCallbackQuery(cq.id, "Akses ditolak");
      return;
    }
    await tg.answerCallbackQuery(cq.id);
    const ctx = {
      userId: chatId,
      role: user.role,
      messageId: cq.message?.message_id,
      isPhoto: Boolean(cq.message?.photo) || photoMessages.has(cq.message?.message_id),
    };
    const [cmd, arg] = String(cq.data || "").split(":");

    if (cmd === "buy_wa") return handleBuy(ctx);
    if (cmd === "balance") return handleBalance(ctx);
    if (cmd === "active") return handleActive(ctx);
    if (cmd === "history") return handleHistory(ctx);
    if (cmd === "deposit") return handleDepositPrompt(ctx);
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
  if (!user) {
    await tg.sendMessage(chatId, "Akses ditolak. Minta owner menambahkan kamu sebagai reseller.");
    return;
  }
  const text = msg.text.trim();

  if (awaitingDeposit.has(user.userId) && user.role === "reseller") {
    if (text.startsWith("/")) {
      awaitingDeposit.delete(user.userId);
    } else {
      await handleDepositAmount(user, text);
      return;
    }
  }

  if (user.role === "owner" && /^\/(addreseller|delreseller|listreseller)(\s|$)/.test(text)) {
    await handleOwnerResellerCommand(chatId, text);
    return;
  }
  if (text.startsWith("/start") || text.startsWith("/menu")) {
    await sendMenu(user);
  } else if (text.startsWith("/beli")) {
    await handleBuy({ userId: chatId, role: user.role });
  } else if (text.startsWith("/saldo")) {
    await handleBalance({ userId: chatId, role: user.role });
  } else if (text.startsWith("/aktif")) {
    await handleActive({ userId: chatId, role: user.role });
  } else if (text.startsWith("/riwayat")) {
    await handleHistory({ userId: chatId, role: user.role });
  } else if (text.startsWith("/deposit")) {
    await handleDepositPrompt({ userId: chatId, role: user.role });
  } else if (text.startsWith("/batal")) {
    awaitingDeposit.delete(user.userId);
    await sendMenu(user);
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
  if (pakasir) {
    try {
      const deps = await db.listPendingDeposits();
      for (const d of deps) watchDeposit(d.txn_id);
    } catch (err) {
      log("resume deposit error", errorText(err));
    }
  }
}

async function main() {
  log(`Bot mulai. Produk WA: ${WA_PRODUCT_ID}. Pakasir: ${pakasir ? "aktif" : "belum diisi"}`);
  await db.init();
  log("Database siap.");
  await resumePending();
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
