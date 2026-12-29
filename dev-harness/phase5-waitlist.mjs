// Phase 5, part 3: waitlist.
//   cd /tmp/rx3 && node phase5-waitlist.mjs   (needs the stack from setup.sh / fresh.sh: 8 s claim window)
import crypto from "crypto";
import fs from "fs";
import { execSync } from "child_process";
import { createRequire } from "module";
const require = createRequire("/tmp/rx3/order-service/package.json");
const Stripe = require("stripe");
const stripeLib = new Stripe("sk_test_x");

const GW = "http://localhost:3000", ORD = "http://localhost:4003";
const SECRET = "testsecret-jwt", INTERNAL = "testsecret-internal", WHSEC = "whsec_test";
let pass = 0, fail = 0;
const ok = (c, name, extra = "") => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"}  ${name}${c ? "" : "   -> " + extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const resetLimits = () => execSync(`redis-cli --scan --pattern 'rl:*' | xargs -r redis-cli del >/dev/null`, { shell: "/bin/bash" });
const sql = (db, text) => execSync(`PGPASSWORD=rx psql -h localhost -U rx -d ${db} -tAq -F '|' -c ${JSON.stringify(text)}`, { encoding: "utf8" }).trim();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const tok = (sub, role = "USER") => { const h = b64({ alg: "HS256", typ: "JWT" }), p = b64({ sub, role, iss: "reservex-auth", iat: now, exp: now + 3600 }); return `${h}.${p}.${crypto.createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url")}`; };
const ORG = tok("org-5", "ORGANIZER"), ORG2 = tok("org-6", "ORGANIZER");
async function call(base, method, path, { body, token, headers = {}, raw } = {}) {
  if (base === GW) resetLimits();
  const res = await fetch(base + path, { method, signal: AbortSignal.timeout(60000), headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: raw ?? (body ? JSON.stringify(body) : undefined) });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, cache: res.headers.get("x-cache") };
}
const gw = (m, p, token, body) => call(GW, m, p, { token, body });
const host = (m, p, body, token = ORG) => gw(m, "/api/host" + p, token, body);
const pub = (p) => call(GW, "GET", "/api/inventory" + p);
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const DAY = 86400000;
let n = 0;
async function mk(over = {}, publish = true) {
  const r = await host("POST", "/events", { title: `Extras Show ${++n}`, category: "CLUB", startsAt: iso(30 * DAY), venueName: "Warehouse 9", venueAddress: "12 MG Road", city: "Pune", price: 2000, totalTickets: 20, maxPerCustomer: 4, ...over });
  const id = r.json.event.id; if (publish) await host("POST", `/events/${id}/publish`); return id;
}
const order = (token, eventId, quantity) => gw("POST", "/api/orders", token, { eventId, quantity });
async function until(fn, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
const readLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const emails = () => readLines("sent.jsonl");
const emailsTo = (to, part) => emails().filter((e) => e.to === to && e.subject.includes(part));
const sessions = () => readLines("stripe-created.jsonl");
let evtN = 0;
const stripeWebhook = (type, object) => {
  const payload = JSON.stringify({ id: `evt_${++evtN}_${Date.now()}`, type, data: { object } });
  const header = stripeLib.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return fetch(GW + "/api/orders/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
};
const U = (k) => tok("user-" + k);
const status = (id) => sql("ord_test", `SELECT status FROM "Order" WHERE id='${id}'`);
const join = (user, eventId, quantity = 1) => gw("POST", `/api/waitlist/${eventId}`, U(user), { quantity });
const mine = async (user, eventId) => (await gw("GET", `/api/waitlist/${eventId}`, U(user))).json?.entry;
const leave = (user, eventId) => gw("DELETE", `/api/waitlist/${eventId}`, U(user));
const buy = (user, eventId, quantity = 1, extra = {}) => gw("POST", "/api/orders", U(user), { eventId, quantity, ...extra });
const claim = (user, eventId, extra = {}) => gw("POST", "/api/orders", U(user), { eventId, fromWaitlist: true, ...extra });
const cancel = (user, id) => gw("POST", `/api/orders/${id}/cancel`, U(user));
const is = (user, eventId, st, ms = 6000) => until(async () => (await mine(user, eventId))?.status === st, ms);
const count = (eventId, st) => Number(sql("inv_test", `SELECT COUNT(*) FROM "Ticket" WHERE "eventId"='${eventId}' AND status='${st}'`));
let r;

console.log("\n--- joining");
const show = await mk({ totalTickets: 3, maxPerCustomer: 2 });
r = await join("c", show); ok(r.status === 409 && r.json.code === "TICKETS_AVAILABLE", "cannot queue while tickets are free", r.text);
const oa = (await buy("a", show, 2)).json.order, ob = (await buy("b", show, 1)).json.order;
r = await join("c", show); ok(r.status === 201 && r.json.entry.position === 1 && r.json.entry.status === "WAITING", "sold out: join at position 1", r.text);
await join("d", show, 2); await join("e", show);
ok((await mine("d", show)).position === 2 && (await mine("e", show)).position === 3, "positions follow join order");
r = await join("c", show); ok(r.status === 200 && r.json.entry.position === 1, "joining twice keeps your place", r.text);
ok((await gw("POST", `/api/waitlist/${show}`)).status === 401, "no token -> 401");
ok((await join("a", show)).json.code === "LIMIT_EXCEEDED", "someone at the per-customer limit cannot queue");
r = await claim("c", show); ok(r.status === 409 && r.json.code === "NO_ACTIVE_OFFER", "nothing to claim yet", r.text);
await host("POST", `/events/${show}/promo-codes`, { code: "HUGE", discountType: "FIXED", value: 1990 });

console.log("\n--- offer and claim");
await cancel("b", ob.id);
ok(await is("c", show, "OFFERED"), "a freed ticket is offered to the first in line");
ok(count(show, "AVAILABLE") === 0 && (await mine("d", show)).status === "WAITING", "...and is really held, nobody else moves yet");
r = await buy("x", show); ok(r.status === 409 && r.json.code === "SOLD_OUT", "a newcomer cannot take the held ticket", r.text);
ok(await until(() => emailsTo("user-c@test.local", "Tickets are available").length === 1, 8000), "offer email sent once");
r = await claim("c", show, { promoCode: "HUGE" });
ok(r.status === 409 && r.json.code === "PROMO_NOT_APPLICABLE" && (await mine("c", show)).status === "OFFERED", "a refused promo code does not cost you the offer", r.text);
r = await claim("c", show);
const oc = r.json?.order;
ok(r.status === 201 && oc.quantity === 1 && oc.amountCents === 2000, "claim creates a normal PENDING order", r.text);
ok((await claim("c", show)).json.code === "NO_ACTIVE_OFFER", "an offer can be claimed once");
r = await gw("POST", `/api/orders/${oc.id}/pay`, U("c")); ok(r.status === 200 && r.json.url, "and paid like any other", r.text);
await stripeWebhook("checkout.session.completed", { id: sessions().at(-1).id, metadata: { orderId: oc.id }, payment_intent: `pi_${oc.id}` });
ok(await until(() => count(show, "SOLD") === 1, 8000), "the ticket is sold");

console.log("\n--- expiry and fitting");
await cancel("a", oa.id);
ok(await is("d", show, "OFFERED"), "two freed: offered to the one waiting for two");
ok((await mine("e", show)).status === "WAITING", "the person behind waits");
ok(await is("d", show, "EXPIRED", 14000), "unclaimed offer expires");
ok(await is("e", show, "OFFERED"), "...and the next person is offered");
ok((await claim("d", show)).json.code === "NO_ACTIVE_OFFER", "an expired offer cannot be claimed");
r = await buy("x", show); ok(r.status === 201, "with nobody else waiting, the spare ticket is on public sale", r.text);

console.log("\n--- newcomers cannot jump the queue");
const gate = await mk({ totalTickets: 1, maxPerCustomer: 1 });
await buy("a2", gate); await join("w1", gate);
sql("inv_test", `UPDATE "Ticket" SET status='AVAILABLE', "reservedBy"=NULL, "reservedUntil"=NULL WHERE "eventId"='${gate}'`);
r = await buy("x2", gate); ok(r.status === 409 && ["WAITLIST_ACTIVE", "SOLD_OUT"].includes(r.json.code), "freed ticket, newcomer is refused", r.text);
ok(await is("w1", gate, "OFFERED"), "the waiting person gets it");
const big = await mk({ totalTickets: 2, maxPerCustomer: 2 });
const g1 = (await buy("g1", big)).json.order; await buy("g2", big);
await join("two", big, 2); await cancel("g1", g1.id);
await until(() => count(big, "AVAILABLE") === 1);
r = await buy("x3", big); ok(r.status === 201, "a waiter who needs 2 does not block the sale of 1", r.text);

console.log("\n--- leaving, more stock, order of service");
const q = await mk({ totalTickets: 1, maxPerCustomer: 1 });
await buy("q0", q);
for (let i = 1; i <= 6; i++) await join("q" + i, q);
await host("PATCH", `/events/${q}`, { totalTickets: 3 });
ok((await is("q1", q, "OFFERED")) && (await is("q2", q, "OFFERED")), "host adds 2 tickets: the first two are offered");
ok((await mine("q3", q)).position === 1 && (await mine("q6", q)).position === 4 && count(q, "AVAILABLE") === 0, "everyone else moves up, none oversold");
ok((await leave("q1", q)).status === 204 && (await is("q3", q, "OFFERED")), "leaving with an offer passes it on");
ok((await mine("q1", q)).status === "LEFT", "...and you are marked as left");
r = await join("q1", q); ok(r.status === 201 && r.json.entry.position === 4, "rejoining goes to the back", r.text);
r = await host("GET", `/events/${q}/waitlist`); ok(r.json.waitlist.offered.people === 2 && r.json.waitlist.waiting.people === 4, "host sees the queue", r.text);
ok((await host("GET", `/events/${q}/waitlist`, undefined, ORG2)).status === 404, "another organizer cannot");

console.log("\n--- cancelled event");
await host("POST", `/events/${q}/cancel`);
ok((await is("q4", q, "CLOSED")) && (await is("q2", q, "CLOSED")), "waiting and offered entries are closed");
ok(await until(() => count(q, "RESERVED") === 0, 8000), "no ticket stays held");
ok((await join("late", q)).json.code === "EVENT_CANCELLED", "cannot join any more");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
