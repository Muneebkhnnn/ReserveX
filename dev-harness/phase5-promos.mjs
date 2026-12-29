// Phase 5, part 2: promo codes.
//   cd /tmp/rx3 && node phase5-promos.mjs   (needs the stack from setup.sh / fresh.sh)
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
const codes = (eventId, method = "GET", body, token = ORG, id = "") => host(method, `/events/${eventId}/promo-codes${id ? "/" + id : ""}`, body, token);
const buy = (user, eventId, quantity, promoCode) => gw("POST", "/api/orders", U(user), { eventId, quantity, promoCode });
const used = (code, eventId) => Number(sql("ord_test", `SELECT "usedCount" FROM "PromoCode" WHERE code='${code}' AND "eventId"='${eventId}'`));
const held = (eventId) => Number(sql("inv_test", `SELECT COUNT(*) FROM "Ticket" WHERE "eventId"='${eventId}' AND status<>'AVAILABLE'`));
let r;

console.log("\n--- managing codes");
const show = await mk({ totalTickets: 60 }), other = await mk(); // price 2000
r = await codes(show, "POST", { code: " early20 ", discountType: "PERCENT", value: 20 });
const early = r.json?.promoCode;
ok(r.status === 201 && early.code === "EARLY20" && early.perUserLimit === 1 && early.usedCount === 0, "create: stored upper-case, one per user by default", r.text);
r = await codes(show, "POST", { code: "EARLY20", discountType: "FIXED", value: 100 }); ok(r.status === 409 && r.json.code === "PROMO_EXISTS", "same code twice on an event -> 409", r.text);
ok((await codes(other, "POST", { code: "EARLY20", discountType: "PERCENT", value: 10 })).status === 201, "another event may reuse the code");
ok((await codes(show, "POST", { code: "FREE", discountType: "PERCENT", value: 100 })).status === 400, "100 percent -> 400");
ok((await codes(show, "POST", { code: "a b", discountType: "FIXED", value: 100 })).status === 400, "bad characters -> 400");
ok((await codes(show, "POST", { code: "BACK", discountType: "FIXED", value: 100, startsAt: iso(2 * DAY), endsAt: iso(DAY) })).status === 400, "end before start -> 400");
ok((await codes(show, "POST", { code: "NOPE", discountType: "FIXED", value: 100 }, ORG2)).status === 404, "another organizer -> 404");
ok((await codes(show, "GET", undefined, U("a"))).status === 403, "a customer -> 403");

console.log("\n--- using a code");
r = await buy("a", show, 2, "early20");
const o1 = r.json?.order;
ok(r.status === 201 && o1.unitPriceCents === 1600 && o1.amountCents === 3200 && o1.discountCents === 800 && o1.promoCode === "EARLY20", "20% off each ticket, stored on the order", r.text);
await gw("POST", `/api/orders/${o1.id}/pay`, U("a"));
const li = sessions().at(-1).params.line_items[0];
ok(li.price_data.unit_amount === 1600 && li.quantity === 2, "Stripe is asked for the discounted price", JSON.stringify(sessions().at(-1)));
ok((await gw("GET", `/api/orders/${o1.id}`, U("a"))).json.order.amountCents === 3200, "...and /pay keeps the discounted amount");
await stripeWebhook("checkout.session.completed", { id: sessions().at(-1).id, metadata: { orderId: o1.id }, payment_intent: `pi_${o1.id}` });
await until(() => status(o1.id) === "PAID", 5000);

const before = held(show);
r = await buy("a", show, 1, "EARLY20"); ok(r.status === 409 && r.json.code === "PROMO_LIMIT_REACHED", "second use by the same user -> 409", r.text);
r = await buy("b", show, 1, "WHAT"); ok(r.status === 409 && r.json.code === "PROMO_INVALID", "unknown code -> PROMO_INVALID", r.text);
ok(held(show) === before, "rejected codes hold no tickets");
r = await buy("b", show, 1); ok(r.status === 201 && r.json.order.amountCents === 2000 && r.json.order.discountCents === 0 && r.json.order.promoCode === null, "no code: full price as before", r.text);

console.log("\n--- windows and switching off");
await codes(show, "POST", { code: "SOON", discountType: "FIXED", value: 500, startsAt: iso(DAY) });
await codes(show, "POST", { code: "GONE", discountType: "FIXED", value: 500, endsAt: iso(-DAY) });
ok((await buy("c", show, 1, "SOON")).json.code === "PROMO_INVALID", "not started yet looks like no code");
ok((await buy("c", show, 1, "GONE")).json.code === "PROMO_EXPIRED", "ended -> PROMO_EXPIRED");
r = await codes(show, "PATCH", { active: false }, ORG, early.id); ok(r.status === 200 && r.json.promoCode.active === false, "switch a code off", r.text);
ok((await buy("c", show, 1, "EARLY20")).json.code === "PROMO_INVALID", "...and it stops working");
ok((await codes(show, "PATCH", { value: 90 }, ORG, early.id)).status === 400, "the discount of an existing code cannot be edited");
ok((await codes(other, "PATCH", { active: true }, ORG, early.id)).status === 404, "cannot edit it through another event");

console.log("\n--- not applicable");
await codes(show, "POST", { code: "HUGE", discountType: "FIXED", value: 1990 });
const h0 = held(show);
r = await buy("d", show, 1, "HUGE"); ok(r.status === 409 && r.json.code === "PROMO_NOT_APPLICABLE", "total below Stripe's 50 cents -> 409", r.text);
ok(held(show) === h0 && used("HUGE", show) === 0, "...no use counted, tickets given back", `${held(show)} ${used("HUGE", show)}`);

console.log("\n--- giving a use back");
await codes(show, "POST", { code: "ONCE", discountType: "FIXED", value: 500, maxUses: 1 });
r = await buy("e", show, 1, "ONCE"); const oe = r.json.order;
ok(oe.amountCents === 1500 && used("ONCE", show) === 1, "single-use code taken", r.text);
ok((await buy("f", show, 1, "ONCE")).json.code === "PROMO_EXHAUSTED", "nobody else can use it meanwhile");
await gw("POST", `/api/orders/${oe.id}/cancel`, U("e"));
ok(used("ONCE", show) === 0, "cancelling the order gives the use back");
r = await buy("f", show, 1, "ONCE"); const of1 = r.json.order; ok(r.status === 201, "so another buyer can take it", r.text);
await gw("POST", `/api/orders/${of1.id}/pay`, U("f"));
const sid = sessions().at(-1).id;
await stripeWebhook("checkout.session.expired", { id: sid, metadata: { orderId: of1.id } });
await until(() => status(of1.id) === "FAILED", 5000);
await stripeWebhook("checkout.session.expired", { id: sid, metadata: { orderId: of1.id } });
ok(used("ONCE", show) === 0, "payment expiry gives it back, exactly once", String(used("ONCE", show)));

console.log("\n--- limits under concurrency");
await codes(show, "POST", { code: "RUSH", discountType: "PERCENT", value: 50, maxUses: 5 });
resetLimits();
const post = (user, promoCode) => fetch(`${GW}/api/orders`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${U(user)}` }, body: JSON.stringify({ eventId: show, quantity: 1, promoCode }) }).then((x) => x.status);
let res = await Promise.all(Array.from({ length: 30 }, (_, i) => post("rush" + i, "RUSH")));
ok(res.filter((s) => s === 201).length === 5 && res.filter((s) => s === 409).length === 25 && used("RUSH", show) === 5, "30 buyers, 5 uses: exactly 5 orders", JSON.stringify(res));
const rushHeld = () => Number(sql("inv_test", `SELECT COUNT(*) FROM "Ticket" WHERE "eventId"='${show}' AND status<>'AVAILABLE' AND "reservedBy" LIKE 'user-rush%'`));
await until(() => rushHeld() === 5, 5000);
ok(rushHeld() === 5, "the 25 losers hold no tickets", String(rushHeld()));
await codes(show, "POST", { code: "SOLO", discountType: "PERCENT", value: 10 });
resetLimits();
res = await Promise.all(Array.from({ length: 4 }, () => post("solo", "SOLO")));
ok(res.filter((s) => s === 201).length === 1 && used("SOLO", show) === 1, "one user, 4 parallel requests: one gets the discount", JSON.stringify(res));

r = await codes(show);
const e = r.json.promoCodes.find((p) => p.code === "EARLY20");
ok(e.usedCount === 1 && e.paidOrders === 1 && e.discountGivenCents === 800, "list shows uses, paid orders and discount given", JSON.stringify(e));
await host("POST", `/events/${show}/cancel`);
ok((await codes(show, "POST", { code: "LATE", discountType: "FIXED", value: 100 })).status === 409 && (await codes(show)).status === 200, "cancelled event: codes readable, not creatable");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
