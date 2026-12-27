# ReserveX — progress and handoff

Last updated after **Phase 5, part 5 (dashboard refunds and chargebacks)**. This file is the starting point for
continuing the work, for example in a new chat.

## First real run (2026-12-27)

A frontend now exists. `frontend/FRONTEND.md` overrides this file on anything frontend-related.

- [x] Browser test of all main flows against the real service code (details and two fixes in `FRONTEND.md`).
- [x] `start.mjs` added: env files, Docker, Stripe webhooks and frontend in one command (dry-run only).
- [x] Work committed.
- [ ] `node start.mjs` on a machine with Docker: images build, Prisma migrations apply, all services start.
- [ ] Real Stripe payment and refund, real email, real Cloudinary upload, QR scan from a phone.

## Continuing in a new chat

Upload the project and say: "Read docs/PROGRESS.md and frontend/FRONTEND.md, then continue."

**Left to do, in order:**
1. Run `node start.mjs` on a machine with Docker and fix whatever breaks (section 5).
2. Check the real services: Stripe payment and refund, email, Cloudinary upload, QR scan from a phone, `load-test.js`.
3. Before redeploying to GCP:
   - set the new env vars (`TICKET_SIGNING_SECRET`, `PAYOUT_ENCRYPTION_KEY`, `ADMIN_*`, `CLOUDINARY_*`) and webhook events;
   - remove published internal ports and use real secrets;
   - decide how to host the frontend (it relies on the Vite proxy: serve `/api` on the same origin, or add CORS);
   - check the gateway rate limit: it keys anonymous and global limits on `req.ip` without `trust proxy`, so behind a
     proxy all users would likely share one 60/min limit (seen in code, not tested).
4. Optional: frontend gaps (list in `FRONTEND.md`), ticket tiers, email on a rejected payout, password re-check before
   changing payout details.

## Start here

**State:** every planned backend feature is built. Only ticket tiers (an optional stretch) is not. It has been tested
in a sandbox with fake Stripe / Resend / Cloudinary and a Prisma stand-in, **not yet on Docker with the real services**,
and the work was committed on 2026-12-27.

**Next, in this order:**
1. ~~Commit~~ done 2026-12-27.
2. `node start.mjs` (or `docker compose up --build`) and fix what breaks (section 5 lists the likely places).
3. Work through the checklist under "What is left" in `README.md`.
4. Before deploying: remove published internal ports, use real secrets.
5. Optional: ticket tiers, CORS, password re-check before changing payout details, email on a rejected payout.

Goal: extend ReserveX from a concurrency demo into an event platform where organizers publish events and
customers book general-admission tickets, keeping the high-concurrency booking core. The original scope was backend only; a frontend was added later. Original deadline: about one week from 2026-11-07, followed by the owner's own testing.

---

## 1. What is done

### Phase 1 — identity and gateway
- auth-service: register / login, access JWT (15 min, HS256) + rotating opaque refresh tokens with reuse detection,
  logout / logout-all, email verification, password reset, roles `USER` / `ORGANIZER` / `ADMIN`, organizer
  application + admin approve/reject, admin bootstrap from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.
  Emails go through the BullMQ `notifications` queue to notification-service.
- api-gateway: verifies the JWT, strips client-supplied identity headers, forwards `x-user-id` / `x-user-role`
  plus `x-gateway-secret` (deliberately NOT `x-internal-secret`, so user requests can never unlock service-to-service
  endpoints). Route policy lives in `api-gateway/src/index.js`. Per-limiter Redis counters, `x-api-key` only trusted
  when `RATE_LIMIT_TRUST_API_KEY=true`.
- Fixed existing bugs: Stripe webhook was proxied to `/` instead of `/webhooks/stripe`; rate limiters shared counters;
  `/payment-success` echoed `session_id` unescaped.

### Phase 2 — events and inventory
- inventory-service: `Event` (DRAFT / PUBLISHED / PAUSED / CANCELLED, category, venue, one price in cents, total
  tickets, max per customer, capacity-planning fields), host routes under `/api/host` (ORGANIZER only), ticket
  generation on publish (`GA-0001`, ...), safe live edits (never removes sold/held tickets), pause/resume, sales close
  at start time, public catalogue (`/api/inventory/events`), capacity estimator.
- Cancelling an event is allowed only while nothing is sold or being paid (refunds are Phase 4).

### Phase 3 — booking core
- `POST /api/orders { eventId, quantity }`: all-or-nothing reservation (`FOR UPDATE SKIP LOCKED` + per-(event,user)
  advisory lock for the per-customer limit), multi-ticket orders, price snapshot at reservation time.
- Order states `PENDING -> PAID | FAILED | CANCELLED`, each transition a conditional update plus an outbox event;
  `closedReason` (`PAYMENT_EXPIRED`, `RESERVATION_EXPIRED`, `PAYMENT_FAILED`, `CANCELLED_BY_CUSTOMER`).
- `GET /api/orders`, `GET /api/orders/:id`, `POST /api/orders/:id/cancel`; `/payment-cancelled` page; failed-payment
  email; richer confirmation email; ticket lookups made internal (`/bookings/*` API between order-service and
  inventory-service).
- Old single-ticket routes in inventory-service (`/tickets/:id/reserve|mark-pending|sell|release`) are kept for the
  demo scripts and for queue jobs created before this phase. Outbox / queue handlers accept both `ticketId` and
  `ticketIds`.

### Phase 4, part 1 — event cancellation with refunds (done)
- Cancelling works for events with sales (`POST /api/host/events/:id/cancel`). inventory-service writes an
  `OutboxEvent` (new table) in the same transaction; `eventOutbox.js` delivers it to order-service
  (`POST /internal/events/cancelled`, retried with backoff, idempotent).
- order-service records `CancelledEvent` and sweeps: `PAID -> REFUND_PENDING` (outbox `order.refund_pending` ->
  BullMQ `refunds` job -> `stripe.refunds.create`, idempotency key `refund-<orderId>`), `PENDING -> CANCELLED`
  (`closedReason EVENT_CANCELLED`, Stripe session expired first, tickets released). The sweep also runs on every
  reconciliation tick, so late-paid and late-created orders are caught.
- `REFUND_PENDING -> REFUNDED` through: the refund job, the Stripe webhooks `refund.created|updated|failed` and
  `charge.refunded`, or reconciliation (`retryStuckRefunds`, which asks Stripe about pending refunds). Failed /
  permanent Stripe errors stay `REFUND_PENDING` with `refundError` set and no more automatic retries.
- New order columns: `refundRequestedAt`, `refundedAt`, `stripeRefundId`, `refundAttempts`, `lastRefundAttemptAt`,
  `refundError`. New `OutboxEvent.attempts / nextAttemptAt` in order-service (postponed events no longer block others).
- Emails: `order.refund_pending` ("cancelled, refund started"), `order.refunded` ("refund issued"),
  `order.cancelled` with reason `EVENT_CANCELLED` ("cancelled, nothing was charged"). The outbox relay now queues
  ticket releases / refunds first and looks the address up afterwards, retrying while auth-service is down.
- Host: `GET /api/host/events/:id/refunds` (inventory-service asks order-service) for refund progress.
- Gateway: `/api/orders/internal` is 404.
- Files: `order-service/src/refunds.js`, `eventCancellation.js`, `orderTransitions.js`, `outboxRelay.js`;
  `inventory-service/src/eventOutbox.js`, `orderClient.js`, `eventService.js` (`cancelEvent`).

### Phase 4, part 2 — host statistics and analytics (done)
- order-service: new `Order.paidAt` (set in `transitionOrderToPaid`; migration back-fills `createdAt` for orders that
  were already paid) with index `(eventId, paidAt)`. New `src/stats.js` and internal endpoints
  `GET /internal/events/:eventId/stats?bucket=hour|day&from=&to=` (sales, funnel, zero-filled series, max 500 buckets,
  `400 INVALID_RANGE / RANGE_TOO_LARGE`) and `POST /internal/events/sales-totals` (up to 500 events per call).
- inventory-service: `GET /api/host/events/:id/stats` (merges its ticket counts with order-service's numbers) and
  `GET /api/host/stats` (paginated overview + totals over all matching events). Order-service errors give `503`,
  bad ranges pass through as `400`.
- Definitions (also in the README): "paid" = ever paid (PAID / REFUND_PENDING / REFUNDED); net = gross - refunded -
  refund pending; conversion = paid / (paid + failed + cancelled by customer), event-cancelled orders excluded.
- Also: the `CancelledEvent` insert now passes its timestamp as an ISO string with `::timestamp` (Date parameters in
  raw queries are a time-zone risk on the real Prisma client; keep doing it this way, see section 3).
- Files: `order-service/src/stats.js`, `inventory-service/src/routes/host.js`, `orderClient.js`.

### Phase 4, part 3 — images, caching, edit emails (done; Phase 4 is complete)
- **Images (Cloudinary).** inventory-service: `EventImage` table (migration `20261222000000_event_images`), `cloudinary.js`
  (signed REST calls with `fetch` + `FormData`, no SDK; `CLOUDINARY_*` env, optional `CLOUDINARY_API_BASE` for tests),
  `eventImages.js` (validate, upload, then insert under the event row lock; the file is deleted again if the insert
  fails), routes `POST /api/host/events/:id/images` (raw body, `express.raw`, 5 MB, bytes sniffed), `PUT .../images/order`,
  `DELETE .../images/:imageId`. `coverImage` + `images` in host and public DTOs (`cardUrl` / `thumbUrl` insert
  Cloudinary transformations). Deleting a draft deletes its files. Max 6 images per event.
- **Caching.** `inventory-service/src/cache.js`: Redis read-through for `GET /events` and `/events/:id`
  (`X-Cache: HIT|MISS|BYPASS`), TTL `PUBLIC_CACHE_TTL_SECONDS` (5, jittered), a global version in the key bumped by
  `invalidateEventCache()` after every host change (called after the transaction commits in `eventService.js` /
  `eventImages.js`), single-flight per instance, fail-open breaker. Not cached: `q` searches and 404s.
- **Edit emails.** `updateEvent` writes an `event.updated` outbox row (only for startsAt / endsAt / venue changes of
  non-draft events) and returns `{ event, buyerNotification }`. order-service: `EventChange` + `EventNotice` tables
  (migration `20261223000000_event_update_notices`), `eventNotices.js` (5 s worker: merge after `EVENT_UPDATE_DEBOUNCE_MS`
  of quiet, then batched fan-out of `order.event_updated` outbox events with a cursor in the same transaction),
  `POST /internal/events/updated` (idempotent by update id), email template in notification-service.
- New env: inventory `CLOUDINARY_CLOUD_NAME|API_KEY|API_SECRET`, `PUBLIC_CACHE_TTL_SECONDS`; order-service
  `EVENT_UPDATE_DEBOUNCE_MS` (default 300000).

### Phase 5, part 1 — QR tickets and door check-in (done)
- inventory-service: `Ticket.checkedInAt` / `checkedInBy` (migration `20261224000000_ticket_check_in`), `ticketCode.js`
  (HMAC codes, new env `TICKET_SIGNING_SECRET`, fails closed), `checkIn.js`, `POST /bookings/ticket-codes`,
  `POST|GET /api/host/events/:id/check-in`; `checkedInAt` in the host ticket list.
- order-service: `GET /api/orders/:id/tickets` (PAID only, `qrcode` dependency for the PNG data URL, `no-store`).
- api-gateway: the scan route has its own limiter and is registered before the global per-IP one.
- Also fixed a race in the phase 4 stats suite (it did not wait for queued ticket releases).
- Not built: QR in the confirmation email, check-in time window, undo, offline scanning, scanner staff role.

### Phase 5, part 2 — promo codes (done)
- order-service: `PromoCode` table, `Order.promoCodeId / promoCode / discountCents` (migration `20261224000000_promo_codes`),
  `src/promos.js` (pre-check, atomic claim, release, internal management routes). `POST /api/orders` takes `promoCode`;
  `orderTransitions.js` gives the use back on FAILED / CANCELLED. Discount is per ticket, inside `unitPriceCents`.
- inventory-service: `POST|GET /api/host/events/:id/promo-codes`, `PATCH .../:promoId` (ownership check, then forward).
- Not built: price preview before booking, order-level discounts, 100% codes, delete (codes are switched off).

### Phase 5, part 3 — waitlist (done)
- inventory-service: `WaitlistEntry` (migration `20261225000000_waitlist`), `src/waitlist.js` (join / leave / claim /
  worker), `routes/waitlist.js`, a queue check in `reserveTickets`, `POST /bookings/claim|unclaim`,
  `GET /api/host/events/:id/waitlist`; offers are announced through `eventOutbox.js`.
- order-service: `fromWaitlist` on `POST /api/orders`, `POST /internal/waitlist/offered`; notification template.
- api-gateway: `/api/waitlist`. New env `WAITLIST_CLAIM_WINDOW_MS`, `WAITLIST_TICK_MS`.
- Not built: claim link in the email, email on cancellation to people still waiting.

### Phase 5, part 4 — manual organizer payouts (done)
- Settings confirmed by the owner: fee 10% (`PLATFORM_FEE_PERCENT`), withdrawals 3 days after the end
  (`PAYOUT_DELAY_DAYS`, inventory-service), minimum $10 (`PAYOUT_MIN_CENTS`).
- order-service: `PayoutMethod`, `PayoutRequest` (migration `20261226000000_organizer_payouts`), `src/payouts.js`,
  `src/payoutCrypto.js`; new env `PAYOUT_ENCRYPTION_KEY`, `ADMIN_EMAIL`.
- inventory-service: `src/payoutWindow.js`, `POST /bookings/payout-events`; `cancelEvent` closes when payouts open;
  `updateEvent` freezes the dates of ended events and refuses an end in the past.
- api-gateway: `/api/payouts` (ORGANIZER), `/api/admin/payouts` (ADMIN). notification-service: two templates.
- A withdrawal takes the whole balance. The fee is stored per request, so a new rate only affects unwithdrawn money.
- Not built: partial withdrawals, email on rejection, key rotation,
  second-factor or cool-down when payout details change.

### Phase 5, part 5 — dashboard refunds and chargebacks (done)
- order-service: `Order.externalRefundCents / disputeId / disputeStatus` (migration
  `20261227000000_external_refunds_disputes`), `src/externalRefunds.js`, webhooks `charge.refunded`,
  `charge.dispute.created|closed`, outbox `order.access_changed`; payouts approval refuses an overdrawn request.
- inventory-service: `Ticket.voidedAt` (migration `20261227000000_ticket_void`), `POST /bookings/void`, check-in
  answers `TICKET_VOIDED`.
- Not built: dispute fees, reversing a failed dashboard refund, reselling a voided seat.

Verification so far: end-to-end suites against real Postgres 16 + Redis (phase 1: 75 checks, phase 2: 106,
phase 3: 89, phase 4 refunds: 73, phase 4 stats: 44, phase 4 extras: 69, phase 5 check-in: 25, phase 5 promos: 33, phase 5 waitlist: 35, phase 5 payouts, refunds and chargebacks: 62) and every migration applied to databases containing pre-existing data. See section 5 for what was
**not** verified.

---

## 2. What is left

### Phase 4 — host operations
1. ~~Event cancellation with refunds~~ — **done**, see section 1.
2. ~~Host stats and analytics over time~~ — **done**, see section 1. (Not built: week/month buckets, per-ticket-type
   or per-promo breakdowns, CSV export, caching of the stats; add them when needed.)
3. ~~Image upload~~ — **done** (Cloudinary), see section 1. (Not built: direct-to-Cloudinary signed uploads,
   automatic clean-up of orphaned files, image moderation, alt text.)
4. ~~Redis caching of the public event list~~ — **done**, see section 1. (Not built: per-event invalidation, caching of
   host endpoints, ETag / `Cache-Control` headers for a CDN.)
5. ~~Email buyers when an event is edited~~ — **done**, see section 1. (Not built: refunds because of a change, event
   time zones, a host-visible log of which notices went out.)

### Phase 5 — extras
1. ~~QR codes and check-in~~ — **done**, see section 1 (a `checkedInAt` timestamp, not a new ticket status).
2. ~~Promo codes~~ — **done**, see section 1.
3. ~~Waitlist~~ — **done**, see section 1.
4. ~~Manual organizer payouts~~ — **done**, see section 1.
5. ~~Dashboard refunds and chargebacks~~ — **done**, see section 1.
6. **Ticket tiers** (stretch, not built). Conflicts with the original "one price per event" scope; seat maps are out of scope.

### Cross-cutting / before calling it finished
- Before deploying: remove the published internal service, database and Redis ports in `docker-compose.yml`, and use real
  passwords and secrets.
- Done after Phase 5 part 3: `POST /tickets/:id/reserve` now requires `x-internal-secret` (`test.js` needs
  `INTERNAL_SERVICE_SECRET` in its environment).
- Run everything on the real stack (`docker compose up --build`) and fix whatever Prisma/Docker/Stripe/Resend
  surprises appear (see section 5).
- Optional: CORS configuration when the frontend arrives; asymmetric JWT keys; per-event currency; GCP deployment
  notes (secrets in Secret Manager, Memorystore for Redis, shared `JWT_SECRET` / `INTERNAL_SERVICE_SECRET`).
- Frontend: built, see `frontend/FRONTEND.md`.

---

## 3. Design decisions and conventions to keep

- Payouts: platform fee 10%, payable 3 days after the event ends, $10 minimum, whole balance per request. Cancelling
  closes when the event becomes payable, and ended events keep their dates. Do not loosen either without
  revisiting payouts.
- Refunded / disputed tickets stay `SOLD` with `voidedAt` set; they are not resold. Ticket access is synced from the
  order's current state, so delivery order does not matter.

- One price per event, in cents, USD. General admission only: one `Ticket` row per ticket (the rows are what gets locked).
- Price edits apply only to new orders (snapshot on the order at reservation time).
- Gateway verifies JWTs; services trust `x-user-*` only together with `x-gateway-secret`. Service-to-service calls use
  `x-internal-secret`. These are different headers on purpose.
- Every order state change = conditional `UPDATE ... WHERE status = 'PENDING'` + outbox event in the same transaction.
- Organizer-owned resources return `404` (not `403`) for other users' ids. Public responses never include organizer
  ids, buyer ids or sold/reserved counts.
- Raw SQL: pass timestamps as ISO strings with a cast (`${d.toISOString()}::timestamp`), cast numeric parameters
  (`${n}::int`), never `pg_advisory_lock` through `$queryRaw` (use `$executeRaw`),
  convert `COUNT(*)` with `::int`, compare timestamps with `NOW() AT TIME ZONE 'UTC'`.
- Never write secrets or single-use tokens to logs (the notification worker hides `auth.*` payloads).
- Prices/limits: `MAX_TICKETS_PER_EVENT` (10,000), `maxPerCustomer` 1-20, hold 2 min, payment window 10 min.

---

## 4. Environment variables

The full list per service is in each `services/*/.env.example`. Ones that are easy to miss:

- inventory-service: `TICKET_SIGNING_SECRET`, `CLOUDINARY_CLOUD_NAME|API_KEY|API_SECRET`, `PAYOUT_DELAY_DAYS`
- order-service: `PAYOUT_ENCRYPTION_KEY` (do not change after use), `ADMIN_EMAIL`, `PLATFORM_FEE_PERCENT`, `PAYOUT_MIN_CENTS`
- `JWT_SECRET` and `INTERNAL_SERVICE_SECRET` must be identical across services that use them.

---

## 5. Known gaps — verify on the first real run

The development sandbox had no Docker, no Stripe/Resend network access, and could not download Prisma's engines.
So the following were **not** exercised and are the first things to check with `docker compose up --build`:

- Prisma itself: both schemas pass Prisma's validator and every migration SQL was applied to real Postgres,
  but the Prisma Client ran through a stand-in (`dev-harness/`). Raw queries used `$queryRaw` / `$executeRaw`
  exactly as written, so type-inference surprises (parameter casts, `void` columns) would show up first there.
- Real Stripe Checkout and webhook delivery (the test suite signs webhooks with the real SDK but fakes Checkout).
- Real Cloudinary: the suite uses a fake server that checks the same signature scheme (`dev-harness/fake-cloudinary.mjs`).
  Upload one real image with your account's credentials, check that `cardUrl` / `thumbUrl` load, and that deleting
  an image removes it from the Media Library. Real Cloudinary also validates that the file is a decodable image.
- Real Prisma for the new raw SQL (`FOR UPDATE SKIP LOCKED`, `::jsonb`, `ANY(...::text[])`, timestamps passed as ISO
  strings with `::timestamp`) and for `EventImage` / `EventChange` / `EventNotice`.
- Real Stripe refunds: the suite fakes `stripe.refunds` (create / retrieve / list). Check against the real API that
  `refund.updated` and `charge.refunded` arrive (subscribe the webhook endpoint to `refund.updated`, `refund.failed`,
  `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`), that the `refund.*` event names exist in your API version (`2024-06-20`), and what
  `stripe.refunds.create` returns for a card in test mode (`succeeded` immediately is expected, see
  `docs/phase-4-testing.md`).
- Real Resend delivery (sandbox sender only reaches your own address; keep `REQUIRE_EMAIL_VERIFICATION=false`).
- The 1,000-user load test against a real Prisma connection pool (`node load-test.js <eventId> [quantity]`; the
  inventory service sheds load with `503` above `RESERVE_MAX_IN_FLIGHT`).
- Docker image builds with the new dependencies (`zod`, `bullmq`/`ioredis` in auth-service).

- Payouts: real Prisma for `payoutMethod.upsert`, the `::bigint` sums and `FOR SHARE` query; set the new env vars.
- Phase 5: run `npm install` / rebuild order-service (`qrcode`), set `TICKET_SIGNING_SECRET`, scan a real QR with a phone.

Quick manual checklist: `docs/phase-1-testing.md`, `docs/phase-2-testing.md`, `docs/phase-3-testing.md`, `docs/phase-4-testing.md`,
`docs/phase-5-testing.md`.

Also check with real Prisma: the promo claim (`UPDATE ... RETURNING` inside the order transaction) under load.

---

## 6. Test harness

`dev-harness/` rebuilds a sandbox stack from the repo (real Postgres + Redis, faked Stripe/Resend, Prisma stand-in)
and runs the suites kept there: phase 3 (89 checks), phase 4 refunds (73), stats (44), extras (69), phase 5 check-in
(25), promos (33), waitlist (35) and payouts with dashboard refunds / chargebacks (62). Instructions in `dev-harness/README.md`. The phase 1 and phase 2 suites were
run during development but are not kept in the repo; rewrite them against the same harness if regression coverage
for those phases is wanted.
