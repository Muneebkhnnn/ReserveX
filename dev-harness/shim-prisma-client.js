import pg from "pg";
import { randomUUID } from "crypto";
pg.types.setTypeParser(20, (v) => Number(v));
const HAS_UPDATED_AT = new Set(["event", "ticket", "promoCode", "waitlistEntry", "payoutMethod"]);
const q = (c) => `"${c}"`;
const isObj = (v) => v && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v);
function cond(col, v, params) {
  if (v === null) return `${col} IS NULL`;
  if (v instanceof Date || !isObj(v)) { params.push(v); return `${col} = $${params.length}`; }
  const out = [];
  for (const [op, val] of Object.entries(v)) {
    if (op === "mode") continue;
    if (op === "in") { params.push(val); out.push(`${col}::text = ANY($${params.length})`); }
    else if (op === "not") { if (val === null) out.push(`${col} IS NOT NULL`); else { params.push(val); out.push(`${col}::text <> $${params.length}`); } }
    else if (op === "contains") { params.push(`%${val}%`); out.push(`${col} ${v.mode === "insensitive" ? "ILIKE" : "LIKE"} $${params.length}`); }
    else if (op === "equals") { params.push(val); out.push(v.mode === "insensitive" ? `LOWER(${col}) = LOWER($${params.length})` : `${col} = $${params.length}`); }
    else { const sym = { gt: ">", gte: ">=", lt: "<", lte: "<=" }[op]; if (!sym) throw new Error("shim: unsupported op " + op); params.push(val); out.push(`${col} ${sym} $${params.length}`); }
  }
  return out.join(" AND ");
}
function where(w, params) {
  const parts = [];
  for (const [k, v] of Object.entries(w || {})) {
    if (k === "OR") parts.push("(" + v.map((x) => `(${where(x, params)})`).join(" OR ") + ")");
    else if (k === "AND") parts.push(v.map((x) => `(${where(x, params)})`).join(" AND "));
    else parts.push(cond(q(k), v, params));
  }
  return parts.join(" AND ") || "TRUE";
}
const orderBy = (o) => { if (!o) return ""; const arr = Array.isArray(o) ? o : [o]; return " ORDER BY " + arr.map((x) => { const [[k, d]] = Object.entries(x); return `${q(k)} ${d.toUpperCase()}`; }).join(", "); };
const pick = (row, select) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
const wrapErr = async (p) => { try { return await p; } catch (e) { if (e.code === "23505") e.code = "P2002"; throw e; } };

function api(run) {
  const model = (name) => {
    const T = q(name[0].toUpperCase() + name.slice(1));
    const withDefaults = (d) => ({ id: randomUUID(), ...(HAS_UPDATED_AT.has(name) ? { updatedAt: new Date() } : {}), ...d });
    return {
      async create({ data }) { const d = withDefaults(data); const cols = Object.keys(d); const { rows } = await wrapErr(run(`INSERT INTO ${T} (${cols.map(q)}) VALUES (${cols.map((_, i) => "$" + (i + 1))}) RETURNING *`, cols.map((c) => d[c]))); return rows[0]; },
      async upsert({ where: w, create, update }) { return (await this.findUnique({ where: w })) ? this.update({ where: w, data: update }) : this.create({ data: create }); },
      async createMany({ data }) { const rows = data.map(withDefaults); const cols = Object.keys(rows[0]); const params = []; const tuples = rows.map((r) => "(" + cols.map((c) => { params.push(r[c]); return "$" + params.length; }) + ")"); await run(`INSERT INTO ${T} (${cols.map(q)}) VALUES ${tuples}`, params); return { count: rows.length }; },
      async findFirst({ where: w, select, orderBy: o }) { const p = []; const { rows } = await run(`SELECT * FROM ${T} WHERE ${where(w, p)}${orderBy(o)} LIMIT 1`, p); return rows[0] ? pick(rows[0], select) : null; },
      async findUnique({ where: w, select, include }) { const p = []; const { rows } = await run(`SELECT * FROM ${T} WHERE ${where(w, p)} LIMIT 1`, p); if (!rows[0]) return null; const out = pick(rows[0], select); if (include?.event) { const ev = await run(`SELECT * FROM "Event" WHERE id = $1`, [rows[0].eventId]); out.event = pick(ev.rows[0], include.event.select); } if (include?.user) out.user = (await run(`SELECT * FROM "User" WHERE id = $1`, [rows[0].userId])).rows[0]; return out; },
      async findMany({ where: w, orderBy: o, skip, take, select }) { const p = []; const { rows } = await run(`SELECT * FROM ${T} WHERE ${where(w, p)}${orderBy(o)}${take ? ` LIMIT ${take}` : ""}${skip ? ` OFFSET ${skip}` : ""}`, p); return rows.map((r) => pick(r, select)); },
      async count({ where: w } = {}) { const p = []; const { rows } = await run(`SELECT COUNT(*) AS n FROM ${T} WHERE ${where(w, p)}`, p); return Number(rows[0].n); },
      async update({ where: w, data }) { const p = []; const d = HAS_UPDATED_AT.has(name) ? { ...data, updatedAt: new Date() } : data; const sets = Object.entries(d).map(([k, v]) => { p.push(v); return `${q(k)} = $${p.length}`; }); const { rows } = await run(`UPDATE ${T} SET ${sets} WHERE ${where(w, p)} RETURNING *`, p); if (!rows[0]) throw new Error("not found"); return rows[0]; },
      async updateMany({ where: w, data }) { const p = []; const d = HAS_UPDATED_AT.has(name) ? { ...data, updatedAt: new Date() } : data; const sets = Object.entries(d).map(([k, v]) => { p.push(v); return `${q(k)} = $${p.length}`; }); const r = await run(`UPDATE ${T} SET ${sets} WHERE ${where(w, p)}`, p); return { count: r.rowCount }; },
      async deleteMany({ where: w }) { const p = []; const r = await run(`DELETE FROM ${T} WHERE ${where(w, p)}`, p); return { count: r.rowCount }; },
      async groupBy({ by, where: w }) { const p = []; const { rows } = await run(`SELECT ${by.map(q)}, COUNT(*) AS n FROM ${T} WHERE ${where(w, p)} GROUP BY ${by.map(q)}`, p); return rows.map((r) => ({ ...Object.fromEntries(by.map((b) => [b, r[b]])), _count: { _all: Number(r.n) } })); },
    };
  };
  const raw = (strings, values) => { let text = strings[0]; values.forEach((_, i) => { text += "$" + (i + 1) + strings[i + 1]; }); return [text, values]; };
  return {
    event: model("event"), ticket: model("ticket"), order: model("order"), outboxEvent: model("outboxEvent"), eventImage: model("eventImage"), processedStripeEvent: model("processedStripeEvent"), promoCode: model("promoCode"), waitlistEntry: model("waitlistEntry"), payoutMethod: model("payoutMethod"), payoutRequest: model("payoutRequest"),
    user: model("user"), refreshToken: model("refreshToken"), authToken: model("authToken"),
    async $queryRaw(strings, ...values) { const [t, v] = raw(strings, values); return (await run(t, v)).rows; },
    async $executeRaw(strings, ...values) { const [t, v] = raw(strings, values); return (await run(t, v)).rowCount; },
  };
}
let pool;
export class PrismaClient {
  constructor() {
    pool ??= new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 20 });
    Object.assign(this, api((text, params) => pool.query(text, params)));
  }
  async $transaction(fn) {
    if (Array.isArray(fn)) return Promise.all(fn); // array form (auth-service): not atomic in this stand-in
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const out = await fn(api((text, params) => client.query(text, params)));
      await client.query("COMMIT");
      return out;
    } catch (e) { await client.query("ROLLBACK").catch(() => {}); if (e.code === "23505") e.code = "P2002"; throw e; }
    finally { client.release(); }
  }
}
