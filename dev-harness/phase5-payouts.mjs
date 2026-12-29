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
const pg = require("pg");
const ADMIN = tok("admin-1", "ADMIN");
const withPassword = (m, p, body) => (m === "PUT" && p === "/method" ? { password: "correct-password", ...body } : body);
const mine = (m, p, body, token = ORG) => gw(m, "/api/payouts" + p, token, withPassword(m, p, body));
const admin = (m, p, body, token = ADMIN) => gw(m, "/api/admin/payouts" + p, token, body);
const endAgo = (id, days) => sql("inv_test", `UPDATE "Event" SET "startsAt" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '${days * 24 + 2} hours', "endsAt" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '${days * 24} hours' WHERE id='${id}'`);
async function paid(user, eventId, quantity) {
  const res = await buy(user, eventId, quantity);
  const id = res.json.order.id;
  await gw("POST", `/api/orders/${id}/pay`, U(user));
  await stripeWebhook("checkout.session.completed", { id: sessions().at(-1).id, metadata: { orderId: id }, payment_intent: `pi_${id}` });
  await until(() => status(id) === "PAID", 5000);
  return id;
}
const balance = async (token = ORG) => (await mine("GET", "/balance", undefined, token)).json;

console.log("\n--- payout details");
ok((await mine("GET", "/method")).json?.method === null, "nothing saved yet");
r = await mine("PUT", "/method", { type: "BANK", accountHolder: "Asha Rao", accountNumber: "123456786789", ifsc: "hdfc0001234" });
ok(r.status === 200 && r.json.method.hint === "••••6789" && !r.text.includes("123456786789"), "bank saved, shown masked", r.text);
const enc = sql("ord_test", `SELECT encrypted FROM "PayoutMethod" WHERE "organizerId"='org-5'`);
ok(enc.startsWith("v1:") && !enc.includes("123456786789") && !enc.includes("Asha"), "stored encrypted", enc);
r = await mine("PUT", "/method", { type: "UPI", upiId: "asha.rao@okaxis" });
ok(r.status === 200 && r.json.method.hint === "••••ao@okaxis", "replaced by UPI, masked", r.text);
ok((await mine("PUT", "/method", { type: "UPI", upiId: "nope" })).status === 400, "bad UPI id -> 400");
ok((await mine("PUT", "/method", { type: "BANK", accountHolder: "A R", accountNumber: "12", ifsc: "x" })).status === 400, "bad bank details -> 400");
ok((await mine("PUT", "/method", { type: "PAYPAL", email: "a@b.com", accountNumber: "1" })).status === 400, "unknown field -> 400");
ok((await mine("GET", "/method", undefined, U("a"))).status === 403, "a customer -> 403");
ok((await gw("GET", "/api/payouts/balance")).status === 401, "anonymous -> 401");
ok((await admin("GET", "", undefined, ORG)).status === 403, "an organizer cannot use the admin routes");
ok((await gw("GET", "/api/orders/admin/payouts", ADMIN)).status === 404 && (await gw("GET", "/api/orders/payouts/balance", ORG)).status === 404, "no second path through /api/orders");

const change = (password) => gw("PUT", "/api/payouts/method", ORG, { type: "UPI", upiId: "thief@okaxis", ...(password !== undefined && { password }) });
r = await change();
ok(r.status === 400 && r.json.code === "PASSWORD_REQUIRED", "changing details without a password -> 400", r.text);
r = await change("guess-123");
ok(r.status === 403 && r.json.code === "WRONG_PASSWORD", "wrong password -> 403 (not 401)", r.text);
ok((await mine("GET", "/method")).json.method.hint === "••••ao@okaxis", "details unchanged");

console.log("\n--- balance");
const show = await mk(), later = await mk(), small = await mk({ price: 500 });
await paid("a", show, 2); await paid("b", later, 1);
let b = await balance();
ok(b.availableCents === 0 && b.heldSalesCents === 6000 && b.canWithdraw === false, "nothing withdrawable before the event ends", JSON.stringify(b));
endAgo(show, 1);
ok((await balance()).availableCents === 0, "ended 1 day ago: still held");
endAgo(show, 4);
b = await balance();
ok(b.grossCents === 4000 && b.feeCents === 400 && b.availableCents === 3600 && b.heldSalesCents === 2000 && b.canWithdraw, "ended 4 days ago: sales minus 10%", JSON.stringify(b));
ok((await balance(ORG2)).availableCents === 0, "another organizer sees nothing of it");

console.log("\n--- minimum and missing details");
const poor = await mk({ price: 500 }, false);
const s2 = (await host("POST", "/events", { title: "Small one", category: "CLUB", startsAt: iso(30 * DAY), venueName: "Hall", venueAddress: "1 Road", city: "Pune", price: 500, totalTickets: 5 }, ORG2)).json.event.id;
await host("POST", `/events/${s2}/publish`, undefined, ORG2);
await paid("c", s2, 1); endAgo(s2, 4);
r = await mine("POST", "", {}, ORG2);
ok(r.status === 409 && r.json.code === "PAYOUT_METHOD_REQUIRED", "no saved details -> 409", r.text);
await mine("PUT", "/method", { type: "PAYPAL", email: "club@example.com" }, ORG2);
r = await mine("POST", "", {}, ORG2);
ok(r.status === 409 && r.json.code === "BELOW_MINIMUM" && r.json.availableCents === 450, "$4.50 is below the $10 minimum", r.text);
ok((await mine("POST", "", { amountCents: 999999 })).status === 400, "the client cannot choose the amount");

console.log("\n--- withdrawing");
const tries = await Promise.all(Array.from({ length: 5 }, () => mine("POST", "", {})));
const made = tries.filter((x) => x.status === 201);
ok(made.length === 1 && tries.filter((x) => x.json.code === "BELOW_MINIMUM").length === 4, "5 simultaneous clicks -> one request", tries.map((x) => x.status).join());
const p1 = made[0].json.payout;
ok(p1.status === "REQUESTED" && p1.amountCents === 3600 && p1.feeCents === 400 && p1.method.hint === "••••ao@okaxis", "amount, fee and masked method stored", JSON.stringify(p1));
b = await balance();
ok(b.availableCents === 0 && b.pendingPayoutCents === 3600, "balance is now zero", JSON.stringify(b));
const alert = await until(() => emails().find((e) => e.to === "admin@test.local" && e.html.includes(p1.id)));
ok(alert && !JSON.stringify(alert).includes("okaxis"), "admin is emailed id and amount, no payout details", JSON.stringify(alert));

console.log("\n--- admin");
await mine("PUT", "/method", { type: "UPI", upiId: "changed@okicici" });
r = await admin("GET", `/${p1.id}`);
ok(r.status === 200 && r.json.payout.details.upiId === "asha.rao@okaxis", "admin sees the details as they were at request time", r.text);
r = await admin("GET", "?status=REQUESTED");
ok(r.json.total === 1 && !r.text.includes("asha.rao"), "the list stays masked", r.text);
ok((await admin("POST", `/${p1.id}/paid`, { transactionRef: "UTR123456", paidInrPaise: 300000 })).status === 409, "cannot be paid before approval");
ok((await admin("POST", `/${p1.id}/approve`)).json.payout.status === "IN_PROGRESS", "approve -> IN_PROGRESS");
ok((await admin("POST", `/${p1.id}/approve`)).status === 409, "approving twice -> 409");
ok((await mine("GET", "")).json.payouts[0].status === "IN_PROGRESS", "organizer sees it in progress");
ok((await admin("POST", `/${p1.id}/paid`, { transactionRef: "UTR123456" })).json.code === "INR_AMOUNT_REQUIRED", "UPI needs the INR amount");
r = await admin("POST", `/${p1.id}/paid`, { transactionRef: "UTR123456", paidInrPaise: 300000 });
ok(r.status === 200 && r.json.payout.status === "PAID" && r.json.payout.paidInrPaise === 300000, "mark paid", r.text);
ok((await admin("POST", `/${p1.id}/reject`, { reason: "too late" })).status === 409, "a paid request cannot be rejected");
const sent = await until(() => emails().find((e) => e.to === "org-5@test.local" && e.html.includes("UTR123456")));
ok(sent && sent.html.includes("3000.00"), "organizer is emailed the reference and INR amount", JSON.stringify(sent));
ok((await admin("GET", "/no-such-id")).status === 404, "unknown id -> 404");

console.log("\n--- new sales and rejection");
endAgo(later, 4);
b = await balance();
ok(b.availableCents === 1800 && b.paidOutCents === 3600, "only sales not yet withdrawn are offered", JSON.stringify(b));
const p2 = (await mine("POST", "", {})).json.payout;
await admin("POST", `/${p2.id}/approve`);
ok((await admin("POST", `/${p2.id}/reject`, {})).status === 400, "a rejection needs a reason");
r = await admin("POST", `/${p2.id}/reject`, { reason: "UPI id bounced" });
b = await balance();
ok(r.json.payout.status === "REJECTED" && b.availableCents === 1800, "rejected amount returns to the balance", JSON.stringify(b));

const bounced = await until(() => emails().find((e) => e.to === "org-5@test.local" && e.subject.includes("not approved") && e.html.includes(p2.id)));
ok(bounced && bounced.html.includes("UPI id bounced") && bounced.html.includes("$18.00"), "rejection emailed with amount and reason", JSON.stringify(bounced));

console.log("\n--- no refunds after money can have left");
r = await host("POST", `/events/${show}/cancel`);
ok(r.status === 409 && r.json.code === "CANCEL_WINDOW_CLOSED", "paid-out event cannot be cancelled", r.text);
r = await host("PATCH", `/events/${show}`, { startsAt: iso(10 * DAY), endsAt: iso(11 * DAY) });
ok(r.status === 409 && r.json.code === "EVENT_ENDED", "...nor moved into the future to reopen it", r.text);
ok((await host("PATCH", `/events/${show}`, { title: "Renamed afterwards" })).status === 200, "other edits still work");
const running = await mk();
sql("inv_test", `UPDATE "Event" SET "startsAt" = (NOW() AT TIME ZONE 'UTC') - INTERVAL '10 days', "endsAt" = (NOW() AT TIME ZONE 'UTC') + INTERVAL '2 days' WHERE id='${running}'`);
ok((await host("PATCH", `/events/${running}`, { endsAt: iso(-5 * DAY) })).status === 400, "a running event cannot be back-dated to unlock money early");
ok((await host("PATCH", `/events/${running}`, { endsAt: iso(3 * DAY) })).status === 200, "but it can be extended");
const rained = await mk();
await paid("d", rained, 2); endAgo(rained, 1);
ok((await host("POST", `/events/${rained}/cancel`)).status === 200, "within 3 days of ending, cancelling still works");
endAgo(rained, 9);
b = await balance();
ok(b.availableCents === 1800 && b.heldSalesCents === 0, "a cancelled event's sales never count", JSON.stringify(b));

console.log("\n--- cancel in flight while the balance is read");
const race = await mk();
await paid("e", race, 1); endAgo(race, 4);
const c = new pg.Client({ connectionString: "postgresql://rx:rx@localhost:5432/inv_test" });
await c.connect();
await c.query("BEGIN");
await c.query(`UPDATE "Event" SET status='CANCELLED' WHERE id=$1`, [race]);
const pending = balance();
await sleep(1000);
await c.query("COMMIT"); await c.end();
b = await pending;
ok(b.availableCents === 1800, "the read waits for the cancel and leaves the event out", JSON.stringify(b));

console.log("\n--- dashboard refunds and chargebacks");
const ORG7 = tok("org-7", "ORGANIZER");
const gig = (await host("POST", "/events", { title: "Refund night", category: "CLUB", startsAt: iso(30 * DAY), venueName: "Hall", venueAddress: "1 Road", city: "Pune", price: 2000, totalTickets: 20 }, ORG7)).json.event.id;
await host("POST", `/events/${gig}/publish`, undefined, ORG7);
await mine("PUT", "/method", { type: "UPI", upiId: "seven@okaxis" }, ORG7);
const A = await paid("fa", gig, 2), B = await paid("fb", gig, 1), C = await paid("fc", gig, 1);
const codeOf = async (user, id) => (await until(async () => { const x = await gw("GET", `/api/orders/${id}/tickets`, U(user)); return x.status === 200 ? x : null; })).json.tickets[0].code;
const codeA = await codeOf("fa", A), codeB = await codeOf("fb", B), codeC = await codeOf("fc", C);
const scan = (code) => host("POST", `/events/${gig}/check-in`, { code }, ORG7);
const refunded = (id, amount, full) => stripeWebhook("charge.refunded", { id: `ch_${id}`, payment_intent: `pi_${id}`, amount_refunded: amount, refunded: full });
const dispute = (type, id, dp, st) => stripeWebhook(`charge.dispute.${type}`, { id: dp, payment_intent: `pi_${id}`, status: st });
const voidedCount = () => Number(sql("inv_test", `SELECT COUNT(*) FROM "Ticket" WHERE "eventId"='${gig}' AND "voidedAt" IS NOT NULL`));
const gross = async () => (await balance(ORG7)).grossCents;

await refunded(A, 1000, false); await refunded(A, 500, false);
endAgo(gig, 4);
ok((await gross()) === 7000, "partial refund comes off the balance, a late older event is ignored", await gross());
ok((await scan(codeA)).status === 200, "partly refunded order still gets in");

await refunded(B, 2000, true);
ok(status(B) === "REFUNDED" && (await gross()) === 5000, "full dashboard refund -> REFUNDED, off the balance", status(B));
await until(() => voidedCount() === 1);
r = await scan(codeB);
ok(r.status === 409 && r.json.code === "TICKET_VOIDED", "its ticket is refused at the door", r.text);
ok((await gw("GET", `/api/orders/${B}/tickets`, U("fb"))).status === 409, "...and no longer shown to the buyer");
ok(await until(() => emailsTo("user-fb@test.local", "refund").length === 1), "buyer is told about the refund");
r = await host("GET", `/events/${gig}/stats`, undefined, ORG7);
ok(r.json.sales?.refundedCents === 3000, "stats include both refunds", r.text);

await dispute("created", C, "dp_1", "needs_response");
ok((await gross()) === 3000, "open dispute is held back from the balance", await gross());
await until(() => voidedCount() === 2);
ok((await scan(codeC)).json.code === "TICKET_VOIDED", "disputed ticket is refused");
await dispute("closed", C, "dp_1", "won");
await until(() => voidedCount() === 1);
ok((await gross()) === 5000, "dispute won -> back in the balance", await gross());
await dispute("created", C, "dp_1", "needs_response");
ok((await gross()) === 5000, "a late 'created' does not reopen a closed dispute", await gross());
ok((await scan(codeC)).status === 200, "ticket works again");

console.log("\n--- refund after a withdrawal request");
const q1 = (await mine("POST", "", {}, ORG7)).json.payout;
ok(q1?.amountCents === 4500, "request for 5000 less 10%", JSON.stringify(q1));
await dispute("created", C, "dp_2", "needs_response");
ok((await admin("GET", `/${q1.id}`)).json.payout.overdrawnCents === 2000, "admin sees it is now too large");
r = await admin("POST", `/${q1.id}/approve`);
ok(r.status === 409 && r.json.code === "BALANCE_CHANGED", "cannot be approved", r.text);
await admin("POST", `/${q1.id}/reject`, { reason: "chargeback received" });
const q2 = (await mine("POST", "", {}, ORG7)).json.payout;
ok(q2?.amountCents === 2700, "new request leaves the disputed sale out", JSON.stringify(q2));
await admin("POST", `/${q2.id}/approve`);
await admin("POST", `/${q2.id}/paid`, { transactionRef: "UTR999999", paidInrPaise: 220000 });
await dispute("closed", C, "dp_2", "lost");
await refunded(A, 4000, true);
b = await balance(ORG7);
ok(b.availableCents === 0 && b.grossCents === -3000, "refunded after payout: owed amount is carried forward", JSON.stringify(b));

ok(!fs.readdirSync(".").filter((f) => f.endsWith(".log")).some((f) => /123456786789|asha\.rao|club@example|changed@okicici/.test(fs.readFileSync(f, "utf8"))), "no payout details in any log");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
