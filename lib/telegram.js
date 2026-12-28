// Client tipis Telegram Bot API. Tanpa dependensi.
const BASE_URL = "https://api.telegram.org";

export class TelegramClient {
  constructor(token) {
    this.token = token;
  }

  async call(method, body) {
    const res = await fetch(`${BASE_URL}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    const json = await res.json();
    if (!json.ok) {
      throw new Error(`Telegram ${method}: ${json.description || res.status}`);
    }
    return json.result;
  }

  sendMessage(chatId, text, replyMarkup) {
    return this.call("sendMessage", {
      chat_id: chatId,
      text,
      parse_mode: "Markdown",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  sendPhoto(chatId, photo, caption, replyMarkup) {
    return this.call("sendPhoto", {
      chat_id: chatId,
      photo,
      ...(caption ? { caption, parse_mode: "Markdown" } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  async sendPhotoBuffer(chatId, buffer, caption, replyMarkup, filename = "qr.png") {
    const form = new FormData();
    form.append("chat_id", String(chatId));
    if (caption) {
      form.append("caption", caption);
      form.append("parse_mode", "Markdown");
    }
    if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
    form.append("photo", new Blob([buffer], { type: "image/png" }), filename);
    const res = await fetch(`${BASE_URL}/bot${this.token}/sendPhoto`, { method: "POST", body: form });
    const json = await res.json();
    if (!json.ok) throw new Error(`Telegram sendPhoto: ${json.description || res.status}`);
    return json.result;
  }

  editMessageText(chatId, messageId, text, replyMarkup) {
    return this.call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "Markdown",
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  editMessageCaption(chatId, messageId, caption, replyMarkup) {
    return this.call("editMessageCaption", {
      chat_id: chatId,
      message_id: messageId,
      ...(caption ? { caption, parse_mode: "Markdown" } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }

  answerCallbackQuery(id, text) {
    return this.call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) });
  }

  getUpdates(offset, timeoutSec = 30) {
    return this.call("getUpdates", {
      offset,
      timeout: timeoutSec,
      allowed_updates: ["message", "callback_query"],
    });
  }
}
