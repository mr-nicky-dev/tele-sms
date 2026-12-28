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

if (!TELE_TOKEN || !OWNER_ID || !NOKOS_API || !DB_NOKOS) {
  console.error("Isi TELE_TOKEN, OWNER_ID, NOKOS_API, dan DB_NOKOS di .env dulu.");
  process.exit(1);
}

const tg = new TelegramClient(TELE_TOKEN);
const sms = new SmscodeClient(NOKOS_API);
const db = new Db(DB_NOKOS);

// orderId -> { chatId, messageId, timer, active }
const watchers = new Map();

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

async function sendMenu(chatId, text = "Pilih menu:") {
  return tg.sendMessage(chatId, text, mainKeyboard);
}

function orderButtons(orderId, hasOtp = false) {
  const rows = [];
  rows.push([{ text: hasOtp ? "🔄 Cek OTP" : "🔄 Cek OTP", callback_data: `otp:${orderId}` }]);
  if (!hasOtp) rows[0].push({ text: "❌ Cancel", callback_data: `cancel:${orderId}` });
  if (hasOtp) rows.push([{ text: "✅ Selesai", callback_data: `finish:${orderId}` }]);
  rows.push([{ text: "⬅️ Menu", callback_data: "menu" }]);
  return { inline_keyboard: rows };
}

async function handleBuy(chatId) {
  // Cek produk masih ada di katalog sebelum beli.
  try {
    const products = await sms.catalogProducts({
      country_id: WA_COUNTRY_ID,
      platform_id: WA_PLATFORM_ID,
      limit: 1000,
    });
    if (!products.some((p) => p.id === WA_PRODUCT_ID)) {
      await tg.sendMessage(
        chatId,
        `Produk ${WA_PRODUCT_ID} sedang tidak tersedia di katalog. Coba lagi nanti.`,
        mainKeyboard,
      );
      return;
    }
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal cek katalog: ${errorText(err)}`, mainKeyboard);
    return;
  }

  let data;
  try {
    data = await sms.createOrder(WA_PRODUCT_ID, 1);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal beli nomor: ${errorText(err)}`, mainKeyboard);
    return;
  }

  const order = data.orders?.[0];
  if (!order) {
    await tg.sendMessage(chatId, "Order gagal dibuat.", mainKeyboard);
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

  try {
    const msg = await tg.sendMessage(chatId, text, orderButtons(order.id));
    watchOrder(order.id, chatId, msg.message_id);
  } catch (err) {
    await tg.sendMessage(chatId, `Nomor dibuat (order ${order.id}), tapi gagal kirim pesan: ${errorText(err)}`, mainKeyboard);
  }
}

function watchOrder(orderId, chatId, messageId) {
  if (watchers.has(orderId)) return;
  const state = { chatId, messageId, timer: null, done: false };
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
        await tg.sendMessage(
          chatId,
          `OTP WhatsApp masuk!\n\nNomor: +${order.phone_number}\nKode: ${order.otp_code}\nOrder ID: ${order.id}`,
          orderButtons(orderId, true),
        );
        return;
      }
      if (["CANCELED", "COMPLETED", "EXPIRED"].includes(order.status)) {
        state.done = true;
        clearTimeout(state.timer);
        await tg.sendMessage(
          chatId,
          `Order ${order.id} berstatus ${order.status}.` +
            (order.status === "CANCELED" ? "\nSaldo dikembalikan penuh." : ""),
          mainKeyboard,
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

async function handleBalance(chatId) {
  try {
    const data = await sms.getBalance();
    await tg.sendMessage(chatId, `Saldo kamu: ${data.balance} ${data.currency}`, mainKeyboard);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal cek saldo: ${errorText(err)}`, mainKeyboard);
  }
}

async function handleActive(chatId) {
  try {
    const orders = await sms.activeOrders();
    if (!orders.length) {
      await tg.sendMessage(chatId, "Tidak ada order aktif.", mainKeyboard);
      return;
    }
    const lines = orders.map((o) => `• Order ${o.id} — ${o.status} — kedaluwarsa ${o.expires_at}`);
    await tg.sendMessage(chatId, `Order aktif:\n${lines.join("\n")}`, mainKeyboard);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal ambil order aktif: ${errorText(err)}`, mainKeyboard);
  }
}

async function handleHistory(chatId) {
  try {
    const rows = await db.listRecent(chatId, 10);
    if (!rows.length) {
      await tg.sendMessage(chatId, "Belum ada riwayat order.", mainKeyboard);
      return;
    }
    const lines = rows.map((r) => {
      const otp = r.otp_code ? ` | OTP ${r.otp_code}` : "";
      return `• ${r.order_id} — +${r.phone_number} — ${r.status}${otp} — ${r.amount} IDR`;
    });
    await tg.sendMessage(chatId, `Riwayat order terakhir:\n${lines.join("\n")}`, mainKeyboard);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal ambil riwayat: ${errorText(err)}`, mainKeyboard);
  }
}

async function handleOtp(chatId, orderId) {
  try {
    const order = await sms.getOrder(orderId);
    if (order.otp_code) {
      await tg.sendMessage(
        chatId,
        `OTP WhatsApp:\n\nNomor: +${order.phone_number}\nKode: ${order.otp_code}\nOrder ID: ${order.id}`,
        orderButtons(orderId, true),
      );
    } else {
      await tg.sendMessage(
        chatId,
        `OTP belum masuk. Status: ${order.status}. Kedaluwarsa: ${order.expires_at}`,
        orderButtons(orderId, false),
      );
    }
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal cek OTP: ${errorText(err)}`, mainKeyboard);
  }
}

async function handleCancel(chatId, orderId) {
  try {
    await sms.cancelOrder(orderId);
    await db.updateOrder(orderId, { status: "CANCELED" }).catch((e) => log("db update error", errorText(e)));
    await tg.sendMessage(chatId, `Order ${orderId} dibatalkan. Saldo dikembalikan.`, mainKeyboard);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal cancel order ${orderId}: ${errorText(err)}`, orderButtons(orderId));
  }
}

async function handleFinish(chatId, orderId) {
  try {
    await sms.finishOrder(orderId);
    await db.updateOrder(orderId, { status: "COMPLETED" }).catch((e) => log("db update error", errorText(e)));
    await tg.sendMessage(chatId, `Order ${orderId} ditandai selesai.`, mainKeyboard);
  } catch (err) {
    await tg.sendMessage(chatId, `Gagal finish order ${orderId}: ${errorText(err)}`, mainKeyboard);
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
    const [cmd, arg] = String(cq.data || "").split(":");

    if (cmd === "buy_wa") return handleBuy(chatId);
    if (cmd === "balance") return handleBalance(chatId);
    if (cmd === "active") return handleActive(chatId);
    if (cmd === "history") return handleHistory(chatId);
    if (cmd === "menu") return sendMenu(chatId);
    if (cmd === "otp" && arg) return handleOtp(chatId, Number(arg));
    if (cmd === "cancel" && arg) return handleCancel(chatId, Number(arg));
    if (cmd === "finish" && arg) return handleFinish(chatId, Number(arg));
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
    await sendMenu(chatId, "Bot OTP WhatsApp Indonesia.\nPilih menu:");
  } else if (text.startsWith("/beli")) {
    await handleBuy(chatId);
  } else if (text.startsWith("/saldo")) {
    await handleBalance(chatId);
  } else if (text.startsWith("/aktif")) {
    await handleActive(chatId);
  } else if (text.startsWith("/riwayat")) {
    await handleHistory(chatId);
  } else {
    await sendMenu(chatId, "Pakai tombol di bawah ini:");
  }
}

async function resumeActiveOrders() {
  try {
    const rows = await db.listWaiting();
    for (const r of rows) {
      if (!watchers.has(r.orderId)) watchOrder(r.orderId, r.chatId, null);
    }
  } catch (err) {
    log("resume db error", errorText(err));
  }
  try {
    const orders = await sms.activeOrders();
    for (const o of orders) {
      if (o.status === "ACTIVE" && !watchers.has(o.id)) watchOrder(o.id, OWNER_ID, null);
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
