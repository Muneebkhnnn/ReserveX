// Phase 4, part 2: host statistics and analytics. Runs against the sandbox stack (see README.md).
//   cd /tmp/rx3 && node phase4-stats.mjs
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
const ORG = tok("org-3", "ORGANIZER"), ORG2 = tok("org-4", "ORGANIZER");   // org-3 only exists in this suite: the overview totals are exact
async function call(base, method, path, { body, token, headers = {} } = {}) {
  if (base === GW) resetLimits();
  const res = await fetch(base + path, { method, signal: AbortSignal.timeout(60000), headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
const gw = (m, p, token, body) => call(GW, m, p, { token, body });
const host = (m, p, body, token = ORG) => gw(m, "/api/host" + p, token, body);
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const DAY = 86400000, HOUR = 3600000;
async function mk(over = {}, publish = true) {
  const r = await host("POST", "/events", { title: "Stat Show", category: "CLUB", startsAt: iso(30 * DAY), venueName: "Warehouse 9", city: "Pune", price: 2000, totalTickets: 40, maxPerCustomer: 4, ...over });
  const id = r.json.event.id; if (publish) await host("POST", `/events/${id}/publish`); return id;
}
const order = (token, eventId, quantity) => gw("POST", "/api/orders", token, { eventId, quantity });
async function until(fn, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
const sessions = () => (fs.existsSync("stripe-created.jsonl") ? fs.readFileSync("stripe-created.jsonl", "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
let evtN = 0;
const stripeWebhook = (type, object) => {
  const payload = JSON.stringify({ id: `evt_${++evtN}_${Date.now()}`, type, data: { object } });
  const header = stripeLib.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return fetch(GW + "/api/orders/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload });
};
const U = (n) => tok("user-" + n);
const status = (id) => sql("ord_test", `SELECT status FROM "Order" WHERE id='${id}'`);
const setPaidAt = (id, d) => sql("ord_test", `UPDATE "Order" SET "paidAt" = '${d.toISOString()}'::timestamp WHERE id = '${id}'`);
async function pay(user, eventId, quantity) {
  const o = (await order(U(user), eventId, quantity)).json.order;
  await gw("POST", `/api/orders/${o.id}/pay`, U(user));
  return { o, sessionId: sessions().at(-1).id };
}
async function buyPaid(user, eventId, quantity) {
  const { o, sessionId } = await pay(user, eventId, quantity);
  await stripeWebhook("checkout.session.completed", { id: sessionId, metadata: { orderId: o.id }, payment_intent: `pi_${o.id}` });
  await until(() => status(o.id) === "PAID", 5000);
  return o;
}
const stats = (id, qs = "", token = ORG) => host("GET", `/events/${id}/stats${qs}`, undefined, token);

const today = new Date(); today.setUTCHours(0, 0, 0, 0);
const day0 = new Date(today.getTime() - 3 * DAY);
const at = (base, ms) => new Date(base.getTime() + ms);

// ------------------------------------------------------------------------------------------------
console.log("\n--- setup: one event with paid, failed, cancelled and pending orders");
const S = await mk();
const A = await buyPaid(1, S, 2);   // $40
const B = await buyPaid(2, S, 1);   // $20
const C = await buyPaid(3, S, 3);   // $60
ok([A, B, C].every((o) => status(o.id) === "PAID"), "three paid orders");
const justPaid = sql("ord_test", `SELECT ("paidAt" > NOW() AT TIME ZONE 'UTC' - interval '2 minutes')::text FROM "Order" WHERE id='${A.id}'`);
ok(justPaid === "true", "paidAt is set to the time the payment was confirmed", justPaid);
ok(sql("ord_test", `SELECT ("paidAt" = "createdAt")::text FROM "Order" WHERE id='old-order'`) === "true", "the migration back-filled paidAt for a legacy paid order");
const F = await pay(4, S, 1);       // payment window runs out -> FAILED
await stripeWebhook("checkout.session.expired", { id: F.sessionId, metadata: { orderId: F.o.id } });
const G = (await order(U(5), S, 1)).json.order; // cancelled by the customer
await gw("POST", `/api/orders/${G.id}/cancel`, U(5));
const H = (await order(U(6), S, 1)).json.order; // still pending
ok(await until(() => status(F.o.id) === "FAILED") && status(G.id) === "CANCELLED" && status(H.id) === "PENDING", "one failed, one cancelled, one pending");
// releases go through a queue too: wait until only the pending order still holds a ticket
await until(async () => { const t = (await host("GET", `/events/${S}`)).json.event.tickets; return t.sold === 6 && t.reserved === 1; });

// Spread the payments over time: two on day0 (10:15, 10:45), one on day0+2 (09:00).
setPaidAt(A.id, at(day0, 10 * HOUR + 15 * 60000));
setPaidAt(B.id, at(day0, 10 * HOUR + 45 * 60000));
setPaidAt(C.id, at(day0, 2 * DAY + 9 * HOUR));

console.log("\n--- per-event statistics");
let r = await stats(S);
let st = r.json;
ok(r.status === 200 && st.event.id === S && st.event.title === "Stat Show" && st.event.status === "PUBLISHED" && st.event.price === 2000, "event summary", r.text);
ok(st.tickets.total === 40 && st.tickets.sold === 6 && st.tickets.reserved === 1 && st.tickets.available === 33 && st.tickets.sellThroughPercent === 15, "ticket counts and sell-through (6 of 40 = 15%)", JSON.stringify(st.tickets));
ok(st.sales.paidOrders === 3 && st.sales.ticketsSold === 6 && st.sales.grossRevenueCents === 12000 && st.sales.refundedCents === 0 && st.sales.netRevenueCents === 12000 && st.sales.averageOrderCents === 4000, "sales: 3 orders, 6 tickets, $120.00 gross = net, average $40.00", JSON.stringify(st.sales));
ok(st.funnel.totalOrders === 6 && st.funnel.paid === 3 && st.funnel.failed === 1 && st.funnel.cancelled === 1 && st.funnel.pending === 1 && st.funnel.failedReasons.PAYMENT_EXPIRED === 1 && st.funnel.cancelledReasons.CANCELLED_BY_CUSTOMER === 1, "funnel counts with reasons", JSON.stringify(st.funnel));
ok(st.funnel.conversionRate === 0.6, "conversion = paid / (paid + failed + cancelled by customer) = 3/5; the pending order is not counted yet", String(st.funnel.conversionRate));
const pts = st.series.points;
ok(st.series.bucket === "day" && pts.length === 4 && pts[0].start === day0.toISOString() && pts[3].start === today.toISOString(), "daily series runs from the first sale to today", JSON.stringify(st.series));
ok(pts[0].orders === 2 && pts[0].tickets === 3 && pts[0].revenueCents === 6000, "day 1: two orders, 3 tickets, $60.00", JSON.stringify(pts[0]));
ok(pts[1].orders === 0 && pts[1].tickets === 0 && pts[1].revenueCents === 0, "days without sales are zero-filled", JSON.stringify(pts[1]));
ok(pts[2].orders === 1 && pts[2].tickets === 3 && pts[2].revenueCents === 6000 && pts[3].orders === 0, "day 3: one order, 3 tickets, $60.00; today so far: nothing", JSON.stringify(pts.slice(2)));
ok(pts.reduce((n, p) => n + p.revenueCents, 0) === st.sales.grossRevenueCents, "the series adds up to the gross revenue");

r = await stats(S, `?bucket=hour&from=${encodeURIComponent(at(day0, 10 * HOUR).toISOString())}&to=${encodeURIComponent(at(day0, 13 * HOUR).toISOString())}`);
ok(r.status === 200 && r.json.series.bucket === "hour" && r.json.series.points.length === 3 && r.json.series.points[0].orders === 2 && r.json.series.points[0].revenueCents === 6000 && r.json.series.points[1].orders === 0 && r.json.series.points[2].start === at(day0, 12 * HOUR).toISOString(), "hourly series for a window (10:00-13:00, `to` exclusive)", r.text);
ok(r.json.sales.grossRevenueCents === 12000, "...while the sales totals stay all-time");
r = await stats(S, `?from=${encodeURIComponent(at(day0, 2 * DAY).toISOString())}`);
ok(r.json.series.points.length === 2 && r.json.series.points[0].orders === 1, "`from` alone narrows the daily series", r.text);

console.log("\n--- statistics: validation and access");
r = await stats(S, "?bucket=week"); ok(r.status === 400, "unknown bucket -> 400", r.text);
r = await stats(S, "?from=yesterday"); ok(r.status === 400, "invalid date -> 400", r.text);
r = await stats(S, `?from=${encodeURIComponent(iso(DAY))}&to=${encodeURIComponent(iso(-DAY))}`);
ok(r.status === 400 && r.json.code === "INVALID_RANGE", "from after to -> 400 INVALID_RANGE", r.text);
r = await stats(S, `?bucket=hour&from=${encodeURIComponent(iso(-30 * DAY))}`);
ok(r.status === 400 && r.json.code === "RANGE_TOO_LARGE" && r.json.error.includes("500"), "720 hourly buckets -> 400 RANGE_TOO_LARGE (limit 500)", r.text);
r = await stats(S, "", ORG2); ok(r.status === 404, "another organizer cannot read it (404)", r.status);
r = await call(GW, "GET", `/api/host/events/${S}/stats`, { token: U(1) }); ok(r.status === 403, "a customer cannot (403)", r.status);
r = await call(GW, "GET", `/api/host/events/${S}/stats`); ok(r.status === 401, "no token -> 401", r.status);
r = await host("GET", "/events/not-a-uuid/stats"); ok(r.status === 404, "malformed id -> 404", r.status);
r = await call(ORD, "GET", `/internal/events/${S}/stats`); ok(r.status === 403, "order-service endpoint needs the internal secret", r.status);
r = await gw("GET", `/api/orders/internal/events/${S}/stats`, U(1)); ok(r.status === 404, "and is not reachable through the gateway", r.status);
r = await call(ORD, "GET", `/internal/events/${S}/stats?bucket=day&extra=1`, { headers: { "x-internal-secret": INTERNAL } });
ok(r.status === 400, "unknown query parameters are rejected", r.status);

console.log("\n--- an event with no sales yet");
const Z = await mk({ title: "Quiet Show", totalTickets: 20 });
r = await stats(Z);
ok(r.status === 200 && r.json.sales.paidOrders === 0 && r.json.sales.grossRevenueCents === 0 && r.json.sales.averageOrderCents === null && r.json.funnel.totalOrders === 0 && r.json.funnel.conversionRate === null && r.json.series.points.length === 0 && r.json.tickets.sellThroughPercent === 0, "zeros, null average and conversion, empty series", r.text);
const Dr = await mk({ title: "Draft Show", totalTickets: 10 }, false);
r = await stats(Dr);
ok(r.status === 200 && r.json.event.status === "DRAFT" && r.json.event.totalTickets === 10 && r.json.sales.paidOrders === 0, "a draft works too", r.text);

console.log("\n--- overview of all events");
r = await host("GET", "/stats");
let ov = r.json;
ok(r.status === 200 && ov.total === 3 && ov.events.length === 3, "three events (published with sales, published without, draft)", r.text);
ok(ov.totals.events === 3 && ov.totals.ticketsTotal === 60 && ov.totals.ticketsSold === 6 && ov.totals.ticketsReserved === 1 && ov.totals.paidOrders === 3 && ov.totals.grossRevenueCents === 12000 && ov.totals.netRevenueCents === 12000, "totals across every event", JSON.stringify(ov.totals));
const row = ov.events.find((e) => e.id === S);
ok(row && row.title === "Stat Show" && row.sales.grossRevenueCents === 12000 && row.tickets.sellThroughPercent === 15 && ov.events[0].id === Dr, "per-event rows (newest first) with sales and sell-through", JSON.stringify(row));
r = await host("GET", "/stats?status=PUBLISHED");
ok(r.json.total === 2 && r.json.totals.events === 2 && r.json.events.every((e) => e.status === "PUBLISHED"), "status filter applies to the totals too", JSON.stringify(r.json.totals));
const draftRow = ov.events.find((e) => e.id === Dr);
ok(draftRow.totalTickets === 10 && draftRow.tickets.total === 0 && draftRow.tickets.sellThroughPercent === 0, "a draft shows its planned size; ticket rows only exist once published", JSON.stringify(draftRow));
r = await host("GET", "/stats?limit=1&page=2");
ok(r.json.events.length === 1 && r.json.total === 3 && r.json.totals.events === 3 && r.json.totals.grossRevenueCents === 12000, "totals cover all events, not just the page", r.text);
r = await host("GET", "/stats?limit=500"); ok(r.status === 400, "limit above 50 -> 400", r.status);
r = await host("GET", "/stats", undefined, ORG2); ok(r.status === 200 && r.json.total === 0 && r.json.totals.grossRevenueCents === 0, "another organizer sees only their own (nothing)", r.text);
r = await call(GW, "GET", "/api/host/stats", { token: U(1) }); ok(r.status === 403, "customers cannot (403)", r.status);

console.log("\n--- after the organizer cancels the event");
await host("POST", `/events/${S}/cancel`);
await until(async () => (await host("GET", `/events/${S}/refunds`)).json?.complete, 40000);
r = await stats(S);
st = r.json;
ok(st.event.status === "CANCELLED" && st.sales.paidOrders === 3 && st.sales.grossRevenueCents === 12000 && st.sales.refundedCents === 12000 && st.sales.refundPendingCents === 0 && st.sales.netRevenueCents === 0 && st.sales.ticketsRefunded === 6, "gross stays, refunds are shown, net revenue is $0.00", JSON.stringify(st.sales));
ok(st.funnel.refunded === 3 && st.funnel.paid === 0 && st.funnel.cancelled === 2 && st.funnel.cancelledReasons.EVENT_CANCELLED === 1 && st.funnel.pending === 0, "funnel: 3 refunded, the pending order was cancelled because of the event", JSON.stringify(st.funnel));
ok(st.funnel.conversionRate === 0.6, "conversion is unchanged: refunds and event cancellations are not the buyers' decision", String(st.funnel.conversionRate));
ok(st.series.points.reduce((n, p) => n + p.revenueCents, 0) === 12000 && st.series.points[0].orders === 2, "the time series still shows when the sales happened (paidAt is not touched by refunds)", JSON.stringify(st.series.points));
r = await host("GET", "/stats");
ok(r.json.totals.grossRevenueCents === 12000 && r.json.totals.refundedCents === 12000 && r.json.totals.netRevenueCents === 0, "overview totals follow", JSON.stringify(r.json.totals));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
