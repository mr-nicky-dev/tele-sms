// Client tipis untuk SMSCode API v1 (nilai uang dalam IDR).
const BASE_URL = "https://api.smscode.gg/v1";

export class SmscodeError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

export class SmscodeClient {
  constructor(token) {
    this.token = token;
  }

  async request(method, path, { body, headers } = {}) {
    const res = await fetch(`${BASE_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(headers || {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json;
    try {
      json = await res.json();
    } catch {
      throw new SmscodeError("INVALID_RESPONSE", "Respons API bukan JSON", res.status);
    }
    if (!json.success) {
      const err = json.error || {};
      throw new SmscodeError(err.code || `HTTP_${res.status}`, err.message, res.status);
    }
    return json.data;
  }

  getBalance() {
    return this.request("GET", "/balance");
  }

  catalogProducts(query) {
    const qs = new URLSearchParams(query).toString();
    return this.request("GET", `/catalog/products?${qs}`);
  }

  createOrder(productId, quantity = 1) {
    return this.request("POST", "/orders/create", {
      body: { product_id: productId, quantity },
      headers: { "Idempotency-Key": crypto.randomUUID() },
    });
  }

  getOrder(id) {
    return this.request("GET", `/orders/${id}`);
  }

  activeOrders() {
    return this.request("GET", "/orders/active");
  }

  finishOrder(id) {
    return this.request("POST", "/orders/finish", { body: { id } });
  }

  cancelOrder(id) {
    return this.request("POST", "/orders/cancel", { body: { id } });
  }
}
