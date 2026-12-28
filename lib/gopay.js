// Sistem sendiri untuk GoPay Merchant (GoFood Merchant) QRIS:
// login OTP, ambil merchant + QRIS statis, baca feed transaksi, dan ubah
// QRIS statis menjadi QRIS dinamis dengan nominal unik.
import { randomUUID } from "node:crypto";

const GOBIZ = "https://api.gobiz.co.id";
const GOJEK = "https://api.gojekapi.com";
const CLIENT_ID = "go-biz-web-new";
const APP_ID = "go-biz-web-dashboard";
const APP_VERSION = "platform-v3.109.0-d4b20f12";

const BASE_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Authentication-Type": "go-id",
  "X-PhoneMake": "Web",
  "X-PhoneModel": "Node.js Client",
  "x-DeviceOS": "Web",
  "X-User-Locale": "id",
  "Gojek-Country-Code": "ID",
  "Gojek-Timezone": "Asia/Jakarta",
  "X-Platform": "Web",
  "X-User-Type": "merchant",
  "x-appId": APP_ID,
  "X-AppVersion": APP_VERSION,
};

const MERCHANT_SOURCE = [
  "id",
  "merchant_name",
  "outlet_name",
  "outlet_city",
  "phone",
  "email",
  "business_type",
  "merchant_type",
  "service_area",
  "pops.pops_id",
  "pops.pop_id",
  "pops.name",
  "pops.gopay",
];

// --- QRIS (EMVCo TLV) ---

export function crc16ccitt(text) {
  const bytes = new TextEncoder().encode(text);
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function parseTlv(payload) {
  const map = new Map();
  let i = 0;
  while (i < payload.length) {
    if (i + 4 > payload.length) throw new Error("QRIS tidak valid");
    const tag = payload.slice(i, i + 2);
    const len = Number(payload.slice(i + 2, i + 4));
    if (!Number.isInteger(len) || i + 4 + len > payload.length) throw new Error("QRIS tidak valid");
    map.set(tag, payload.slice(i + 4, i + 4 + len));
    i += 4 + len;
  }
  return map;
}

function encodeTlv(tag, value) {
  const len = new TextEncoder().encode(value).length;
  if (len > 99) throw new Error(`QRIS tag ${tag} terlalu panjang`);
  return `${tag}${String(len).padStart(2, "0")}${value}`;
}

export function isValidQris(payload) {
  if (typeof payload !== "string" || payload.length < 8) return false;
  const body = payload.slice(0, -4);
  const crc = payload.slice(-4).toUpperCase();
  return crc16ccitt(body) === crc;
}

// Ubah QRIS statis menjadi QRIS dinamis dengan nominal tertentu.
export function dynamicQris(staticPayload, amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error("Nominal QRIS harus bilangan bulat positif");
  if (!isValidQris(staticPayload)) throw new Error("Checksum QRIS statis tidak valid");
  const map = parseTlv(staticPayload);
  if (!map.has("00")) throw new Error("Payload bukan QRIS (tag 00 tidak ada)");
  map.set("01", "12"); // point of initiation: dynamic
  map.set("54", String(amount)); // transaction amount
  map.delete("63");
  const body =
    [...map.keys()]
      .sort((a, b) => Number(a) - Number(b))
      .map((tag) => encodeTlv(tag, map.get(tag)))
      .join("") + "6304";
  return body + crc16ccitt(body);
}

// --- Phone ---

export function parsePhone(input) {
  let digits = String(input || "").replace(/\D+/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("62")) digits = digits.slice(2);
  digits = digits.replace(/^0+/, "");
  if (!digits.startsWith("8") || digits.length < 9 || digits.length > 13) {
    throw new Error("Nomor HP tidak valid (contoh: 08123456789)");
  }
  return digits;
}

async function httpJson(url, { method = "GET", headers = {}, body, timeoutMs = 20000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      ...headers,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    // ignore
  }
  return { status: res.status, json };
}

function errorOf(json, status) {
  const first = json?.errors?.[0];
  const msg = first?.message || first?.message_title || first?.code || json?.error_description || json?.message;
  return new Error(`GoPay API ${status}${msg ? `: ${msg}` : ""}`);
}

function tokenSet(json) {
  if (!json?.access_token) throw new Error("Respons token tidak berisi access_token");
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 1800;
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token || "",
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export async function requestOtp(phone, deviceId) {
  const subscriber = parsePhone(phone);
  const { status, json } = await httpJson(`${GOBIZ}/goid/login/request`, {
    method: "POST",
    headers: {
      ...BASE_HEADERS,
      "Accept-Language": "id",
      Authorization: "Bearer",
      "x-uniqueid": deviceId || randomUUID(),
    },
    // GoFood meminta nomor tanpa awalan 0/62 (contoh: 85649689059).
    body: { client_id: CLIENT_ID, phone_number: subscriber, country_code: "62" },
  });
  if (status < 200 || status >= 300 || json?.success === false) throw errorOf(json, status);
  const data = json?.data || {};
  const otpToken = data.otp_token || data.token;
  if (!otpToken) throw new Error("otp_token tidak ada di respons");
  return { otpToken };
}

export async function verifyOtp({ otp, otpToken, deviceId }) {
  const { status, json } = await httpJson(`${GOBIZ}/goid/token`, {
    method: "POST",
    headers: { ...BASE_HEADERS, Authorization: "Bearer", "x-uniqueid": deviceId || randomUUID() },
    body: { client_id: CLIENT_ID, data: { otp, otp_token: otpToken }, grant_type: "otp" },
  });
  if (status < 200 || status >= 300) throw errorOf(json, status);
  return tokenSet(json);
}

// --- Client dengan session ---

export class GopayClient {
  constructor({ session, onSessionUpdate } = {}) {
    this.session = session || { tokens: null, deviceId: randomUUID(), merchantId: null, staticQris: null, phone: null };
    this.onSessionUpdate = onSessionUpdate || null;
  }

  get merchantId() {
    return this.session.merchantId;
  }

  get staticQris() {
    return this.session.staticQris;
  }

  exportSession() {
    return JSON.parse(JSON.stringify(this.session));
  }

  async save() {
    if (this.onSessionUpdate) await this.onSessionUpdate(this.exportSession());
  }

  headers(extra = {}) {
    return {
      ...BASE_HEADERS,
      "x-uniqueid": this.session.deviceId,
      Authorization: `Bearer ${this.session.tokens?.accessToken || ""}`,
      ...extra,
    };
  }

  async refresh() {
    const rt = this.session.tokens?.refreshToken;
    if (!rt) throw new Error("Refresh token tidak ada, login ulang diperlukan");
    const { status, json } = await httpJson(`${GOBIZ}/goid/token`, {
      method: "POST",
      headers: { ...BASE_HEADERS, Authorization: "Bearer", "x-uniqueid": this.session.deviceId },
      body: { client_id: CLIENT_ID, data: { refresh_token: rt }, grant_type: "refresh_token" },
    });
    if (status < 200 || status >= 300) throw errorOf(json, status);
    const tokens = tokenSet(json);
    this.session.tokens = { ...tokens, refreshToken: tokens.refreshToken || rt };
    await this.save();
    return this.session.tokens;
  }

  async ensureToken() {
    const t = this.session.tokens;
    if (!t?.accessToken) throw new Error("Belum login GoPay Merchant");
    if (t.expiresAt && Date.now() > t.expiresAt - 60000) {
      try {
        await this.refresh();
      } catch {
        // biarkan request berikutnya mencoba dan memicu retry 401
      }
    }
  }

  async request(base, method, path, { query, body } = {}) {
    const url = new URL(path, base);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
      }
    }
    await this.ensureToken();
    let { status, json } = await httpJson(url.toString(), {
      method,
      headers: this.headers(),
      body,
    });
    if (status === 401) {
      await this.refresh();
      ({ status, json } = await httpJson(url.toString(), { method, headers: this.headers(), body }));
    }
    if (status < 200 || status >= 300) throw errorOf(json, status);
    return json;
  }

  async searchMerchants(size = 200) {
    const raw = await this.request(GOBIZ, "POST", "/v1/merchants/search", {
      body: { from: 0, size, _source: MERCHANT_SOURCE },
    });
    return (raw.hits || []).map((hit) => {
      const outlets = (hit.pops || []).map((pop) => ({
        popId: pop.pop_id || "",
        name: pop.name,
        qrString: pop.gopay?.aspi_qr_string || null,
      }));
      const outlet = outlets.find((o) => o.qrString);
      return {
        id: hit.id,
        merchantName: hit.merchant_name || "",
        outletName: hit.outlet_name,
        outlets,
        qrString: outlet?.qrString || null,
      };
    });
  }

  async getMerchant(merchantId) {
    const raw = await this.request(GOBIZ, "GET", `/v1/merchants/${encodeURIComponent(merchantId)}`);
    const outlets = (raw.pops || []).map((pop) => ({
      popId: pop.pop_id || "",
      name: pop.name,
      qrString: pop.gopay?.aspi_qr_string || null,
    }));
    const outlet = outlets.find((o) => o.qrString);
    return {
      id: raw.id,
      merchantName: raw.merchant_name || "",
      outlets,
      qrString: outlet?.qrString || null,
    };
  }

  async listTransactions({ from = 0, size = 100, startTime, endTime, statuses = ["settlement", "capture"], paymentTypes = ["qris", "gopay"] }) {
    const raw = await this.request(GOJEK, "GET", "/merchant-analytics/v2/merchants/transactions", {
      query: {
        from,
        size: Math.min(size, 100),
        start_time: new Date(startTime).toISOString(),
        end_time: new Date(endTime).toISOString(),
        merchant_ids: this.session.merchantId,
        statuses: statuses.join(","),
        payment_types: paymentTypes.join(","),
      },
    });
    return (raw.transactions || []).map((t) => ({
      id: t.id,
      status: t.transaction_status,
      paymentType: t.payment_type,
      // Feed memakai satuan sen; ubah ke rupiah utuh.
      grossAmount: typeof t.gross_amount === "number" ? t.gross_amount / 100 : 0,
      transactionTime: t.transaction_time,
      settlementTime: t.settlement_time,
    }));
  }
}
