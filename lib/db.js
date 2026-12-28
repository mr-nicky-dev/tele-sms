// Penyimpanan order, reseller, dan deposit bot di PostgreSQL (env DB_NOKOS).
// Jika DB_NOKOS menunjuk host Supabase db.<ref>.supabase.co (sering hanya IPv6),
// koneksi dialihkan ke pooler Supabase (IPv4). Override dengan DB_POOLER_HOST.
import pg from "pg";
const { Pool } = pg;

const POOLER_HOST = process.env.DB_POOLER_HOST || "aws-0-us-east-2.pooler.supabase.com";

function buildConfig(connectionString) {
  const u = new URL(connectionString);
  const m = /^db\.([a-z0-9]+)\.supabase\.co$/i.exec(u.hostname);
  if (!m) {
    return { connectionString, ssl: { rejectUnauthorized: false } };
  }
  const ref = m[1];
  return {
    host: POOLER_HOST,
    port: 6543,
    user: `postgres.${ref}`,
    password: decodeURIComponent(u.password),
    database: u.pathname.replace(/^\//, "") || "postgres",
    ssl: { rejectUnauthorized: false },
    max: 5,
  };
}

export class Db {
  constructor(connectionString) {
    this.pool = new Pool({ ...buildConfig(connectionString), connectionTimeoutMillis: 10000 });
  }

  async init() {
    await this.pool.query(`
      create table if not exists nokos_orders (
        order_id bigint primary key,
        chat_id bigint not null,
        product_id bigint,
        phone_number text,
        amount bigint,
        status text not null default 'ACTIVE',
        otp_code text,
        otp_message text,
        expires_at timestamptz,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `);
    await this.pool.query(`
      create table if not exists nokos_users (
        user_id bigint primary key,
        role text not null default 'reseller',
        balance bigint not null default 0,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `);
    await this.pool.query(`
      create table if not exists nokos_deposits (
        id bigserial primary key,
        user_id bigint not null,
        txn_id text unique not null,
        order_id text unique not null,
        amount bigint not null,
        total_payment bigint,
        qr_string text,
        status text not null default 'pending',
        expired_at timestamptz,
        completed_at timestamptz,
        provider_tx_id text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now()
      )
    `);
    await this.pool.query(`alter table nokos_deposits add column if not exists provider_tx_id text`);
    await this.pool.query(`alter table nokos_deposits add column if not exists qr_message_id bigint`);
    await this.pool.query(`
      create unique index if not exists nokos_deposits_pending_amount_uniq
      on nokos_deposits (total_payment) where status = 'pending'
    `);
    await this.pool.query(`
      create unique index if not exists nokos_deposits_provider_tx_uniq
      on nokos_deposits (provider_tx_id) where provider_tx_id is not null
    `);
    await this.pool.query(`
      create table if not exists nokos_gopay_session (
        id int primary key default 1,
        data jsonb not null,
        updated_at timestamptz not null default now()
      )
    `);
  }

  // --- Sesi GoPay Merchant ---

  async getGopaySession() {
    const r = await this.pool.query(`select data from nokos_gopay_session where id = 1`);
    return r.rows[0] ? r.rows[0].data : null;
  }

  async saveGopaySession(data) {
    await this.pool.query(
      `insert into nokos_gopay_session (id, data, updated_at) values (1, $1, now())
       on conflict (id) do update set data = excluded.data, updated_at = now()`,
      [JSON.stringify(data)],
    );
  }

  async saveOrder(o) {
    await this.pool.query(
      `insert into nokos_orders
        (order_id, chat_id, product_id, phone_number, amount, status, otp_code, otp_message, expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       on conflict (order_id) do update set
         chat_id = excluded.chat_id,
         product_id = excluded.product_id,
         phone_number = excluded.phone_number,
         amount = excluded.amount,
         status = excluded.status,
         otp_code = excluded.otp_code,
         otp_message = excluded.otp_message,
         expires_at = excluded.expires_at,
         updated_at = now()`,
      [
        o.orderId,
        o.chatId,
        o.productId ?? null,
        o.phoneNumber ?? null,
        o.amount ?? null,
        o.status ?? "ACTIVE",
        o.otpCode ?? null,
        o.otpMessage ?? null,
        o.expiresAt ?? null,
      ],
    );
  }

  async updateOrder(orderId, fields) {
    const map = {
      status: "status",
      otpCode: "otp_code",
      otpMessage: "otp_message",
      phoneNumber: "phone_number",
    };
    const sets = [];
    const vals = [];
    for (const [k, col] of Object.entries(map)) {
      if (fields[k] !== undefined) {
        vals.push(fields[k]);
        sets.push(`${col} = $${vals.length}`);
      }
    }
    if (!sets.length) return;
    vals.push(orderId);
    await this.pool.query(
      `update nokos_orders set ${sets.join(", ")}, updated_at = now() where order_id = $${vals.length}`,
      vals,
    );
  }

  async getOrderCreatedAt(orderId) {
    const r = await this.pool.query(
      `select created_at from nokos_orders where order_id = $1`,
      [orderId],
    );
    return r.rows[0] ? r.rows[0].created_at : null;
  }

  async listWaiting() {
    const r = await this.pool.query(
      `select order_id, chat_id from nokos_orders
       where status = 'ACTIVE' and otp_code is null
       order by created_at asc`,
    );
    return r.rows.map((x) => ({ orderId: Number(x.order_id), chatId: Number(x.chat_id) }));
  }

  async listRecent(chatId, limit = 5) {
    const r = await this.pool.query(
      `select order_id, phone_number, status, otp_code, amount, created_at, expires_at
       from nokos_orders where chat_id = $1 order by created_at desc limit $2`,
      [chatId, limit],
    );
    return r.rows;
  }

  async listOrderIdsByChat(chatId, statuses) {
    const r = await this.pool.query(
      `select order_id from nokos_orders where chat_id = $1 and status = any($2::text[])`,
      [chatId, statuses],
    );
    return r.rows.map((x) => Number(x.order_id));
  }

  // --- Reseller ---

  async getUser(userId) {
    const r = await this.pool.query(
      `select user_id, role, balance from nokos_users where user_id = $1`,
      [userId],
    );
    if (!r.rows[0]) return null;
    return {
      userId: Number(r.rows[0].user_id),
      role: r.rows[0].role,
      balance: Number(r.rows[0].balance),
    };
  }

  async addReseller(userId) {
    const r = await this.pool.query(
      `insert into nokos_users (user_id, role) values ($1, 'reseller')
       on conflict (user_id) do nothing returning user_id, role, balance`,
      [userId],
    );
    return r.rows[0] || null;
  }

  async removeReseller(userId) {
    const r = await this.pool.query(
      `delete from nokos_users where user_id = $1 returning user_id`,
      [userId],
    );
    return r.rowCount > 0;
  }

  async listResellers() {
    const r = await this.pool.query(
      `select user_id, balance from nokos_users where role = 'reseller' order by user_id asc`,
    );
    return r.rows.map((x) => ({ userId: Number(x.user_id), balance: Number(x.balance) }));
  }

  // Kurangi saldo hanya jika cukup. Mengembalikan saldo baru atau null.
  async reserveBalance(userId, amount) {
    const r = await this.pool.query(
      `update nokos_users set balance = balance - $2, updated_at = now()
       where user_id = $1 and balance >= $2
       returning balance`,
      [userId, amount],
    );
    return r.rows[0] ? Number(r.rows[0].balance) : null;
  }

  // delta positif = tambah saldo, negatif = kurangi saldo.
  async adjustBalance(userId, delta) {
    const r = await this.pool.query(
      `update nokos_users set balance = balance + $2, updated_at = now()
       where user_id = $1 returning balance`,
      [userId, delta],
    );
    return r.rows[0] ? Number(r.rows[0].balance) : null;
  }

  // --- Deposit ---

  async createDeposit(d) {
    await this.pool.query(
      `insert into nokos_deposits (user_id, txn_id, order_id, amount, total_payment, qr_string, expired_at)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [d.userId, d.txnId, d.orderId, d.amount, d.totalPayment ?? null, d.qrString ?? null, d.expiredAt ?? null],
    );
  }

  async setDepositQrMessage(txnId, messageId) {
    await this.pool.query(
      `update nokos_deposits set qr_message_id = $2 where txn_id = $1`,
      [txnId, messageId],
    );
  }

  async getDeposit(txnId) {
    const r = await this.pool.query(
      `select * from nokos_deposits where txn_id = $1`,
      [txnId],
    );
    return r.rows[0] || null;
  }

  async listPendingDeposits() {
    const r = await this.pool.query(
      `select * from nokos_deposits where status = 'pending' order by created_at asc`,
    );
    return r.rows;
  }

  // Nominal yang masih dipakai / baru dibebaskan (kuarantina 2 menit).
  async takenDepositAmounts() {
    const r = await this.pool.query(
      `select total_payment from nokos_deposits
       where status = 'pending' or updated_at > now() - interval '2 minutes'`,
    );
    return r.rows.map((x) => Number(x.total_payment));
  }

  async expireDeposit(txnId) {
    const r = await this.pool.query(
      `update nokos_deposits set status = 'expired', updated_at = now()
       where txn_id = $1 and status = 'pending' returning user_id`,
      [txnId],
    );
    return r.rows[0] ? Number(r.rows[0].user_id) : null;
  }

  // Tandai completed dan tambah saldo user (idempotent).
  // fallbackRole dipakai saat user belum punya row di nokos_users.
  async completeDeposit(txnId, providerTxId = null, fallbackRole = "user") {
    const client = await this.pool.connect();
    try {
      await client.query("begin");
      const r = await client.query(
        `update nokos_deposits
         set status = 'completed', completed_at = now(), updated_at = now(),
             provider_tx_id = coalesce($2, provider_tx_id)
         where txn_id = $1 and status = 'pending'
         returning user_id, amount, qr_message_id`,
        [txnId, providerTxId],
      );
      if (!r.rows[0]) {
        await client.query("rollback");
        return null;
      }
      const userId = Number(r.rows[0].user_id);
      const amount = Number(r.rows[0].amount);
      const qrMessageId = r.rows[0].qr_message_id ? Number(r.rows[0].qr_message_id) : null;
      // Owner/user biasa belum tentu punya row di nokos_users, jadi buat row
      // dengan role yang diberikan. Reseller sudah punya row, cukup tambah saldo.
      const b = await client.query(
        `insert into nokos_users (user_id, role, balance) values ($1, $3, $2)
         on conflict (user_id) do update
           set balance = nokos_users.balance + excluded.balance, updated_at = now()
         returning balance`,
        [userId, amount, fallbackRole],
      );
      await client.query("commit");
      return { userId, amount, qrMessageId, balance: b.rows[0] ? Number(b.rows[0].balance) : null };
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async setUserRole(userId, role) {
    await this.pool.query(
      `update nokos_users set role = $2, updated_at = now() where user_id = $1`,
      [userId, role],
    );
  }

  async listUsedProviderTxIds() {
    const r = await this.pool.query(
      `select provider_tx_id from nokos_deposits where provider_tx_id is not null`,
    );
    return new Set(r.rows.map((x) => String(x.provider_tx_id)));
  }

  async cancelDeposit(txnId) {
    const r = await this.pool.query(
      `update nokos_deposits set status = 'canceled', updated_at = now()
       where txn_id = $1 and status = 'pending' returning user_id`,
      [txnId],
    );
    return r.rows[0] ? Number(r.rows[0].user_id) : null;
  }

  close() {
    return this.pool.end();
  }
}
