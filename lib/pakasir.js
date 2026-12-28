// Client tipis Pakasir API v2 (QRIS) untuk deposit saldo reseller.
const BASE_URL = "https://app.pakasir.com";

export class PakasirClient {
  constructor({ slug, apiKey, baseUrl = BASE_URL }) {
    this.slug = slug;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
  }

  async call(method, path, body) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "X-Api-Key": this.apiKey,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = {};
    try {
      json = await res.json();
    } catch {
      // biarkan json kosong
    }
    if (!res.ok) {
      const msg = json.message || json.error || `HTTP ${res.status}`;
      throw new Error(`Pakasir: ${msg}`);
    }
    return json;
  }

  createQris(orderId, amount) {
    const slug = encodeURIComponent(this.slug);
    const oid = encodeURIComponent(orderId);
    return this.call("POST", `/api/v2/create-transaction/${slug}/${oid}`, { method: "qris", amount });
  }

  getStatus(txnId) {
    const slug = encodeURIComponent(this.slug);
    const id = encodeURIComponent(txnId);
    return this.call("GET", `/api/v2/transaction-status/${slug}/${id}`);
  }

  paymentLink(txnId) {
    return `${this.baseUrl}/pay-v2/${encodeURIComponent(txnId)}?qris_only=1`;
  }
}
