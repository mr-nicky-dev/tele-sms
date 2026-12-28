// Bot Telegram untuk beli nomor OTP WhatsApp Indonesia lewat SMSCode v1.
import fs from "node:fs";
import { SmscodeClient, SmscodeError } from "./lib/smscode.js";
import { TelegramClient } from "./lib/telegram.js";
import { Db } from "./lib/db.js";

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
const MENU_IMAGE_URL = process.env.MENU_IMAGE_URL || "https://files.catbox.moe/pehvp4.jpeg";

if (!TELE_TOKEN || !OWNER_ID || !NOKOS_API || !DB_NOKOS) {
  console.error("Isi TELE_TOKEN, OWNER_ID, NOKOS_API, dan DB_NOKOS di .env dulu.");
  process.exit(1);
}

const tg = new TelegramClient(TELE_TOKEN);
const sms = new SmscodeClient(NOKOS_API);
const db = new Db(DB_NOKOS);

// orderId -> { chatId, messageId, isPhoto, timer, done, lastCode }
const watchers = new Map();
// id pesan yang dikirim sebagai foto menu
const photoMessages = new Set();

const mainKeyboard = {
  inline_keyboard: [
    [{ text: "🛒 Beli OTP WhatsApp Indonesia", callback_data: "buy_wa" }],
    [
      { text: "💰 Cek Saldo", callback_data: "balance" },
      { text: "📋 Order Aktif", callback_data: "active" },
    ],
    [{ text: "🧾 Riwayat Order", callback_data: "history" }],
  ],
};

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function errorText(err) {
  if (err instanceof SmscodeError) return `${err.code}: ${err.message}`;
  return err.message || String(err);
}

async function sendPhotoView(chatId, text, markup = mainKeyboard) {
  const msg = await tg.sendPhoto(chatId, MENU_IMAGE_URL, text, markup);
  if (msg?.message_id) photoMessages.add(msg.message_id);
  return msg;
}

// Semua tampilan menu memakai foto. Jika pesan lama berupa foto, edit caption.
// Jika pesan lama berupa teks, hapus lalu kirim foto baru.
async function respond(chatId, messageId, text, markup = mainKeyboard, isPhoto = false) {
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

const SMALLCAPS = {
  a: "ᴀ", b: "ʙ", c: "ᴄ", d: "ᴅ", e: "ᴇ", f: "ғ", g: "ɢ", h: "ʜ", i: "ɪ", j: "ᴊ",
  k: "ᴋ", l: "ʟ", m: "ᴍ", n: "ɴ", o: "ᴏ", p: "ᴘ", q: "ǫ", r: "ʀ", s: "s", t: "ᴛ",
  u: "ᴜ", v: "ᴠ", w: "ᴡ", x: "x", y: "ʏ", z: "ᴢ",
};

function sc(text) {
  return String(text).replace(/[a-z]/g, (c) => SMALLCAPS[c]);
}

async function buildMenuText() {
  let saldo = "-";
  try {
    const b = await sms.getBalance();
    const n = Number(b.balance);
    saldo = `💰 Saldo: Rp${n.toLocaleString("en-US")} (${n} + 0)`;
  } catch (err) {
    log("menu balance error", errorText(err));
  }
  return [
    `*— 🤖 ${sc("elaina informations")}*`,
    `┌  ◦ ${sc("prefix")}: /`,
    `│  ◦ ${sc("version")}: 1.0`,
    `│  ◦ ${sc("total fitur")}: 5`,
    `│  ◦ ${sc("nama bot")}: Elaina Asisten`,
    `│  ◦ ${sc("saldo")}: ${saldo}`,
    `└  ◦ ${sc("type")}: Node.js (ESM)`,
    ``,
    `*LIST MENU*`,
    `🛒 ${sc("beli otp whatsapp indonesia")}`,
    `💰 ${sc("cek saldo")}`,
    `📋 ${sc("order aktif")}`,
    `🧾 ${sc("riwayat order")}`,
    ``,
    `> © Elaina Asisten - 2026`,
    `© Elaina Asisten`,
  ].join("\n");
}

async function sendMenu(chatId, text = null, messageId = null, isPhoto = false) {
  if (!text) text = await buildMenuText();
  return respond(chatId, messageId, text, mainKeyboard, isPhoto);
}

function orderButtons(orderId, hasOtp = false) {
  const rows = [];
  rows.push([{ text: "🔄 Cek OTP", callback_data: `otp:${orderId}` }]);
  if (!hasOtp) rows[0].push({ text: "❌ Cancel", callback_data: `cancel:${orderId}` });
  if (hasOtp) rows.push([{ text: "✅ Selesai", callback_data: `finish:${orderId}` }]);
  rows.push([{ text: "⬅️ Menu", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

async function handleBuy(chatId, messageId = null, isPhoto = false) {
  let msg = null;
  // Cek produk masih ada di katalog sebelum beli.
  try {
    const products = await sms.catalogProducts({
      country_id: WA_COUNTRY_ID,
      platform_id: WA_PLATFORM_ID,
      limit: 1000,
    });
    if (!products.some((p) => p.id === WA_PRODUCT_ID)) {
      await respond(
        chatId,
        messageId,
        `Produk ${WA_PRODUCT_ID} sedang tidak tersedia di katalog. Coba lagi nanti.`,
        mainKeyboard,
        isPhoto,
      );
      return;
    }
  } catch (err) {
    await respond(chatId, messageId, `Gagal cek katalog: ${errorText(err)}`, mainKeyboard, isPhoto);
    return;
  }

  let data;
  try {
    data = await sms.createOrder(WA_PRODUCT_ID, 1);
  } catch (err) {
    await respond(chatId, messageId, `Gagal beli nomor: ${errorText(err)}`, mainKeyboard, isPhoto);
    return;
  }

  const order = data.orders?.[0];
  if (!order) {
    await respond(chatId, messageId, "Order gagal dibuat.", mainKeyboard, isPhoto);
    return;
  }

  const text =
    `Nomor WhatsApp Indonesia kamu:\n+${order.phone_number}\n\n` +
    `Order ID: ${order.id}\nHarga: ${order.amount} IDR\n` +
    `Kedaluwarsa: ${order.expires_at}\nStatus: ${order.status}\n\n` +
    `Saya pantau OTP otomatis. Bisa juga tekan "Cek OTP".`;

  try {
    await db.saveOrder({
      orderId: order.id,
      chatId,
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
    msg = await respond(chatId, messageId, text, orderButtons(order.id), isPhoto);
    if (msg?.message_id) {
      orderMessageId = msg.message_id;
      orderIsPhoto = Boolean(msg.photo) || photoMessages.has(msg.message_id);
    }
  } catch (err) {
    log("send order message error", errorText(err));
    await tg.sendMessage(
      chatId,
      `Nomor dibuat (order ${order.id}), tapi gagal kirim pesan: ${errorText(err)}`,
      mainKeyboard,
    );
  }
  watchOrder(order.id, chatId, orderMessageId, orderIsPhoto);
}

function watchOrder(orderId, chatId, messageId, isPhoto = false) {
  if (watchers.has(orderId)) return;
  const state = { chatId, messageId, isPhoto, timer: null, done: false, lastCode: undefined };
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
          mainKeyboard,
          state.isPhoto,
        );
        return;
      }
      if (order.otp_code) {
        state.done = true;
        return;
      }
    } catch (err) {
      log("poll error", orderId, errorText(err));
    }
    if (!state.done) state.timer = setTimeout(tick, POLL_MS);
  };

  state.timer = setTimeout(tick, POLL_MS);
}

async function handleBalance(chatId, messageId = null, isPhoto = false) {
  try {
    const data = await sms.getBalance();
    await respond(chatId, messageId, `Saldo kamu: ${data.balance} ${data.currency}`, mainKeyboard, isPhoto);
  } catch (err) {
    await respond(chatId, messageId, `Gagal cek saldo: ${errorText(err)}`, mainKeyboard, isPhoto);
  }
}

async function handleActive(chatId, messageId = null, isPhoto = false) {
  try {
    const orders = await sms.activeOrders();
    if (!orders.length) {
      await respond(chatId, messageId, "Tidak ada order aktif.", mainKeyboard, isPhoto);
      return;
    }
    const lines = orders.map((o) => `• Order ${o.id} — ${o.status} — kedaluwarsa ${o.expires_at}`);
    await respond(chatId, messageId, `Order aktif:\n${lines.join("\n")}`, mainKeyboard, isPhoto);
  } catch (err) {
    await respond(chatId, messageId, `Gagal ambil order aktif: ${errorText(err)}`, mainKeyboard, isPhoto);
  }
}

async function handleHistory(chatId, messageId = null, isPhoto = false) {
  try {
    const rows = await db.listRecent(chatId, 10);
    if (!rows.length) {
      await respond(chatId, messageId, "Belum ada riwayat order.", mainKeyboard, isPhoto);
      return;
    }
    const lines = rows.map((r) => {
      const otp = r.otp_code ? ` | OTP ${r.otp_code}` : "";
      return `• ${r.order_id} — +${r.phone_number} — ${r.status}${otp} — ${r.amount} IDR`;
    });
    await respond(chatId, messageId, `Riwayat order terakhir:\n${lines.join("\n")}`, mainKeyboard, isPhoto);
  } catch (err) {
    await respond(chatId, messageId, `Gagal ambil riwayat: ${errorText(err)}`, mainKeyboard, isPhoto);
  }
}

async function handleOtp(chatId, messageId, isPhoto, orderId) {
  try {
    const order = await sms.getOrder(orderId);
    if (order.otp_code) {
      await respond(
        chatId,
        messageId,
        `OTP WhatsApp:\n\nNomor: +${order.phone_number}\nKode: ${order.otp_code}\nOrder ID: ${order.id}`,
        orderButtons(orderId, true),
        isPhoto,
      );
    } else {
      await respond(
        chatId,
        messageId,
        `OTP belum masuk. Status: ${order.status}. Kedaluwarsa: ${order.expires_at}`,
        orderButtons(orderId, false),
        isPhoto,
      );
    }
  } catch (err) {
    await respond(chatId, messageId, `Gagal cek OTP: ${errorText(err)}`, mainKeyboard, isPhoto);
  }
}

async function handleCancel(chatId, messageId, isPhoto, orderId) {
  try {
    await sms.cancelOrder(orderId);
    await db.updateOrder(orderId, { status: "CANCELED" }).catch((e) => log("db update error", errorText(e)));
    await respond(chatId, messageId, `Order ${orderId} dibatalkan. Saldo dikembalikan.`, mainKeyboard, isPhoto);
  } catch (err) {
    await respond(
      chatId,
      messageId,
      `Gagal cancel order ${orderId}: ${errorText(err)}`,
      orderButtons(orderId),
      isPhoto,
    );
  }
}

async function handleFinish(chatId, messageId, isPhoto, orderId) {
  try {
    await sms.finishOrder(orderId);
    await db.updateOrder(orderId, { status: "COMPLETED" }).catch((e) => log("db update error", errorText(e)));
    await respond(chatId, messageId, `Order ${orderId} ditandai selesai.`, mainKeyboard, isPhoto);
  } catch (err) {
    await respond(chatId, messageId, `Gagal finish order ${orderId}: ${errorText(err)}`, mainKeyboard, isPhoto);
  }
}

async function handleUpdate(update) {
  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message?.chat?.id;
    if (Number(cq.from?.id) !== OWNER_ID) {
      await tg.answerCallbackQuery(cq.id, "Akses ditolak");
      return;
    }
    await tg.answerCallbackQuery(cq.id);
    const messageId = cq.message?.message_id;
    const isPhoto = Boolean(cq.message?.photo) || photoMessages.has(messageId);
    const [cmd, arg] = String(cq.data || "").split(":");

    if (cmd === "buy_wa") return handleBuy(chatId, messageId, isPhoto);
    if (cmd === "balance") return handleBalance(chatId, messageId, isPhoto);
    if (cmd === "active") return handleActive(chatId, messageId, isPhoto);
    if (cmd === "history") return handleHistory(chatId, messageId, isPhoto);
    if (cmd === "menu") return sendMenu(chatId, null, messageId, isPhoto);
    if (cmd === "otp" && arg) return handleOtp(chatId, messageId, isPhoto, Number(arg));
    if (cmd === "cancel" && arg) return handleCancel(chatId, messageId, isPhoto, Number(arg));
    if (cmd === "finish" && arg) return handleFinish(chatId, messageId, isPhoto, Number(arg));
    return;
  }

  const msg = update.message;
  if (!msg || !msg.text) return;
  const chatId = msg.chat.id;
  if (Number(msg.from?.id) !== OWNER_ID) {
    await tg.sendMessage(chatId, "Akses ditolak.");
    return;
  }
  const text = msg.text.trim();
  if (text.startsWith("/start") || text.startsWith("/menu")) {
    await sendMenu(chatId);
  } else if (text.startsWith("/beli")) {
    await handleBuy(chatId);
  } else if (text.startsWith("/saldo")) {
    await handleBalance(chatId);
  } else if (text.startsWith("/aktif")) {
    await handleActive(chatId);
  } else if (text.startsWith("/riwayat")) {
    await handleHistory(chatId);
  } else {
    await sendMenu(chatId);
  }
}

async function resumeActiveOrders() {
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
  log(`Bot mulai. Produk WA: ${WA_PRODUCT_ID}`);
  await db.init();
  log("Database siap.");
  await resumeActiveOrders();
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
