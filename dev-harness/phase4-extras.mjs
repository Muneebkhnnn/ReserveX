// Phase 4, part 3: event images (Cloudinary), Redis caching of the public endpoints, emails when an event is edited.
//   cd /tmp/rx3 && node phase4-extras.mjs      (needs the stack from setup.sh / fresh.sh, including fake-cloudinary)
import crypto from "crypto";
import fs from "fs";
import { execSync } from "child_process";
import { createRequire } from "module";
const require = createRequire("/tmp/rx3/order-service/package.json");
const Stripe = require("stripe");
const stripeLib = new Stripe("sk_test_x");

const GW = "http://localhost:3000", ORD = "http://localhost:4003", CLOUD = "http://localhost:4010";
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
const assets = async () => (await fetch(CLOUD + "/_admin/assets")).json();

// ---- test images (only the leading bytes matter to the services)
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]), Buffer.alloc(64)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(32)]);
const uploadRaw = (eventId, bytes, contentType = "image/png", token = ORG) => call(GW, "POST", `/api/host/events/${eventId}/images`, { token, headers: { "content-type": contentType }, raw: bytes });

// ================================================================================================
console.log("\n--- images: upload");
const draft = await mk({}, false);
let r = await uploadRaw(draft, PNG, "image/png", ORG2);
ok(r.status === 404, "another organizer cannot upload to it (404)", r.status);
r = await call(GW, "POST", `/api/host/events/${draft}/images`, { token: U(1), headers: { "content-type": "image/png" }, raw: PNG });
ok(r.status === 403, "a customer cannot (403)", r.status);
r = await call(GW, "POST", `/api/host/events/${draft}/images`, { headers: { "content-type": "image/png" }, raw: PNG });
ok(r.status === 401, "no token -> 401", r.status);

r = await uploadRaw(draft, PNG);
const img1 = r.json?.image;
ok(r.status === 201 && img1.position === 1 && img1.width === 1 && img1.height === 1 && img1.url.includes("/image/upload/v") && r.json.maxImages === 6, "PNG upload to a draft -> 201, position 1 (the cover)", r.text);
ok(img1.cardUrl.includes("/upload/c_fill,w_800,h_450,q_auto,f_auto/") && img1.thumbUrl.includes("/upload/c_fill,w_200,h_200,q_auto,f_auto/"), "card and thumbnail urls carry Cloudinary transformations", JSON.stringify(img1));
let stored = await assets();
ok(stored.length === 1 && stored[0].public_id.startsWith(`reservex/events/${draft}/`) && stored[0].format === "png", "the file is in Cloudinary under reservex/events/<event id>/ (and our signature was accepted)", JSON.stringify(stored));
r = await uploadRaw(draft, JPEG, "image/jpeg"); const img2 = r.json?.image;
const r3 = await uploadRaw(draft, WEBP, "image/webp"); const img3 = r3.json?.image;
ok(r.status === 201 && r3.status === 201 && img2.position === 2 && img3.position === 3, "JPEG and WebP work too (positions 2 and 3)", r.text + r3.text);
r = await host("GET", `/events/${draft}`);
ok(r.json.event.images.length === 3 && r.json.event.coverImage.id === img1.id && r.json.event.images.map((i) => i.id).join() === [img1.id, img2.id, img3.id].join(), "host view lists the images in order, with the cover", r.text);

console.log("\n--- images: validation");
const before = (await assets()).length;
r = await uploadRaw(draft, Buffer.from("this is not an image at all"), "text/plain");
ok(r.status === 415, "wrong Content-Type -> 415", r.text);
r = await uploadRaw(draft, Buffer.from("this is not an image at all, just text"), "image/png");
ok(r.status === 415, "right Content-Type, wrong bytes -> 415 (the bytes are checked, not the header)", r.text);
r = await uploadRaw(draft, Buffer.alloc(0), "image/png");
ok(r.status === 415, "empty body -> 415", r.text);
r = await uploadRaw(draft, Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]), "image/png");
ok(r.status === 413, "more than 5 MB -> 413", r.status + " " + r.text);
ok((await assets()).length === before, "none of the rejected files reached Cloudinary");
for (let i = 0; i < 3; i++) await uploadRaw(draft, PNG);
r = await uploadRaw(draft, PNG);
ok(r.status === 409 && r.json.maxImages === 6, "a 7th image -> 409 (limit 6)", r.text);
ok((await assets()).length === before + 3, "...and it was refused before anything was uploaded");

console.log("\n--- images: reorder and delete");
const ids = (await host("GET", `/events/${draft}`)).json.event.images.map((i) => i.id);
r = await host("PUT", `/events/${draft}/images/order`, { imageIds: [...ids].reverse() });
ok(r.status === 200 && r.json.event.coverImage.id === ids[5] && r.json.event.images.map((i) => i.id).join() === [...ids].reverse().join(), "reorder: the first id becomes the cover", r.text);
r = await host("PUT", `/events/${draft}/images/order`, { imageIds: ids.slice(1) });
ok(r.status === 400, "reorder with a missing image -> 400", r.text);
r = await host("PUT", `/events/${draft}/images/order`, { imageIds: [ids[0], ids[0], ...ids.slice(2)] });
ok(r.status === 400, "reorder with a duplicate -> 400", r.text);
const coverId = ids[5]; // first after the reorder
r = await host("DELETE", `/events/${draft}/images/${coverId}`);
ok(r.status === 204, "delete the cover image -> 204", r.status);
const left = (await host("GET", `/events/${draft}`)).json.event;
ok(left.images.length === 5 && left.images.map((i) => i.position).join() === "1,2,3,4,5" && left.coverImage.id === ids[4], "positions close up and the next image is the cover", JSON.stringify(left.images.map((i) => [i.id === ids[4], i.position])));
ok((await assets()).length === before + 2, "the file was deleted from Cloudinary", String((await assets()).length));
r = await host("DELETE", `/events/${draft}/images/${coverId}`); ok(r.status === 404, "deleting it again -> 404", r.status);
r = await host("DELETE", `/events/${draft}/images/not-a-uuid`); ok(r.status === 404, "malformed image id -> 404", r.status);
r = await host("DELETE", `/events/${draft}/images/${img1.id}`, undefined, ORG2); ok(r.status === 404, "another organizer cannot delete (404)", r.status);

console.log("\n--- images: Cloudinary trouble");
fs.writeFileSync("/tmp/rx3/cloudinary-mode", "down");
const countBefore = Number(sql("inv_test", `SELECT COUNT(*) FROM "EventImage" WHERE "eventId" = '${draft}'`));
r = await uploadRaw(draft, PNG);
ok(r.status === 502 && Number(sql("inv_test", `SELECT COUNT(*) FROM "EventImage" WHERE "eventId" = '${draft}'`)) === countBefore, "Cloudinary down: upload -> 502 and no row is created", r.text);
const victim = (await host("GET", `/events/${draft}`)).json.event.images.at(-1).id;
r = await host("DELETE", `/events/${draft}/images/${victim}`);
ok(r.status === 204 && Number(sql("inv_test", `SELECT COUNT(*) FROM "EventImage" WHERE "eventId" = '${draft}'`)) === countBefore - 1, "...deleting still works (the file is only left behind in storage)", r.status);
fs.unlinkSync("/tmp/rx3/cloudinary-mode");

console.log("\n--- images: lifecycle");
await host("POST", `/events/${draft}/publish`);
const pubEvent = (await pub(`/events/${draft}`)).json.event;
ok(pubEvent.coverImage && pubEvent.images.length === 4 && pubEvent.coverImage.cardUrl && !("organizerId" in pubEvent), "public event page shows the images", JSON.stringify(pubEvent.coverImage));
const listed = (await pub(`/events?city=Pune&limit=50`)).json.events.find((e) => e.id === draft);
ok(listed && listed.coverImage.id === pubEvent.coverImage.id, "the public list shows each event's cover image", JSON.stringify(listed?.coverImage));
r = await uploadRaw(draft, PNG);
ok(r.status === 201, "images can be added to a published event");

const d2 = await mk({}, false);
await uploadRaw(d2, PNG); await uploadRaw(d2, JPEG, "image/jpeg");
const d2ids = (await host("GET", `/events/${d2}`)).json.event.images.length;
const storedBefore = (await assets()).length;
r = await host("DELETE", `/events/${d2}`);
ok(r.status === 204 && (await assets()).length === storedBefore - d2ids && Number(sql("inv_test", `SELECT COUNT(*) FROM "EventImage" WHERE "eventId" = '${d2}'`)) === 0, "deleting a draft removes its images from the database and from Cloudinary", String((await assets()).length));

await host("POST", `/events/${draft}/cancel`);
r = await uploadRaw(draft, PNG); ok(r.status === 409, "cancelled event: upload -> 409", r.text);
const remaining = (await host("GET", `/events/${draft}`)).json.event.images[0];
r = await host("DELETE", `/events/${draft}/images/${remaining.id}`); ok(r.status === 409, "cancelled event: deleting an existing image -> 409", r.text);

// ================================================================================================
console.log("\n--- cache: public list and detail");
const city = `Cacheville${Date.now() % 100000}`;
const C1 = await mk({ title: "Cache One", city, startsAt: iso(10 * DAY), totalTickets: 5 });
const C2 = await mk({ title: "Cache Two", city, startsAt: iso(11 * DAY) });
const listUrl = `/events?city=${city}`;
let a = await pub(listUrl), b = await pub(listUrl);
ok(a.status === 200 && a.cache === "MISS" && b.cache === "HIT" && a.text === b.text && a.json.total === 2, "list: first request MISS, second HIT, identical body", `${a.cache}/${b.cache}`);
a = await pub(`/events/${C1}`); b = await pub(`/events/${C1}`);
ok(a.cache === "MISS" && b.cache === "HIT" && a.text === b.text, "detail: MISS then HIT", `${a.cache}/${b.cache}`);
a = await pub(`${listUrl}&limit=1&page=1`); b = await pub(`${listUrl}&limit=1&page=2`);
ok(a.json.events[0].id !== b.json.events[0].id, "different queries are cached separately", "");
a = await pub(`${listUrl}&q=cache`); b = await pub(`${listUrl}&q=cache`);
ok(a.cache === "BYPASS" && b.cache === "BYPASS" && a.json.total === 2, "free-text search is not cached", `${a.cache}/${b.cache}`);
const keysBefore = Number(execSync(`redis-cli --scan --pattern 'cache:events:*' | wc -l`, { shell: "/bin/bash", encoding: "utf8" }));
const ghost = "11111111-1111-4111-8111-111111111111";
a = await pub(`/events/${ghost}`); b = await pub(`/events/${ghost}`);
const keysAfter = Number(execSync(`redis-cli --scan --pattern 'cache:events:*' | wc -l`, { shell: "/bin/bash", encoding: "utf8" }));
ok(a.status === 404 && b.status === 404 && keysAfter === keysBefore, "404s are not cached", `${keysBefore} -> ${keysAfter}`);

console.log("\n--- cache: invalidation");
await pub(listUrl);
r = await host("PATCH", `/events/${C1}`, { title: "Cache One (renamed)" });
a = await pub(listUrl);
ok(r.status === 200 && a.cache === "MISS" && a.json.events.some((e) => e.title === "Cache One (renamed)"), "editing an event shows up at once (no waiting for the TTL)", `${a.cache}`);
await pub(`/events/${C1}`);
await host("POST", `/events/${C1}/pause`);
a = await pub(`/events/${C1}`);
ok(a.cache === "MISS" && a.json.event.status === "PAUSED", "pause", `${a.cache} ${a.json?.event?.status}`);
await host("POST", `/events/${C1}/resume`);
const C3 = await mk({ title: "Cache Three", city, startsAt: iso(12 * DAY) });
a = await pub(listUrl);
ok(a.json.total === 3 && a.json.events.some((e) => e.id === C3), "a newly published event is in the list at once", String(a.json.total));
await pub(`/events/${C1}`);
r = await uploadRaw(C1, PNG);
a = await pub(`/events/${C1}`);
ok(r.status === 201 && a.cache === "MISS" && a.json.event.images.length === 1, "uploading an image invalidates", `${a.cache}`);
await pub(`/events/${C1}`);
await host("POST", `/events/${C2}/cancel`);
a = await pub(`/events/${C2}`);
ok(a.json.event.status === "CANCELLED" && a.cache === "MISS", "cancelling invalidates", `${a.cache} ${a.json?.event?.status}`);
a = await pub(listUrl);
ok(a.json.total === 2 && !a.json.events.some((e) => e.id === C2), "...and the cancelled event leaves the list", String(a.json.total));

console.log("\n--- cache: ticket sales are not invalidating (bounded staleness)");
await pub(`/events/${C1}`); // prime
const avail0 = (await pub(`/events/${C1}`)).json.event.available;
const held = await order(U(40), C1, 1);
a = await pub(`/events/${C1}`);
ok(held.status === 201 && a.cache === "HIT" && a.json.event.available === avail0, "a reservation does not refresh the cached page (available is up to one TTL old)", `${a.cache} ${a.json?.event?.available}`);
await sleep(4000);
a = await pub(`/events/${C1}`);
ok(a.cache === "MISS" && a.json.event.available === avail0 - 1, "after the TTL the page shows the true availability", `${a.cache} ${a.json?.event?.available} (was ${avail0})`);
const hold2 = await order(U(41), C1, 1);
ok(hold2.status === 201, "...and reservations always use the database, whatever the page says");

console.log("\n--- cache: Redis down");
const out = execSync(`cd /tmp/rx3/inventory-service && REDIS_URL=redis://localhost:1 node --input-type=module -e "import {cachedPublic, invalidateEventCache} from './src/cache.js'; const t=Date.now(); const r = await cachedPublic('list', {a:1}, async()=>42); await invalidateEventCache(); console.log(JSON.stringify({...r, ms: Date.now()-t})); process.exit(0)"`, { encoding: "utf8" }).trim();
const down = JSON.parse(out.split("\n").at(-1));
ok(down.value === 42 && down.status === "BYPASS" && down.ms < 3000, "with Redis unreachable the cache answers from the database, quickly, and invalidation does not throw", out);

// ================================================================================================
console.log("\n--- edit emails: setup");
const E = await mk({ title: "Moving Night", venueName: "Warehouse 9", venueAddress: "12 MG Road", city: "Pune", startsAt: iso(30 * DAY), totalTickets: 30 });
const oldStart = (await host("GET", `/events/${E}`)).json.event.startsAt;
const o1 = await buyPaid(1, E, 1);
const o2 = await buyPaid(2, E, 2);
const o3 = (await order(U(3), E, 1)).json.order; // reserved, never paid
const updEvents = () => Number(sql("inv_test", `SELECT COUNT(*) FROM "OutboxEvent" WHERE "eventType" = 'event.updated'`));
const upd0 = updEvents();

r = await host("PATCH", `/events/${E}`, { description: "Now with a better description", price: 2100 });
ok(r.status === 200 && !r.json.buyerNotification && updEvents() === upd0, "changing description / price: no buyer notification");
r = await host("PATCH", `/events/${E}`, { title: "Moving Night (renamed)" });
ok(r.status === 200 && !r.json.buyerNotification && updEvents() === upd0, "changing the title: no buyer notification");
const draftEv = await mk({}, false);
r = await host("PATCH", `/events/${draftEv}`, { startsAt: iso(40 * DAY), venueName: "Elsewhere" });
ok(r.status === 200 && !r.json.buyerNotification && updEvents() === upd0, "editing a draft: nobody to tell");

const newStart = iso(31 * DAY);
r = await host("PATCH", `/events/${E}`, { startsAt: newStart, venueName: "Harbour Hall" });
ok(r.status === 200 && r.json.buyerNotification.fields.join() === "startsAt,venue" && updEvents() === upd0 + 1, "changing date and venue: response says buyers will be notified", r.text);
const o5 = await buyPaid(5, E, 1); // buys while the organizer is still editing: sees the new details, needs no email
await sleep(1200);
r = await host("PATCH", `/events/${E}`, { venueAddress: "Pier 4" });
ok(r.json.buyerNotification.fields.join() === "venue", "a second edit inside the quiet period", r.text);
const finalStart = (await host("GET", `/events/${E}`)).json.event.startsAt;

console.log("      (waiting for the quiet period, the merge and the emails)");
const gotMail = await until(() => emailsTo("user-1@test.local", "details have changed").length >= 1 && emailsTo("user-2@test.local", "details have changed").length >= 1, 45000);
ok(gotMail, "both paid buyers are emailed", JSON.stringify(emails().map((e) => [e.to, e.subject])));
const m1 = emailsTo("user-1@test.local", "details have changed")[0], m2 = emailsTo("user-2@test.local", "details have changed")[0];
const utc = (isoStr) => new Date(isoStr).toUTCString().replace("GMT", "UTC");
ok(m1.subject === "Update for Moving Night (renamed): details have changed", "subject names the event", m1.subject);
ok(m1.html.includes(utc(oldStart)) && m1.html.includes(utc(finalStart)) && m1.html.includes("Warehouse 9, 12 MG Road, Pune") && m1.html.includes("Harbour Hall, Pier 4, Pune"), "ONE email with the original and the final details (two venue edits merged)", m1.html);
ok(m2.html.includes("2 tickets") && m2.html.includes(o2.id) && m1.html.includes("1 ticket"), "ticket count and order reference", m2.html);
await sleep(7000);
ok(emailsTo("user-1@test.local", "details have changed").length === 1 && emailsTo("user-2@test.local", "details have changed").length === 1, "exactly one email each, nothing repeated");
ok(emailsTo("user-3@test.local", "details have changed").length === 0 && emailsTo("user-5@test.local", "details have changed").length === 0, "the unpaid reservation holder and the buyer who bought after the first edit get none");
ok(sql("ord_test", `SELECT COUNT(*) FROM "EventNotice" WHERE "eventId" = '${E}' AND "completedAt" IS NOT NULL`) === "1" && sql("ord_test", `SELECT COUNT(*) FROM "EventChange" WHERE "eventId" = '${E}' AND "processedAt" IS NOT NULL`) === "2", "two edits became one notice");

console.log("\n--- edit emails: idempotency, revert, cancellation");
const changeRow = sql("ord_test", `SELECT id, "eventName", "changedAt"::text, changes::text FROM "EventChange" WHERE "eventId" = '${E}' ORDER BY "changedAt" LIMIT 1`).split("|");
r = await call(ORD, "POST", "/internal/events/updated", { headers: { "x-internal-secret": INTERNAL }, body: { updateId: changeRow[0], eventId: E, eventName: changeRow[1], changedAt: new Date(changeRow[2].replace(" ", "T") + "Z").toISOString(), changes: JSON.parse(changeRow[3]) } });
await sleep(11000);
ok(r.status === 200 && sql("ord_test", `SELECT COUNT(*) FROM "EventChange" WHERE "eventId" = '${E}'`) === "2" && emailsTo("user-1@test.local", "details have changed").length === 1, "delivering the same update twice changes nothing and sends nothing");

const F = await mk({ title: "Back And Forth", startsAt: iso(20 * DAY) });
await buyPaid(10, F, 1);
const fStart = (await host("GET", `/events/${F}`)).json.event.startsAt;
await host("PATCH", `/events/${F}`, { startsAt: iso(25 * DAY) });
await host("PATCH", `/events/${F}`, { startsAt: fStart });
await sleep(14000);
ok(emailsTo("user-10@test.local", "details have changed").length === 0 && sql("ord_test", `SELECT COUNT(*) FROM "EventNotice" WHERE "eventId" = '${F}'`) === "0" && sql("ord_test", `SELECT COUNT(*) FROM "EventChange" WHERE "eventId" = '${F}' AND "processedAt" IS NOT NULL`) === "2", "an edit that was changed back before the quiet period ended sends nothing");

const G = await mk({ title: "Moved Then Cancelled", startsAt: iso(20 * DAY) });
const og = await buyPaid(11, G, 1);
await host("PATCH", `/events/${G}`, { venueName: "Another Hall" });
await host("POST", `/events/${G}/cancel`);
await until(() => status(og.id) === "REFUNDED", 30000);
await sleep(12000);
ok(emailsTo("user-11@test.local", "details have changed").length === 0 && emailsTo("user-11@test.local", "cancelled").length >= 1 && sql("ord_test", `SELECT COUNT(*) FROM "EventNotice" WHERE "eventId" = '${G}' AND "completedAt" IS NOT NULL`) === "1", "an event cancelled before the notice went out: only the cancellation and refund emails", JSON.stringify(emails().filter((e) => e.to === "user-11@test.local").map((e) => e.subject)));
r = await host("PATCH", `/events/${G}`, { venueName: "Too Late" });
ok(r.status === 409, "a cancelled event cannot be edited (409)", r.text);

console.log("\n--- edit emails: access and validation");
const body = { updateId: crypto.randomUUID(), eventId: E, eventName: "x", changedAt: iso(0), changes: { venue: { from: "a", to: "b" } } };
r = await call(ORD, "POST", "/internal/events/updated", { body }); ok(r.status === 403, "needs the internal secret", r.status);
r = await gw("POST", "/api/orders/internal/events/updated", U(1), body); ok(r.status === 404, "not reachable through the gateway", r.status);
r = await call(ORD, "POST", "/internal/events/updated", { headers: { "x-internal-secret": INTERNAL }, body: { ...body, changes: { title: { from: "a", to: "b" } } } });
ok(r.status === 400, "unknown change fields are rejected (400)", r.status);
r = await call(ORD, "POST", "/internal/events/updated", { headers: { "x-internal-secret": INTERNAL }, body: { ...body, changedAt: "yesterday" } });
ok(r.status === 400, "invalid date -> 400", r.status);

console.log("\n--- edit emails: a big audience is handled in batches, once each");
const bulk = "bulk-event-" + Date.now();
sql("ord_test", `INSERT INTO "Order"(id,"userId","eventId","eventName",quantity,"ticketIds",status,"amountCents","paidAt") SELECT 'bulk-'||g, 'bulk-user-'||g, '${bulk}', 'Bulk Show', 1, '{t}', 'PAID', 1000, NOW() AT TIME ZONE 'UTC' - interval '1 hour' FROM generate_series(1,450) g`);
const bulkUpdate = crypto.randomUUID();
r = await call(ORD, "POST", "/internal/events/updated", { headers: { "x-internal-secret": INTERNAL }, body: { updateId: bulkUpdate, eventId: bulk, eventName: "Bulk Show", changedAt: iso(0), changes: { venue: { from: "Old Hall", to: "New Hall" } } } });
const done = await until(() => sql("ord_test", `SELECT COUNT(*) FROM "EventNotice" WHERE "eventId" = '${bulk}' AND "completedAt" IS NOT NULL`) === "1", 40000);
const fanned = sql("ord_test", `SELECT COUNT(*) || '|' || COUNT(DISTINCT payload->>'orderId') FROM "OutboxEvent" WHERE "eventType" = 'order.event_updated' AND payload->>'eventId' = '${bulk}'`);
ok(r.status === 200 && done && fanned === "450|450", "450 buyers: 450 outbox events, every order exactly once (batches of 200)", String(fanned));
ok(await until(() => emailsTo("bulk-user-450@test.local", "details have changed").length === 1 && emailsTo("bulk-user-1@test.local", "details have changed").length === 1, 60000), "and the emails go out");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
