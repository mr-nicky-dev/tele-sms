// Penyimpanan order bot di PostgreSQL (env DB_NOKOS).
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

  close() {
    return this.pool.end();
  }
}
