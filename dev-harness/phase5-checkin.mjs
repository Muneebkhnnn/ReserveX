// Phase 5, part 1: QR tickets and door check-in.
//   cd /tmp/rx3 && node phase5-checkin.mjs   (needs the stack from setup.sh / fresh.sh)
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
async function buyPaid(user, eventId, quantity) {
  const o = (await order(U(user), eventId, quantity)).json.order;
  await gw("POST", `/api/orders/${o.id}/pay`, U(user));
  await stripeWebhook("checkout.session.completed", { id: sessions().at(-1).id, metadata: { orderId: o.id }, payment_intent: `pi_${o.id}` });
  await until(() => status(o.id) === "PAID", 5000);
  return o;
}

const tickets = (user, orderId) => gw("GET", `/api/orders/${orderId}/tickets`, U(user));
const scan = (eventId, code, token = ORG) => gw("POST", `/api/host/events/${eventId}/check-in`, token, { code });
const soldIn = (eventId) => Number(sql("inv_test", `SELECT COUNT(*) FROM "Ticket" WHERE "eventId"='${eventId}' AND status='SOLD'`));
let r;

console.log("\n--- ticket view");
const show = await mk(), other = await mk();
const order2 = await buyPaid("a", show, 2);
await until(() => soldIn(show) === 2);
r = await tickets("a", order2.id);
const [t1, t2] = r.json?.tickets ?? [];
ok(r.status === 200 && r.json.tickets.length === 2 && r.json.event.id === show && r.json.event.venue.city === "Pune", "buyer of a PAID order gets both tickets with event details", r.text);
ok(/^RX1\.[^.]+\.[A-Za-z0-9_-]{43}$/.test(t1.code) && t1.code !== t2.code && t1.qrDataUrl.startsWith("data:image/png;base64,") && t1.checkedInAt === null, "each has its own signed code and a PNG QR image", JSON.stringify(t1).slice(0, 200));
ok(!t1.code.includes("user-a"), "the code carries no buyer id");
ok((await tickets("a", order2.id)).json.tickets[0].code === t1.code, "asking again gives the same code");
r = await tickets("b", order2.id); ok(r.status === 404, "someone else's order -> 404", r.status);
r = await gw("GET", `/api/orders/${order2.id}/tickets`); ok(r.status === 401, "no token -> 401", r.status);
const unpaid = (await order(U("c"), show, 1)).json.order;
r = await tickets("c", unpaid.id); ok(r.status === 409 && r.json.code === "NO_TICKETS", "unpaid order -> 409, no codes", r.text);

console.log("\n--- check-in");
r = await scan(show, t1.code, ORG2); ok(r.status === 404, "another organizer cannot scan at this event", r.status);
r = await scan(show, t1.code, U("a")); ok(r.status === 403, "a customer cannot check themselves in", r.status);
r = await scan(show, t1.code.slice(0, -2) + (t1.code.endsWith("AA") ? "BB" : "AA")); ok(r.status === 400 && r.json.code === "INVALID_TICKET", "edited signature -> INVALID_TICKET", r.text);
r = await scan(show, `RX1.${t2.id}.${t1.code.split(".")[2]}`); ok(r.json?.code === "INVALID_TICKET", "one ticket's signature does not fit another", r.text);
r = await scan(show, "hello"); ok(r.status === 400 && r.json.code === "INVALID_TICKET", "random QR code -> INVALID_TICKET", r.text);
r = await scan(show, `RX1.00000000-0000-0000-0000-000000000000.${"A".repeat(43)}`); ok(r.json?.code === "INVALID_TICKET", "unknown ticket id answers the same", r.text);
r = await scan(other, t1.code); ok(r.status === 409 && r.json.code === "WRONG_EVENT", "ticket for another event -> WRONG_EVENT", r.text);
r = await scan(show, t1.code); ok(r.status === 200 && r.json.ok && r.json.ticket.seatLabel === t1.seatLabel && r.json.ticket.checkedInAt, "first scan -> 200, let them in", r.text);
const first = r.json.ticket.checkedInAt;
r = await scan(show, t1.code); ok(r.status === 409 && r.json.code === "ALREADY_CHECKED_IN" && r.json.checkedInAt === first, "second scan -> 409 with the time of the first", r.text);
resetLimits();
const burst = await Promise.all(Array.from({ length: 25 }, () => fetch(`${GW}/api/host/events/${show}/check-in`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ORG}` }, body: JSON.stringify({ code: t2.code }) }).then((x) => x.status)));
ok(burst.filter((s) => s === 200).length === 1 && burst.filter((s) => s === 409).length === 24, "25 simultaneous scans of one ticket: exactly one gets in", JSON.stringify(burst));
r = await host("GET", `/events/${show}/check-in`); ok(r.json.sold === 2 && r.json.checkedIn === 2 && r.json.remaining === 0, "attendance: 2 sold, 2 checked in", r.text);
r = await host("GET", `/events/${show}/tickets?status=SOLD`); ok(r.json.tickets.every((t) => t.checkedInAt && !("checkedInBy" in t)), "host ticket list shows check-in times", r.text);
ok((await tickets("a", order2.id)).json.tickets.every((t) => t.checkedInAt), "the buyer sees their tickets as used");
r = await host("GET", `/events/${show}`); ok(r.json.event.tickets.sold === 2, "checked-in tickets still count as sold", r.text);

console.log("\n--- gateway limit for scanners");
resetLimits();
const many = [];
for (let i = 0; i < 90; i++) many.push((await fetch(`${GW}/api/host/events/${show}/check-in`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ORG}` }, body: JSON.stringify({ code: "x" }) })).status);
ok(many.every((s) => s === 400), "90 scans in a row from one address are not throttled", JSON.stringify([...new Set(many)]));
r = await fetch(`${GW}/api/host/events/${show}/check-in`, { method: "POST" }); ok(r.status === 401, "scanning still needs a token", r.status);

console.log("\n--- cancelled event");
const order3 = await buyPaid("d", other, 1);
await until(() => soldIn(other) === 1);
const code3 = (await tickets("d", order3.id)).json.tickets[0].code;
await host("POST", `/events/${other}/cancel`);
r = await scan(other, code3); ok(r.status === 409 && r.json.code === "EVENT_CANCELLED", "ticket of a cancelled event is refused at the door", r.text);
await until(() => status(order3.id) !== "PAID");
r = await tickets("d", order3.id); ok(r.status === 409 && r.json.code === "NO_TICKETS", "...and the refunded order shows no tickets", r.text);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
