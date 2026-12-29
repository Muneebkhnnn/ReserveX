// Phase 4, part 1: event cancellation and refunds. Runs against the sandbox stack (see README.md).
//   cd /tmp/rx3 && node phase4-refunds.mjs
import crypto from "crypto";
import fs from "fs";
import { execSync, spawn } from "child_process";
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
const ORG = tok("org-1", "ORGANIZER"), ORG2 = tok("org-2", "ORGANIZER");
async function call(base, method, path, { body, token, headers = {} } = {}) {
  if (base === GW) resetLimits();
  const res = await fetch(base + path, { method, signal: AbortSignal.timeout(60000), headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
const gw = (m, p, token, body) => call(GW, m, p, { token, body });
const host = (m, p, body, token = ORG) => gw(m, "/api/host" + p, token, body);
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const DAY = 86400000;
async function mk(over = {}) {
  const r = await host("POST", "/events", { title: "Neon Nights", category: "CLUB", startsAt: iso(30 * DAY), venueName: "Warehouse 9", city: "Pune", price: 2500, totalTickets: 20, maxPerCustomer: 4, ...over });
  const id = r.json.event.id; await host("POST", `/events/${id}/publish`); return id;
}
const counts = async (id) => (await host("GET", `/events/${id}`)).json.event.tickets;
const order = (token, eventId, quantity) => gw("POST", "/api/orders", token, { eventId, quantity });
async function until(fn, ms = 20000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await sleep(300); } return null; }
const readLines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const emails = () => readLines("sent.jsonl");
const emailsTo = (to, part) => emails().filter((e) => e.to === to && e.subject.includes(part));
const emailTo = (to, part) => emailsTo(to, part)[0];
const sessions = () => readLines("stripe-created.jsonl");
const refundsCreated = () => readLines("refunds-created.jsonl");
let evtN = 0;
const stripeWebhook = (type, object, id = `evt_${++evtN}_${Date.now()}`) => {
  const payload = JSON.stringify({ id, type, data: { object } });
  const header = stripeLib.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return fetch(GW + "/api/orders/webhooks/stripe", { method: "POST", headers: { "content-type": "application/json", "stripe-signature": header }, body: payload }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => ({})), id }));
};
const U = (n) => tok("user-" + n);
const row = (id) => {
  const [status, attempts, error, refundId, closed, refundedAt] = sql("ord_test", `SELECT status, "refundAttempts", COALESCE("refundError",''), COALESCE("stripeRefundId",''), COALESCE("closedReason",''), COALESCE("refundedAt"::text,'') FROM "Order" WHERE id='${id}'`).split("|");
  return { status, attempts: Number(attempts), error, refundId, closed, refundedAt };
};
const statusIs = (id, s) => () => row(id).status === s;
const setMode = (pi, mode) => fs.writeFileSync(`/tmp/rx3/refund-mode-${pi}`, mode);
const refundObj = (refundId, status, pi, orderId, extra = {}) => ({ id: refundId, object: "refund", status, payment_intent: pi, metadata: { orderId }, ...extra });

// Books `quantity` tickets and pays: Stripe checkout session, then the signed "completed" webhook.
async function buyPaid(user, eventId, quantity, mode) {
  const r = await order(U(user), eventId, quantity);
  const o = r.json.order;
  await gw("POST", `/api/orders/${o.id}/pay`, U(user));
  const sessionId = sessions().at(-1).id;
  const pi = `pi_${o.id}`;
  if (mode) setMode(pi, mode);
  await stripeWebhook("checkout.session.completed", { id: sessionId, metadata: { orderId: o.id }, payment_intent: pi });
  await until(statusIs(o.id, "PAID"), 5000);
  return { order: o, pi, sessionId, user: `user-${user}@test.local` };
}

// ------------------------------------------------------------------------------------------------
console.log("\n--- cancelling an event that has sales");
const draftId = (await host("POST", "/events", { title: "Draft", startsAt: iso(9 * DAY), venueName: "Park", city: "Delhi", price: 100, totalTickets: 10 })).json.event.id;
const outboxBefore = Number(sql("inv_test", `SELECT COUNT(*) FROM "OutboxEvent"`));
let r = await host("POST", `/events/${draftId}/cancel`);
ok(r.status === 200 && r.json.event.status === "CANCELLED", "a draft can still be cancelled");
ok(Number(sql("inv_test", `SELECT COUNT(*) FROM "OutboxEvent"`)) === outboxBefore, "cancelling a draft tells order-service nothing (no orders can exist)");

const E = await mk({ title: "Stormy Night", price: 2000, totalTickets: 20, maxPerCustomer: 4 });
const A = await buyPaid(1, E, 2);
const B = await buyPaid(2, E, 1);
const C = (await order(U(3), E, 2)).json.order; // reserved, payment never started
const D = (await order(U(4), E, 1)).json.order; // checkout session open
await gw("POST", `/api/orders/${D.id}/pay`, U(4));
const sidD = sessions().at(-1).id;
const EO = await mk({ title: "Other Show", price: 1000 });
const OO = await buyPaid(5, EO, 1); // an unrelated event must not be touched
ok(row(A.order.id).status === "PAID" && row(B.order.id).status === "PAID" && row(OO.order.id).status === "PAID", "setup: three paid orders");
await until(async () => (await counts(E)).sold === 3); // selling is asynchronous (outbox -> queue)
let c = await counts(E);
ok(c.sold === 3 && c.reserved === 3, "setup: 3 sold, 3 held (one unpaid order, one in checkout)", JSON.stringify(c));

r = await host("GET", `/events/${E}/refunds`);
ok(r.status === 409, "refund status of an event that is not cancelled -> 409", r.text);
r = await host("POST", `/events/${E}/cancel`, undefined, ORG2);
ok(r.status === 404, "another organizer cannot cancel it (404)", r.status);
r = await host("POST", `/events/${E}/cancel`);
ok(r.status === 200 && r.json.event.status === "CANCELLED" && r.json.event.cancelledAt, "organizer cancels an event with sold tickets", r.text);
r = await host("POST", `/events/${E}/cancel`);
ok(r.status === 409, "cancelling twice -> 409", r.text);
r = await order(U(9), E, 1);
ok(r.status === 409 && r.json.code === "EVENT_CANCELLED", "new bookings are refused at once", r.text);
r = await gw("GET", `/api/inventory/events/${E}`);
ok(r.status === 200 && r.json.event.status === "CANCELLED" && r.json.event.salesOpen === false, "public page shows the event as cancelled", r.text);

console.log("\n--- paid orders are refunded");
const refunded = await until(() => row(A.order.id).status === "REFUNDED" && row(B.order.id).status === "REFUNDED", 20000);
ok(refunded, "both paid orders reach REFUNDED", JSON.stringify([row(A.order.id), row(B.order.id)]));
const ra = refundsCreated().filter((x) => x.metadata.orderId === A.order.id);
const rb = refundsCreated().filter((x) => x.metadata.orderId === B.order.id);
ok(ra.length === 1 && ra[0].amount === 4000 && ra[0].payment_intent === A.pi && ra[0].idempotencyKey === `refund-${A.order.id}`, "one Stripe refund for order A: 2 x 2000, idempotency key per order", JSON.stringify(ra));
ok(rb.length === 1 && rb[0].amount === 2000, "one Stripe refund for order B: 1 x 2000", JSON.stringify(rb));
r = await gw("GET", `/api/orders/${A.order.id}`, U(1));
ok(r.json.order.status === "REFUNDED" && r.json.order.closedReason === "EVENT_CANCELLED" && r.json.order.refundedAt, "customer sees REFUNDED / EVENT_CANCELLED with a refund date", r.text);
ok(row(A.order.id).refundId === ra[0].id, "the Stripe refund id is stored on the order");
r = await gw("GET", "/api/orders?status=REFUNDED", U(1));
ok(r.status === 200 && r.json.total === 1 && r.json.orders[0].id === A.order.id, "orders can be filtered by REFUNDED", r.text);
r = await gw("POST", `/api/orders/${A.order.id}/cancel`, U(1));
ok(r.status === 409, "a refunded order cannot be cancelled", r.text);
ok(row(OO.order.id).status === "PAID" && refundsCreated().every((x) => x.metadata.orderId !== OO.order.id), "an order of another event is untouched");
ok(sql("ord_test", `SELECT status FROM "Order" WHERE id='old-order'`) === "PAID", "legacy order (no event) is untouched");

console.log("\n--- unpaid orders are cancelled and released");
ok(await until(statusIs(C.id, "CANCELLED")) && await until(statusIs(D.id, "CANCELLED")), "reserved and in-checkout orders become CANCELLED", JSON.stringify([row(C.id), row(D.id)]));
ok(row(C.id).closed === "EVENT_CANCELLED" && row(D.id).closed === "EVENT_CANCELLED", "closedReason EVENT_CANCELLED");
ok(await until(async () => (await counts(E)).reserved === 0), "their tickets are released", JSON.stringify(await counts(E)));
c = await counts(E);
ok(c.sold === 3, "sold tickets stay SOLD (the event's status says they are void)", JSON.stringify(c));
await stripeWebhook("checkout.session.expired", { id: sidD, metadata: { orderId: D.id } });
ok(row(D.id).status === "CANCELLED", "a late 'session expired' webhook does not overwrite CANCELLED");

console.log("\n--- emails");
const m1 = await until(() => emailTo(A.user, "refund is on the way"));
ok(m1 && m1.subject.includes("Stormy Night") && m1.html.includes("$40.00") && m1.html.includes("2 tickets") && m1.html.includes(A.order.id), "buyer is told the event was cancelled and how much is coming back", m1?.html);
const m2 = await until(() => emailTo(A.user, "has been issued"));
ok(m2 && m2.html.includes("$40.00") && m2.html.includes(ra[0].id), "and again when the refund has been issued (with the refund reference)", m2?.html);
const m3 = await until(() => emailTo("user-3@test.local", "has been cancelled"));
ok(m3 && m3.subject === "Stormy Night has been cancelled" && m3.html.includes("No payment was taken") && m3.html.includes("2 tickets"), "unpaid reservation holder is told, and that nothing was charged", m3?.html);
ok(await until(() => emailTo("user-4@test.local", "has been cancelled")), "so is the buyer whose checkout was open");
ok(emails().filter((e) => e.to === OO.user).length === 1, "the other event's buyer only has their confirmation email");

console.log("\n--- organizer's refund status");
r = await until(async () => { const x = await host("GET", `/events/${E}/refunds`); return x.json?.complete ? x : null; });
ok(r && r.json.ordersNotified === true && r.json.refunds.refunded === 2 && r.json.refunds.refundedAmountCents === 6000 && r.json.refunds.pending === 0 && r.json.refunds.failing === 0 && r.json.refunds.outstandingAmountCents === 0, "refund summary: 2 refunded, $60.00, nothing outstanding", r?.text);
r = await host("GET", `/events/${E}/refunds`, undefined, ORG2);
ok(r.status === 404, "another organizer cannot read it (404)", r.status);
r = await call(GW, "GET", `/api/host/events/${E}/refunds`, { token: U(1) });
ok(r.status === 403, "a customer cannot read it (403)", r.status);

console.log("\n--- idempotency and security");
const before = refundsCreated().length;
const mailsBefore = emails().length;
let w = await stripeWebhook("refund.updated", refundObj(ra[0].id, "succeeded", A.pi, A.order.id));
ok(w.status === 200 && row(A.order.id).status === "REFUNDED", "a refund webhook for an already refunded order is harmless");
w = await stripeWebhook("refund.updated", refundObj(ra[0].id, "succeeded", A.pi, A.order.id), w.id);
ok(w.status === 200 && w.json.duplicate === true, "the same webhook delivered twice is a no-op");
r = await call(ORD, "POST", "/internal/events/cancelled", { body: { eventId: E, eventName: "Stormy Night", cancelledAt: iso(0) }, headers: { "x-internal-secret": INTERNAL } });
ok(r.status === 200, "order-service accepts the cancellation notice again (inventory delivers at least once)", r.text);
await sleep(2500);
ok(refundsCreated().length === before && emails().length === mailsBefore, "...and creates no second refund and sends no second email");
r = await gw("POST", "/api/orders/internal/events/cancelled", U(1), { eventId: E, cancelledAt: iso(0) });
ok(r.status === 404, "the internal endpoint is not reachable through the gateway", r.status);
r = await call(ORD, "POST", "/internal/events/cancelled", { body: { eventId: E, cancelledAt: iso(0) } });
ok(r.status === 403, "...and needs the internal secret on the service itself", r.status);
r = await call(ORD, "POST", "/internal/events/cancelled", { body: { eventId: E, cancelledAt: "yesterday" }, headers: { "x-internal-secret": INTERNAL } });
ok(r.status === 400, "invalid body -> 400", r.status);
r = await call(ORD, "GET", `/internal/events/${E}/refunds`);
ok(r.status === 403, "refund summary needs the internal secret", r.status);
ok(await until(() => Number(sql("inv_test", `SELECT COUNT(*) FROM "OutboxEvent" WHERE "publishedAt" IS NULL`)) === 0, 5000), "inventory's outbox rows are all delivered");

console.log("\n--- refund edge cases (one event, eight orders)");
const E2 = await mk({ title: "Rainy Gig", price: 1500, totalTickets: 30 });
const G = await buyPaid(10, E2, 1, "pending");          // finished by a refund.updated webhook
const H = await buyPaid(11, E2, 1, "pending");          // finished by the reconciler (webhook never arrives)
const N = await buyPaid(12, E2, 1, "pending");          // finished by charge.refunded
const K = await buyPaid(13, E2, 1, "pending");          // Stripe reports the refund as failed
const I = await buyPaid(14, E2, 1, "error-transient");  // Stripe API down, comes back
const J = await buyPaid(15, E2, 1, "error-permanent");  // charge too old
const L = await buyPaid(16, E2, 1, "already");          // already refunded in the Stripe dashboard
const F = await buyPaid(17, E2, 1, "failed");           // refund created as failed
ok([G, H, N, K, I, J, L, F].every((x) => row(x.order.id).status === "PAID"), "setup: eight paid orders with different Stripe behaviour");
r = await host("POST", `/events/${E2}/cancel`);
ok(r.status === 200, "cancel Rainy Gig");

const pendingOk = await until(() => [G, H, N, K].every((x) => row(x.order.id).status === "REFUND_PENDING" && row(x.order.id).refundId));
ok(pendingOk, "pending Stripe refunds: orders wait in REFUND_PENDING with the refund id stored", JSON.stringify([G, H, N, K].map((x) => row(x.order.id))));
const rid = (x) => row(x.order.id).refundId;
ok(emailTo(G.user, "refund is on the way") || await until(() => emailTo(G.user, "refund is on the way")), "buyer is told right away");
ok(!emailTo(G.user, "has been issued"), "but there is no 'issued' email while Stripe is still processing");
r = await gw("GET", `/api/orders/${G.order.id}`, U(10));
ok(r.json.order.status === "REFUND_PENDING" && r.json.order.refundedAt === null, "customer sees REFUND_PENDING", r.text);

w = await stripeWebhook("refund.updated", refundObj(rid(G), "succeeded", G.pi, G.order.id));
ok(row(G.order.id).status === "REFUNDED", "refund.updated (succeeded) completes the order");
ok(await until(() => emailTo(G.user, "has been issued")), "and sends the 'issued' email");
await stripeWebhook("charge.refunded", { id: "ch_x", object: "charge", refunded: false, payment_intent: N.pi });
ok(row(N.order.id).status === "REFUND_PENDING", "charge.refunded for a partial refund does not complete the order");
await stripeWebhook("charge.refunded", { id: "ch_x", object: "charge", refunded: true, payment_intent: N.pi });
ok(row(N.order.id).status === "REFUNDED" && row(N.order.id).refundId === rid(N), "charge.refunded (fully refunded) completes the order");
await stripeWebhook("refund.updated", refundObj(rid(K), "failed", K.pi, K.order.id, { failure_reason: "expired_or_canceled_card" }));
let k = row(K.order.id);
ok(k.status === "REFUND_PENDING" && k.error.includes("failed") && k.error.includes("expired_or_canceled_card") && k.attempts === 25, "a failed refund stays REFUND_PENDING, with the reason, and is not retried", JSON.stringify(k));

fs.writeFileSync(`/tmp/rx3/refund-settled-${rid(H)}`, "1");
sql("ord_test", `UPDATE "Order" SET "lastRefundAttemptAt" = NOW() - interval '30 minutes' WHERE id = '${H.order.id}'`);
console.log("      (waiting for the reconciler to find the refund that finished without a webhook)");
ok(await until(statusIs(H.order.id, "REFUNDED"), 45000), "reconciler asks Stripe about a pending refund and completes the order", JSON.stringify(row(H.order.id)));
ok(refundsCreated().filter((x) => x.metadata.orderId === H.order.id).length === 1, "...without creating a second refund");

ok(await until(() => row(I.order.id).error.includes("bad day") && row(I.order.id).attempts >= 1), "transient Stripe error: order stays REFUND_PENDING and the error is recorded", JSON.stringify(row(I.order.id)));
fs.unlinkSync(`/tmp/rx3/refund-mode-${I.pi}`);
ok(await until(statusIs(I.order.id, "REFUNDED"), 60000), "Stripe recovers: a retry completes the refund", JSON.stringify(row(I.order.id)));
ok(refundsCreated().filter((x) => x.metadata.orderId === I.order.id).length === 1 && row(I.order.id).error === "", "exactly one refund, error cleared");

ok(await until(() => row(J.order.id).error.includes("charge_expired_for_refund")), "permanent Stripe error is recorded", JSON.stringify(row(J.order.id)));
const jAttempts = row(J.order.id).attempts;
await sleep(9000);
ok(row(J.order.id).status === "REFUND_PENDING" && row(J.order.id).attempts === jAttempts && jAttempts === 25, "...and not retried (flagged for a human)", JSON.stringify(row(J.order.id)));
ok(await until(statusIs(L.order.id, "REFUNDED")) && refundsCreated().every((x) => x.metadata.orderId !== L.order.id), "charge_already_refunded: order completed without a second refund");
ok(await until(() => row(F.order.id).error.includes("failed")) && row(F.order.id).status === "REFUND_PENDING" && row(F.order.id).attempts === 25, "refund created as failed: flagged, not retried", JSON.stringify(row(F.order.id)));

r = await host("GET", `/events/${E2}/refunds`);
ok(r.status === 200 && r.json.refunds.refunded === 5 && r.json.refunds.pending === 3 && r.json.refunds.failing === 3 && r.json.complete === false && r.json.refunds.outstandingAmountCents === 4500, "summary: 5 refunded, 3 pending and all 3 failing, not complete", r.text);

console.log("\n--- payment that completes while the event is being cancelled");
const E3 = await mk({ title: "Late Payer", price: 1200 });
const M = (await order(U(20), E3, 1)).json.order;
await gw("POST", `/api/orders/${M.id}/pay`, U(20));
const sidM = sessions().at(-1).id;
fs.writeFileSync(`/tmp/rx3/paid-${sidM}`, "1"); // Stripe has the payment, our webhook has not arrived yet
await host("POST", `/events/${E3}/cancel`);
await sleep(3000);
ok(row(M.id).status === "PENDING", "order whose session cannot be expired (already paid) is left PENDING, not cancelled");
await stripeWebhook("checkout.session.completed", { id: sidM, metadata: { orderId: M.id }, payment_intent: `pi_${M.id}` });
ok(row(M.id).status === "PAID" || row(M.id).status === "REFUND_PENDING" || row(M.id).status === "REFUNDED", "webhook then marks it PAID");
console.log("      (waiting for the reconciliation sweep)");
ok(await until(statusIs(M.id, "REFUNDED"), 45000), "the next sweep refunds it", JSON.stringify(row(M.id)));
sql("ord_test", `INSERT INTO "Order"(id,"userId","eventId","eventName",quantity,"ticketIds",status,"amountCents") VALUES ('late-order','user-21','${E3}','Late Payer',1,'{no-such-ticket}','PENDING',1200)`);
ok(await until(statusIs("late-order", "CANCELLED"), 45000) && row("late-order").closed === "EVENT_CANCELLED", "an order that only appears after the cancellation is cancelled by the sweep too", JSON.stringify(row("late-order")));

console.log("\n--- auth-service down: refunds and releases do not wait for email addresses");
const E4 = await mk({ title: "Quiet Night", price: 1000 });
const P = await buyPaid(30, E4, 1);
const stopAuth = () => { for (const pid of execSync("pgrep -f 'node mock-auth.mjs' || true", { encoding: "utf8" }).split("\n").filter(Boolean)) { try { process.kill(Number(pid)); } catch {} } };
const startAuth = () => { const fd = fs.openSync("/tmp/rx3/mock-auth.log", "a"); spawn("node", ["mock-auth.mjs"], { cwd: "/tmp/rx3", detached: true, stdio: ["ignore", fd, fd] }).unref(); };
stopAuth(); await sleep(500);
await host("POST", `/events/${E4}/cancel`);
ok(await until(statusIs(P.order.id, "REFUNDED"), 20000), "the refund goes through even though email addresses cannot be looked up", JSON.stringify(row(P.order.id)));
await sleep(2500);
const stuck = sql("ord_test", `SELECT COUNT(*) FROM "OutboxEvent" WHERE "publishedAt" IS NULL AND payload->>'orderId' = '${P.order.id}' AND attempts > 0`);
ok(Number(stuck) === 2 && !emailTo(P.user, "refund is on the way") && !emailTo(P.user, "has been issued"), "the two emails are postponed (not lost, not blocking anything)", `${stuck} postponed`);
startAuth();
console.log("      (waiting for the postponed emails)");
ok(await until(() => emailTo(P.user, "refund is on the way") && emailTo(P.user, "has been issued"), 90000), "auth-service is back: both emails are delivered", JSON.stringify(emails().filter((e) => e.to === P.user).map((e) => e.subject)));

console.log("\n--- order-service down: inventory keeps retrying the cancellation notice");
const E5 = await mk({ title: "Offline Show", price: 3000 });
const Q = await buyPaid(31, E5, 2);
const orderPids = () => execSync("pgrep -f 'node src/index.js' || true", { encoding: "utf8" }).split("\n").filter(Boolean).filter((pid) => { try { return fs.readlinkSync(`/proc/${pid}/cwd`).endsWith("/order-service"); } catch { return false; } });
orderPids().forEach((pid) => process.kill(Number(pid)));
await sleep(1000);
r = await host("POST", `/events/${E5}/cancel`);
ok(r.status === 200, "organizer can still cancel while order-service is down");
await sleep(4000);
const ob = sql("inv_test", `SELECT ("publishedAt" IS NULL)::text, attempts, COALESCE("lastError",'') FROM "OutboxEvent" WHERE payload->>'eventId' = '${E5}'`).split("|");
ok(ob[0] === "true" && Number(ob[1]) >= 1 && ob[2].length > 0, "the notice waits in inventory's outbox, retrying with backoff", ob.join("|"));
{
  const fd = fs.openSync("/tmp/rx3/order-service.log", "a");
  spawn("node", ["src/index.js"], { cwd: "/tmp/rx3/order-service", detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, PORT: "4003", JWT_SECRET: SECRET, INTERNAL_SERVICE_SECRET: INTERNAL, REDIS_URL: "redis://localhost:6379", TEST_DATABASE_URL: "postgresql://rx:rx@localhost:5432/ord_test", INVENTORY_SERVICE_URL: "http://localhost:4002", AUTH_SERVICE_URL: "http://localhost:4001", STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: WHSEC } }).unref();
}
console.log("      (waiting for order-service to come back)");
ok(await until(statusIs(Q.order.id, "REFUNDED"), 90000), "order-service is back: the notice is delivered and the order is refunded", JSON.stringify(row(Q.order.id)));
ok(await until(() => Number(sql("inv_test", `SELECT COUNT(*) FROM "OutboxEvent" WHERE "publishedAt" IS NULL`)) === 0, 10000), "outbox row marked as delivered");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
