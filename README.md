# ReserveX — Flash-Sale Ticket Booking Platform

ReserveX is a backend-focused **microservices ticket-booking system** designed for high-concurrency scenarios such as flash sales, where many users may try to reserve the same ticket at the same time.

The project focuses on the parts of booking systems that become difficult under load: preventing overselling, keeping ticket and order state consistent, handling Stripe webhooks safely, processing work asynchronously, and recovering when jobs or services fail.

The reservation flow has been tested with **1,000 concurrent requests against a single ticket with zero duplicate bookings**.

---

## What the project does

A typical booking flow is:

```text
Client
  |
  v
API Gateway
  |
  +-------------------+-------------------+
  |                   |                   |
  v                   v                   v
Auth Service      Order Service     Inventory Service
  |                   |                   |
  v                   v                   v
Auth DB           Order DB        Inventory DB
                      |
                 Stripe Checkout
                      |
                Stripe Webhook
                      |
             Transactional Outbox
                      |
                   BullMQ
                      |
                      v
             Notification Service

                    Redis
          +---------+---------+
          |         |         |
       Locks      Queues   Rate Limiting
```

Each service owns its own PostgreSQL database. Redis is shared for distributed locking, BullMQ, and API rate limiting. Stripe is the external payment authority.

---

## Project status

Built so far (details in [`docs/PROGRESS.md`](docs/PROGRESS.md), which also lists everything still to do):

| Phase | Scope | State |
|---|---|---|
| 1 | Identity and gateway: JWT access + rotating refresh tokens, roles, organizer application and admin approval, email verification, password reset, gateway auth | done |
| 2 | Events and inventory: organizer event management (`/api/host`), general-admission ticket generation, pause/resume, public catalogue, capacity estimator | done |
| 3 | Booking core: reserve by quantity, multi-ticket orders, max per customer, order lookup / my orders / cancel, `/payment-cancelled`, failed-payment email | done |
| 4 | Host operations: event cancellation with refunds, host statistics, event images (Cloudinary), Redis caching of the public catalogue, emails to buyers when an event is edited | done |
| 5 | Extras: QR tickets and door check-in, promo codes, waitlist, manual organizer payouts. Ticket tiers were an optional stretch and are not built | done |

---

## What is left

The planned backend features are built. What remains is verification and clean-up. To continue the work (for example in a new chat), start with `docs/PROGRESS.md`.

**1. Run it on the real stack** (`docker compose up --build`). So far the tests used real Postgres and Redis, but a Prisma stand-in and fake Stripe, Resend and Cloudinary.

- [ ] All services start and migrations apply
- [ ] New env values set: `TICKET_SIGNING_SECRET`, `PAYOUT_ENCRYPTION_KEY`, `ADMIN_EMAIL`, `CLOUDINARY_*`
- [ ] Manual checks in `docs/phase-1-testing.md` to `docs/phase-5-testing.md`
- [ ] Stripe test mode: checkout, webhook and event-cancellation refund (webhook events include `refund.updated`, `refund.failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`)
- [ ] Refund a test payment in the Stripe dashboard and check that the ticket is refused and the balance drops
- [ ] Real emails arrive, one image uploads to Cloudinary, a ticket QR scans from a phone
- [ ] Load test: `node load-test.js <eventId>`

**2. Before deploying**

- [ ] Remove the published internal service, database and Redis ports from `docker-compose.yml`
- [ ] Use real passwords and secrets (on GCP, keep them in Secret Manager)

Optional: ticket tiers, CORS (needed once there is a frontend), a password re-check before changing payout details, an email when a payout is rejected. A basic React frontend is in `frontend/` (see `frontend/FRONTEND.md`).

## Main ticket lifecycle

```text
AVAILABLE
   |
   v
RESERVED (2-minute hold)
   |
   v
PENDING PAYMENT (10-minute application window)
   |
   +--------------------+
   |                    |
   v                    v
Payment succeeds    Payment expires/fails
   |                    |
   v                    v
PAID ORDER           FAILED ORDER
   |
   v
INVENTORY /sell      INVENTORY /release
   |                    |
   v                    v
SOLD                AVAILABLE
```

A customer books **one or more tickets for an event** (`POST /api/orders` with `eventId` and `quantity`). All tickets in an order move through these states together, and the order itself follows its own small state machine:

```text
Order:  PENDING -> PAID        Stripe confirmed the payment      (tickets SOLD, confirmation email)
        PENDING -> FAILED      payment window / hold expired, or payment could not be started
                               (tickets released, "not completed" email; closedReason says why)
        PENDING -> CANCELLED   the customer cancelled            (tickets released)
```

If the organizer cancels the event, orders that were already paid get a full refund:

```text
Order:  PAID -> REFUND_PENDING   the event was cancelled          ("event cancelled, refund started" email, Stripe refund job)
        REFUND_PENDING -> REFUNDED   Stripe confirmed the refund   ("refund issued" email)
        (PENDING orders of that event become CANCELLED with closedReason EVENT_CANCELLED; nobody is charged)
```

Each transition is a conditional `UPDATE ... WHERE status = '<expected status>'` written together with an outbox event in one transaction, so it can only happen once even if a webhook, an expiry job, the reconciler and the customer all race.

The **2-minute reservation hold** and the **10-minute payment window** are separate clocks:

- `Ticket.reservedUntil` controls the ticket reservation hold in inventory-service.
- `Order.paymentExpiresAt` controls the application-level payment deadline in order-service.

---

## Why the architecture exists

### Concurrency-safe reservations

Many users can compete for the same ticket simultaneously. ReserveX uses multiple layers of protection:

1. **Redis distributed locking** reduces contention around the reservation critical section.
2. **PostgreSQL row-level locking (`SELECT ... FOR UPDATE`)** provides database-level serialization.
3. **Optimistic version checks** provide an additional correctness guard.

PostgreSQL remains the final correctness authority. The result is that a single ticket cannot be successfully reserved by multiple concurrent requests.

**Booking several tickets at once.** `POST /bookings/reserve` in inventory-service picks `quantity` available tickets of the event with one `UPDATE ... WHERE id IN (SELECT ... LIMIT n FOR UPDATE SKIP LOCKED)`. Concurrent buyers skip each other's locked rows and take different tickets instead of queueing, and if fewer than `n` could be taken the whole transaction rolls back, so an order never holds a partial set. The per-customer limit is checked in the same transaction under a `pg_advisory_xact_lock(event, user)`, so one user firing parallel requests cannot exceed `maxPerCustomer`, while different users never wait for each other. Trade-off: when an event is almost sold out, a buyer can occasionally get "only N left" while another buyer's rows are momentarily locked, and simply retries.

### Payment is confirmed by Stripe webhooks

The `/pay` endpoint starts the Stripe Checkout flow; it does not assume that creating a Checkout Session means payment succeeded.

The Stripe webhook:

- verifies the Stripe signature,
- records event IDs so redelivered events are handled idempotently,
- applies atomic order-state transitions,
- and triggers downstream fulfillment through the outbox flow.

### Transactional Outbox

Order state changes and their downstream events are committed together through the **Transactional Outbox Pattern**.

This prevents a situation where the database says an order changed but the event needed to fulfill the ticket or send a notification was lost because the service crashed immediately afterward.

The outbox relay publishes work to BullMQ using stable job IDs. Downstream processing is therefore safe to retry.

### BullMQ and retries

BullMQ handles asynchronous work such as:

- ticket fulfillment,
- ticket release/expiry work,
- notifications,
- background payment/session-expiry work.

Jobs use retries and exponential backoff for transient failures.

### Event cancellation and refunds

Inventory-service owns events but cannot see orders, and order-service owns orders but not events, so cancelling an event crosses a service boundary:

```text
POST /api/host/events/:id/cancel
  inventory-service: one transaction = event.status CANCELLED + an OutboxEvent row   (selling stops immediately)
        |
        |  eventOutbox.js: POST /internal/events/cancelled   (retried with backoff until order-service answers 2xx)
        v
  order-service: records the event in CancelledEvent, then sweeps its orders
        PAID    -> REFUND_PENDING  (outbox: order.refund_pending) -> BullMQ "refunds" job -> stripe.refunds.create
        PENDING -> CANCELLED       (Stripe Checkout session expired first, tickets released)
        Stripe webhooks refund.updated / refund.failed / charge.refunded -> REFUNDED
```

Why it is built this way:

- **Outbox in inventory-service.** Calling order-service inside the cancel transaction could leave the event cancelled with nobody told (or the reverse). The outbox row commits with the cancellation, so a crash or an order-service outage only delays the refunds.
- **The sweep is repeated, not one-shot.** `CancelledEvent` is joined against `Order` on every reconciliation tick, so an order that only becomes `PAID` after the cancellation (its webhook was slow) or `PENDING` (a reservation that raced the cancel) is still handled.
- **No double refunds.** Four layers: the Stripe idempotency key `refund-<orderId>`, the refund id stored on the order, a look at the payment intent's existing refunds on every retry (idempotency keys only last 24 hours), and the conditional `REFUND_PENDING -> REFUNDED` update.
- **Three ways to finish a refund**, each safe to run twice: the BullMQ job (5 attempts, exponential backoff, rate-limited to stay under Stripe's limits), Stripe's refund webhooks, and the reconciler, which retries refunds with no recent attempt and asks Stripe about refunds that are still `pending`.
- **Failures stay visible.** A refund Stripe cannot make (charge too old, card closed, refund reported `failed`) is not retried forever: the order stays `REFUND_PENDING`, `refundError` says why, and `GET /api/host/events/:id/refunds` counts it under `failing`. After 25 automatic attempts, or on a permanent error, only a person can fix it (to retry one by hand: `UPDATE "Order" SET "refundAttempts" = 0 WHERE id = '...'`).
- **Emails never block money.** Releasing tickets and refunding do not wait for the buyer's address; if auth-service is down the email is postponed with backoff (about 10 minutes of retries) while everything else carries on.

### Caching of the public catalogue

`GET /api/inventory/events` and `/events/:id` are read far more often than they change, so they are served from Redis:

- **TTL of 5 seconds** (`PUBLIC_CACHE_TTL_SECONDS`, `0` turns it off), with 20% jitter so entries of a busy page do not all expire together. Concurrent identical misses inside one instance share a single database query.
- **Host changes invalidate at once.** Edit, publish, pause, resume, cancel and image changes bump a version number that is part of every cache key (O(1), no key scanning); old entries just age out.
- **Ticket sales do not invalidate.** `available` / `soldOut` / `salesOpen` can be up to one TTL old. That is only ever optimistic or pessimistic *display*: reservations always check the database, so the cache cannot cause an oversell.
- **Not cached:** free-text search (`q`, too many distinct queries), and `404` answers.
- **Redis is optional.** When it is down the endpoints answer straight from Postgres (same fail-open circuit breaker as the reservation lock); a missed invalidation is bounded by the TTL.

### Telling buyers an event changed

```text
PATCH /api/host/events/:id  (date / end time / venue changed, event not a draft)
  inventory-service: one transaction = the edit + an `event.updated` outbox row
        |  eventOutbox.js -> POST /internal/events/updated   (idempotent by update id, retried until 2xx)
        v
  order-service: EventChange rows ... quiet for EVENT_UPDATE_DEBOUNCE_MS (5 min) ... merged into ONE EventNotice
        -> batches of 200 PAID orders -> `order.event_updated` outbox events -> email (address looked up, retried)
```

- **One email per burst of edits.** Changes are held back until the organizer has been quiet for 5 minutes, then merged per field (oldest "from", newest "to"). A field that ended up where it started is dropped; if nothing is left, nobody is emailed.
- **Only people who saw the old details.** Orders paid after the first edit already bought the new details and are not told; unpaid reservations are not told either.
- **Exactly once per buyer.** The fan-out writes a batch of outbox events and moves a cursor in the same transaction, so a crash can neither skip nor repeat a buyer; a repeated delivery from inventory is ignored by its update id.
- **Cancelled in the meantime:** the notice is dropped; those buyers get the cancellation and refund emails.
- Dates in the email are shown in UTC (events have no time zone yet).

### QR tickets and door check-in

A paid order's tickets carry a signed code, `RX1.<ticketId>.<HMAC-SHA256>`, returned as text and as a QR image.

- **Signed, not stored.** The HMAC covers the ticket, its event and its holder, all re-read from the database at scan time. A code cannot be forged or edited, holds no personal data, and needs no table of its own. Only inventory-service has the key (`TICKET_SIGNING_SECRET`), and it both issues and verifies.
- **One entry per ticket.** Check-in is a single conditional `UPDATE ... WHERE status = 'SOLD' AND "checkedInAt" IS NULL`, so of any number of simultaneous scans exactly one succeeds.
- **A timestamp, not a new status.** A checked-in ticket is still `SOLD`, so counts, the per-customer limit and statistics are unaffected.
- **Refunded tickets are refused** because refunds only happen when the event is cancelled, and a cancelled event admits nobody. The scan never calls order-service.
- **A code is a bearer token.** Whoever shows a screenshot first gets in; the second scan is told when the first happened.

### Promo codes

An organizer creates codes per event: a percentage (1-99) or a fixed number of cents **off each ticket**, with an optional validity window, a total use limit and a per-user limit (default 1). One order counts as one use.

- **Owned by order-service**, so counting a use and creating the order are one transaction. The host routes in inventory-service check event ownership and forward.
- **No overshoot.** `UPDATE ... SET usedCount + 1 WHERE usedCount < maxUses` checks and counts at once and locks the row until commit, which also makes the per-user count safe. The cost: buyers of one popular code are processed one at a time.
- **Dead codes are rejected before tickets are held** by a read-only pre-check; the transaction remains the authority.
- **A use is given back** when the order ends `FAILED` or `CANCELLED`, in the same transaction as that change.
- **The discount is in the price snapshot** (`unitPriceCents`, `amountCents`, `discountCents`), so Stripe, refunds and statistics use the discounted figures without special cases. A total under Stripe's 50-cent minimum is refused, so free tickets are not possible with a code.

### Waitlist

When an event is sold out, customers can queue for it. As tickets come free (a cancelled or unpaid order, or the organizer adding tickets), the first person whose quantity fits gets an **offer**: the tickets are held for them for 15 minutes and they are emailed.

- **An offer is a real hold.** The ticket rows are `RESERVED` in the user's name until the window ends, so nothing new can oversell them.
- **Claiming** is `POST /api/orders { eventId, fromWaitlist: true }`: the hold becomes a normal 2-minute reservation and payment, promo codes and refunds work as usual. A refused promo code leaves the offer open.
- **No queue jumping.** While someone waiting could be served with the free tickets, ordinary booking answers `409 WAITLIST_ACTIVE`. That check only runs when tickets are free, so the sold-out path costs the same as before.
- **Order of service** is join order among people whose quantity fits. Someone who wants 4 does not block the sale of 1, but can be overtaken while tickets come back one at a time.
- A worker in inventory-service expires offers and makes new ones; an advisory lock per event lets several instances run it safely. The email goes through the existing outbox chain.

### Organizer payouts

All money is collected by the platform's Stripe account. Organizers are paid **by hand**: they save a PayPal email, bank account or UPI ID and ask for a withdrawal, the admin is emailed, approves it, sends the money and records the transaction id (and the INR sent).

`REQUESTED -> IN_PROGRESS -> PAID`, or `REJECTED` (the amount returns to the balance).

- **Balance** = paid sales of payable events that no earlier withdrawal (other than rejected ones) covers, minus the platform fee (`PLATFORM_FEE_PERCENT`, 10). A withdrawal takes the whole balance and needs at least `PAYOUT_MIN_CENTS` ($10).
- **Payable** = the event was not cancelled and ended `PAYOUT_DELAY_DAYS` (3) ago; without an end time, the start time counts.
- **No refund after payout.** From that same moment the event cannot be cancelled. Ended events keep their dates, and no edit can move an end into the past.
- **One balance, one request.** The balance check and the insert share a transaction behind a per-organizer advisory lock.
- **Payout details** are encrypted (AES-256-GCM, `PAYOUT_ENCRYPTION_KEY`), snapshotted on the request and masked everywhere except the admin's single-request view. They are never logged or emailed.

```text
GET  /api/payouts/method                  organizer: saved method (masked)
PUT  /api/payouts/method                  { "type": "UPI", "upiId": "name@bank" }
                                          { "type": "BANK", "accountHolder", "accountNumber", "ifsc" }
                                          { "type": "PAYPAL", "email" }
GET  /api/payouts/balance                 available, fee, held, pending, paid out
POST /api/payouts                         {}  withdraw the whole balance
GET  /api/payouts                         own requests (?status=&page=&limit=)

GET  /api/admin/payouts                   all requests, masked
GET  /api/admin/payouts/:id               full payout details, to send the money
POST /api/admin/payouts/:id/approve
POST /api/admin/payouts/:id/paid          { "transactionRef": "UTR...", "paidInrPaise": 300000 }
POST /api/admin/payouts/:id/reject        { "reason": "..." }
```

`paidInrPaise` is required for UPI and bank payouts.

#### Dashboard refunds and chargebacks

Money can also go back to a buyer outside ReserveX. Stripe's webhooks tell order-service:

| What happens in Stripe | Ticket | Organizer balance |
|---|---|---|
| Partial refund | stays valid (Stripe cannot say which ticket) | refunded amount removed |
| Full refund | order `REFUNDED`, tickets voided, buyer emailed | order removed |
| Dispute opened or lost | tickets voided | order removed |
| Dispute won (or inquiry closed) | valid again | order back |

- A voided ticket is refused at the door (`409 TICKET_VOIDED`). Its seat is **not** put back on sale.
- Voiding reaches inventory-service through the outbox and is retried until it succeeds.
- If a withdrawal was already requested, the admin view shows `overdrawnCents` and approval answers `409 BALANCE_CHANGED`: reject it and the organizer requests again. Check `overdrawnCents` before sending an already approved one.
- If the money was already paid out, the shortfall is taken from the organizer's next sales.

Subscribe the Stripe webhook endpoint to `charge.refunded`, `charge.dispute.created` and `charge.dispute.closed` (besides the checkout and `refund.*` events).

Collecting and forwarding other people's money is regulated in India: keep this a portfolio demo until a professional has checked it.

### Reconciliation and recovery

The order service has a periodic reconciliation loop as a backup for the normal payment-expiry path.

It can:

- find overdue `PENDING` orders,
- re-check the corresponding Stripe Checkout Session,
- recover a payment if Stripe says it succeeded but the webhook was delayed or lost,
- expire an overdue open Stripe session,
- fail an order when its payment window has elapsed,
- fail abandoned orders where the user never reached `/pay`,
- cancel or refund orders of cancelled events that were missed (see above),
- and retry refunds that got stuck or finished at Stripe without a webhook.

This gives the system a recovery path instead of assuming every webhook or scheduled job will always run successfully.

---

## Gateway and rate limiting

All normal client traffic goes through the API Gateway on port `3000`.

The gateway:

- proxies requests to the individual services,
- **verifies the user's JWT access token** and forwards the verified identity to the services (`x-user-id`, `x-user-role`, plus `x-gateway-secret` so a service can tell the headers came from the gateway),
- strips any identity headers a client tries to send,
- applies Redis-backed rate limiting,
- keeps the Stripe webhook route outside the public-client rate limiter and the JWT check (Stripe signs it instead),
- and exposes inventory read-only (`GET`): reserve / sell / release are driven by the order service.

Current limits in the gateway are (each limiter keeps its own counters):

- global client limiter: **60 requests/minute** per client IP,
- order API limiter: **5 requests/10 seconds** per authenticated user,
- organizer (`/api/host`) limiter: **20 requests/10 seconds** per user,
- waitlist limiter, and payout changes (`/api/payouts`, `/api/admin/payouts`, non-`GET`): **5 requests/10 seconds** per user each,
- check-in scanning: **600 requests/minute** per organizer, instead of the global limit,
- sensitive auth routes (login, register, forgot/reset password, resend verification): **10 requests/minute** per client IP.

`x-api-key` is only honoured as a rate-limit identity when `RATE_LIMIT_TRUST_API_KEY=true` (for load tests that simulate many clients from one machine). Clients can forge that header, so keep it `false` outside testing.

---

## Services

### API Gateway — `3000`

Routes traffic to the internal services and applies rate limiting.

### Auth Service — `4001`

Handles registration, login, JWT access tokens with rotating refresh tokens, email verification, password reset, roles (`USER`, `ORGANIZER`, `ADMIN`), organizer applications and admin approval, plus the internal user lookup. See [Authentication](#authentication).

### Inventory Service — `4002`

Owns events and tickets, including reservation, payment-state transitions, selling, releasing, reservation expiry, images, check-in and the waitlist. Decides which events can be paid out. Tells order-service about cancelled events through a transactional outbox.

### Order Service — `4003`

Owns orders and payment flow, including Stripe Checkout, Stripe webhooks, order transitions, outbox processing, reconciliation, refunds for cancelled events, promo codes, statistics and organizer payouts.

### Notification Service — `4004`

Consumes notification jobs from BullMQ and sends email notifications through Resend.

---

## API overview

The public API is exposed through the gateway at `http://localhost:3000`.

### Auth

Public (no token):

```text
POST /api/auth/register
POST /api/auth/login
POST /api/auth/refresh
POST /api/auth/logout
POST /api/auth/forgot-password
POST /api/auth/reset-password
POST /api/auth/resend-verification
GET  /api/auth/verify-email?token=...
POST /api/auth/verify-email
```

Requires `Authorization: Bearer <accessToken>`:

```text
GET  /api/auth/me
POST /api/auth/logout-all
POST /api/auth/organizer/apply
```

Admin only:

```text
GET  /api/auth/admin/organizer-applications?status=PENDING
POST /api/auth/admin/organizers/:userId/approve
POST /api/auth/admin/organizers/:userId/reject
```

The internal user lookup (`GET /users/:id`) is service-to-service only and is not reachable through the gateway.

### Events (public, no token)

```text
GET /api/inventory/events?category=&city=&q=&from=&to=&page=&limit=
GET /api/inventory/events/:id
```

Both answer with an `X-Cache` header (`HIT`, `MISS` or `BYPASS`): the responses come from a Redis cache, see "Caching of the public catalogue" below. Every event has `coverImage` (or `null`) and `images`, each with `url`, `cardUrl` (800x450) and `thumbUrl` (200x200).

The list shows upcoming `PUBLISHED` and `PAUSED` events, sorted by start time. The detail view also works for cancelled events (so ticket holders can see what happened) and returns `404` for drafts. Public responses show how many tickets are still `available` and whether `salesOpen`; they never include the organizer or sold/reserved numbers.

### Host (organizer token required)

An approved organizer (`role: ORGANIZER`, see [Authentication](#authentication)) manages events under `/api/host`:

```text
POST   /api/host/capacity-estimate
POST   /api/host/events                    create a DRAFT
GET    /api/host/events?status=&page=&limit=
GET    /api/host/events/:id                details + sold / reserved / available
PATCH  /api/host/events/:id                edit
DELETE /api/host/events/:id                drafts only
POST   /api/host/events/:id/publish        DRAFT -> PUBLISHED (generates the tickets)
POST   /api/host/events/:id/pause          PUBLISHED -> PAUSED
POST   /api/host/events/:id/resume         PAUSED -> PUBLISHED
POST   /api/host/events/:id/images         upload one image (the request body is the file, see below)
PUT    /api/host/events/:id/images/order   { imageIds: [...] } the first one becomes the cover
DELETE /api/host/events/:id/images/:imageId
POST   /api/host/events/:id/cancel         refunds every paid order, see below
POST   /api/host/events/:id/check-in       { code } from the scanned QR, see below
GET    /api/host/events/:id/check-in       { sold, checkedIn, remaining }
POST   /api/host/events/:id/promo-codes    { code, discountType, value, startsAt?, endsAt?, maxUses?, perUserLimit? }
GET    /api/host/events/:id/promo-codes    with usedCount, paidOrders, discountGivenCents
PATCH  /api/host/events/:id/promo-codes/:promoId   { active?, startsAt?, endsAt?, maxUses?, perUserLimit? }
GET    /api/host/events/:id/refunds        refund progress of a cancelled event
GET    /api/host/events/:id/stats?bucket=hour|day&from=&to=    tickets, revenue, order funnel, sales over time
GET    /api/host/stats?status=&page=&limit=                    all events at a glance, with totals
GET    /api/host/events/:id/tickets?status=&page=&limit=
```

Event fields: `title`, `description`, `category` (`CONCERT`, `FESTIVAL`, `CLUB`, `HOUSE`, `SPORTS`, `OTHER`), `startsAt` / `endsAt` (ISO 8601 with timezone), `venueName`, `venueAddress`, `city`, `price` (one price per event, in cents, USD), `totalTickets`, `maxPerCustomer`, and the optional capacity-planning fields `venueAreaM2`, `venueArrangement` (`STANDING` / `SEATED`) and `verifiedMaxOccupancy`.

Rules:

- General admission only. Publishing creates one `AVAILABLE` ticket row per ticket (`GA-0001`, `GA-0002`, ...), so booking keeps using the same row-level locking as before.
- On a live event you can change the price (it applies to new orders), the details, `maxPerCustomer`, and `totalTickets`. Raising the total adds tickets. Lowering it removes only `AVAILABLE` tickets (highest numbers first) and never goes below what is sold or reserved; if customers are reserving at that moment it fails with `409` and changes nothing.
- `PAUSED` stops new reservations; people who already hold tickets can still pay. Sales also close automatically when the event starts.
- Cancelling works in any state except `CANCELLED`, until `PAYOUT_DELAY_DAYS` after the event ended (then `409 CANCEL_WINDOW_CLOSED`), with or without sales, and cannot be undone. Selling stops at once. Every paid order is refunded in full and its buyer is emailed, unpaid orders are cancelled and their tickets released. There are no partial refunds. Tickets that were sold stay `SOLD` in inventory; the event's `CANCELLED` status is what makes them void.
- **Images.** Send the file as the request body with `Content-Type: image/jpeg`, `image/png` or `image/webp` (for example `fetch(url, { method: "POST", headers: { "Content-Type": file.type, Authorization }, body: file })`); up to 5 MB and 6 images per event, the first is the cover. The bytes are checked, not just the header (`415` for anything else, `413` when too large, `409` over the limit or on a cancelled event, `503` when Cloudinary is not configured, `502` when it is unreachable). The server signs the upload and sends it to Cloudinary, so the API secret never reaches a browser, and the file goes to `reservex/events/<event id>/`. Deleting an image, or a draft, deletes the files too (best effort: a file that cannot be deleted right now is only an orphan in Cloudinary, never a broken event).
- **Editing events.** Changing the date, end time or venue of an event that is not a draft answers with `buyerNotification: { fields: [...] }`: everyone with a paid order is emailed once, after the organizer has stopped editing for a few minutes (several edits become one email, an edit that is reverted sends nothing). Title, description, price and ticket total changes do not send email.
- **Statistics.** Ticket counts come from inventory-service (`tickets`: total, available, reserved, sold, `sellThroughPercent`), money and orders from order-service (`sales`, `funnel`, `series`); they can differ for a moment while a sale is being finalized.
  - `sales`: `paidOrders`, `ticketsSold`, `ticketsRefunded`, `grossRevenueCents`, `refundedCents`, `refundPendingCents`, `netRevenueCents` (gross minus refunded minus refund pending), `averageOrderCents`. "Paid" means ever paid, so refunded orders still count towards gross.
  - `funnel`: order counts per status, `failedReasons` / `cancelledReasons` by `closedReason`, and `conversionRate` = paid / (paid + failed + cancelled by the customer). Pending orders are not counted yet, and orders cancelled because the organizer cancelled the event are left out because they are not the buyer's decision. `null` until something has been decided.
  - `series`: paid orders, tickets and revenue per `hour` or `day` (UTC), zero-filled so it can be charted directly, based on `paidAt`. `from` defaults to the first sale, `to` to now (exclusive); more than 500 buckets is a `400` with code `RANGE_TOO_LARGE`. Orders paid before `paidAt` existed use their creation time.
  - `GET /api/host/stats` lists a page of the organizer's events (newest first, optional `status` filter) with the same `tickets` and `sales` numbers plus `totals` over every matching event, not just the page. A draft shows its planned `totalTickets`; its `tickets` are zero until it is published.
- `GET /api/host/events/:id/refunds` (only for cancelled events) returns `ordersNotified` (false for a moment until inventory-service has delivered the cancellation), `ordersByStatus`, and `refunds`: `awaitingRefund`, `pending`, `refunded`, `failing` (needs attention), `refundedAmountCents`, `outstandingAmountCents`, plus `complete` once nothing is left to cancel or refund.
- **Check-in.** `200` means let the person in. Otherwise: `400 INVALID_TICKET`, or `409` with `WRONG_EVENT`, `ALREADY_CHECKED_IN` (with `checkedInAt`), `EVENT_CANCELLED`, `TICKET_VOIDED` or `NOT_SOLD`; `503 TICKETING_NOT_CONFIGURED` without `TICKET_SIGNING_SECRET`. Scanning has its own gateway limit (600/minute per organizer account) instead of the per-IP one, because a venue's scanners share an address.
- Other organizers' events return `404`, as if they did not exist.

**Capacity estimator.** `POST /api/host/capacity-estimate` with `{ areaM2, arrangement, spacePerPersonM2?, declaredMaxOccupancy? }` returns `floor(area / space per person)` using configurable assumptions (default 0.7 m² standing, 1.0 m² seated, gross including aisles). You subtract stages, walkways and equipment from the area yourself. A `declaredMaxOccupancy` (for example from a venue permit) caps the recommendation, and the same number caps `totalTickets` when you create or edit an event. ReserveX cannot verify that number, it only enforces it. The estimate is advisory: a ticket total above it only produces a warning, and the response always carries a reminder to check local safety rules.

### Waitlist (bearer token)

```text
POST   /api/waitlist/:eventId    { quantity }  join (only when you could not book instead)
GET    /api/waitlist/:eventId    status, position, offerExpiresAt
DELETE /api/waitlist/:eventId    leave (an open offer passes to the next person)
```

Status is `WAITING`, `OFFERED`, `CLAIMED`, `EXPIRED`, `LEFT` or `CLOSED` (event cancelled or started). Organizers see the totals at `GET /api/host/events/:id/waitlist`.

### Inventory

Through the gateway, ticket lookup is read-only:

```text
GET  /api/inventory/tickets/:id
```

Ticket rows say who holds them, so ticket lookups are internal (`404` through the gateway). Internal-only APIs on the inventory service (they need `x-internal-secret`, and the gateway rejects non-GET requests to `/api/inventory`):

```text
POST /bookings/reserve        { eventId, userId, quantity }   all-or-nothing
POST /bookings/lookup         { ticketIds }
POST /bookings/mark-pending   { userId, ticketIds, paymentExpiresAt }
POST /bookings/sell           { userId, ticketIds }           idempotent
POST /bookings/release        { userId, ticketIds }           idempotent
POST /bookings/ticket-codes   { userId, ticketIds }           signed entry codes of sold tickets
POST /bookings/claim          { eventId, userId }             open waitlist offer -> reservation
POST /bookings/unclaim        { eventId, userId }             puts it back if the order failed
POST /bookings/void           { userId, ticketIds, voided }   refunded / disputed tickets
POST /bookings/payout-events  { organizerId }                 which events can be paid out
```

The older single-ticket routes (`/tickets/:id/reserve|mark-pending|sell|release`) still exist for the demo scripts and for queue jobs created before this change. All of them require `x-internal-secret`.

### Orders

All order routes except the Stripe webhook require a bearer token. The user is taken from the token; a `userId` in the body is ignored.

Book tickets (body: `{ "eventId": "...", "quantity": 1, "promoCode": "EARLY20" }`, quantity 1-20, default 1, `promoCode` optional; a refused code answers `409` with `PROMO_INVALID`, `PROMO_EXPIRED`, `PROMO_EXHAUSTED`, `PROMO_LIMIT_REACHED` or `PROMO_NOT_APPLICABLE` and books nothing). Reserves the tickets for 2 minutes and creates a `PENDING` order with the price fixed at that moment. Refusals carry a `code`: `SOLD_OUT`, `NOT_ENOUGH_TICKETS` (with `available`), `LIMIT_EXCEEDED` (with `limit`, `alreadyHolding`), `SALES_PAUSED`, `SALES_CLOSED`, `EVENT_CANCELLED`, `EVENT_NOT_FOUND`:

```text
POST /api/orders
```

Start payment (returns the Stripe Checkout URL; one session for all tickets of the order):

```text
POST /api/orders/:id/pay
```

My orders, one order, and cancelling a `PENDING` order (expires the Stripe session, releases the tickets):

```text
GET  /api/orders?status=&page=&limit=
GET  /api/orders/:id
POST /api/orders/:id/cancel
GET  /api/orders/:id/tickets    PAID orders: each ticket with `code`, `qrDataUrl` (PNG) and `checkedInAt`
```

Order `status` is one of `PENDING`, `PAID`, `FAILED`, `CANCELLED`, `REFUND_PENDING`, `REFUNDED`; `closedReason` says why an order ended (`EVENT_CANCELLED` for cancelled events). Customers cannot cancel or refund a paid order themselves; only an event cancellation refunds it.

Someone else's order looks exactly like a missing one (`404`). The gateway serves `GET /payment-cancelled?order_id=...` (Stripe's cancel URL) and `GET /payment-success`.

Stripe webhook (subscribe the endpoint to `checkout.session.completed`, `checkout.session.expired`, `refund.updated`, `refund.failed` and `charge.refunded`; `stripe listen` forwards everything by default):

```text
POST /api/orders/webhooks/stripe
```

Service-to-service endpoints of order-service (internal secret required; the gateway answers `404` for `/api/orders/internal`):

```text
POST /internal/events/cancelled          { eventId, eventName?, cancelledAt }   idempotent
GET  /internal/events/:eventId/refunds
GET  /internal/events/:eventId/stats?bucket=&from=&to=
POST /internal/events/sales-totals       { eventIds: [...up to 500] }
POST /internal/events/updated            { updateId, eventId, eventName, changedAt, changes }   idempotent
```

Health check:

```text
GET /api/orders/health
```

Successful payments redirect to:

```text
GET /payment-success?session_id=...
```

---

## Authentication

```text
Client --Bearer JWT--> API Gateway --x-user-id / x-user-role / x-gateway-secret--> service
```

- **Login** returns a short-lived access token (JWT, 15 min) and an opaque refresh token (7 days). Only a SHA-256 hash of the refresh token is stored.
- **Refresh** rotates the token: the presented one is revoked and a new pair is issued. Presenting a token that was already used revokes all of that user's sessions (reuse detection).
- **Gateway verification** checks signature, issuer and expiry (HS256 only), then forwards the verified identity to the service. `x-gateway-secret` is a different header from `x-internal-secret` on purpose, so a user request can never unlock the service-to-service endpoints (sell, release, user lookup).
- **Email verification** and **password reset** use single-use hashed tokens delivered by email through the same BullMQ queue and notification-service as the order emails. `REQUIRE_EMAIL_VERIFICATION=false` (default) lets users log in before verifying, which is convenient with Resend's sandbox sender; set it to `true` for real use. A password reset revokes every session.
- **Organizers**: a user applies (`POST /api/auth/organizer/apply`), an admin approves or rejects, and approval changes the role to `ORGANIZER`. The first admin is created at startup from `ADMIN_EMAIL` / `ADMIN_PASSWORD`.

---

## Tech stack

### Backend

- Node.js
- Express.js

### Data

- PostgreSQL 16
- Prisma
- Redis 7

### Asynchronous processing

- BullMQ
- ioredis

### Payments

- Stripe Checkout
- Stripe Webhooks

### Infrastructure

- Docker
- Docker Compose

### Authentication / security

- JWT
- Internal service secret checks
- Stripe signature verification

---

## Project structure

```text
flash-sale-booking/
|
+-- services/
|   +-- api-gateway/
|   +-- auth-service/
|   +-- inventory-service/
|   +-- notification-service/
|   +-- order-service/
|
+-- docs/               progress notes and manual test steps
+-- dev-harness/        end-to-end test suites
+-- docker-compose.yml
+-- load-test.js
+-- queue-test.js
+-- rate-limit-normal.js
+-- rate-limiting-test.js
+-- README.md
```

Each service contains its own source code, Prisma schema/migrations where applicable, `.env.example`, `Dockerfile`, and package configuration.

---

# Running the project locally

## Prerequisites

Install:

- [Docker Desktop](https://www.docker.com/products/docker-desktop/)
- Node.js
- Git
- Stripe CLI (only required for local Stripe webhook testing)

---

## 1. Clone the repository

```bash
git clone https://github.com/Muneebkhnnn/ReserveX.git
cd ReserveX
```

---

## 2. Configure environment variables

Each service has a `.env.example` file.

Create a `.env` file from each example:

```text
services/api-gateway/.env
services/auth-service/.env
services/inventory-service/.env
services/notification-service/.env
services/order-service/.env
```

At minimum, configure the following values appropriately for your environment:

### API Gateway

```env
PORT=3000
REDIS_URL=redis://redis:6379
AUTH_SERVICE_URL=http://auth-service:4001
INVENTORY_SERVICE_URL=http://inventory-service:4002
ORDER_SERVICE_URL=http://order-service:4003
JWT_SECRET=replace-me
INTERNAL_SERVICE_SECRET=replace-me
RATE_LIMIT_TRUST_API_KEY=false
```

### Auth Service

```env
DATABASE_URL=postgresql://auth:auth@auth-db:5432/auth_db
PORT=4001
REDIS_URL=redis://redis:6379
JWT_SECRET=replace-me
INTERNAL_SERVICE_SECRET=replace-me
JWT_ACCESS_TTL_SECONDS=900
JWT_REFRESH_TTL_DAYS=7
BCRYPT_ROUNDS=10
REQUIRE_EMAIL_VERIFICATION=false
PUBLIC_BASE_URL=http://localhost:3000
PASSWORD_RESET_URL=
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=change-me-please
```

`JWT_SECRET` and `INTERNAL_SERVICE_SECRET` must also be set, with the same values, in the API Gateway `.env`.

### Inventory Service

```env
DATABASE_URL=postgresql://inventory:inventory@inventory-db:5432/inventory_db
REDIS_URL=redis://redis:6379
PORT=4002
INTERNAL_SERVICE_SECRET=replace-me
ORDER_SERVICE_URL=http://order-service:4003
CLOUDINARY_CLOUD_NAME=replace-me
CLOUDINARY_API_KEY=replace-me
CLOUDINARY_API_SECRET=replace-me
PUBLIC_CACHE_TTL_SECONDS=5
TICKET_SIGNING_SECRET=replace-with-a-long-random-string
PAYOUT_DELAY_DAYS=3
WAITLIST_CLAIM_WINDOW_MS=900000
WAITLIST_TICK_MS=5000
```

Create a free [Cloudinary](https://cloudinary.com) account and copy the three values from Dashboard -> API Keys. Uploads are signed by the service, so no upload preset is needed. Without them only the image endpoints are unavailable (`503`).

### Notification Service

```env
REDIS_URL=redis://redis:6379
PORT=4004
RESEND_API_KEY=re_replace_me
RESEND_FROM_EMAIL=onboarding@resend.dev
SIMULATE_NOTIFICATION_FAILURES=false
```

### Order Service

```env
DATABASE_URL=postgresql://order_user:order_pass@order-db:5432/order_db
REDIS_URL=redis://redis:6379
INVENTORY_SERVICE_URL=http://inventory-service:4002
AUTH_SERVICE_URL=http://auth-service:4001
PORT=4003
INTERNAL_SERVICE_SECRET=replace-me
PLATFORM_FEE_PERCENT=10
PAYOUT_MIN_CENTS=1000
PAYOUT_ENCRYPTION_KEY=replace-with-openssl-rand-hex-32
ADMIN_EMAIL=admin@example.com

STRIPE_SECRET_KEY=sk_test_replace_me
STRIPE_WEBHOOK_SECRET=whsec_replace_me
STRIPE_SUCCESS_URL=http://localhost:3000/payment-success?session_id={CHECKOUT_SESSION_ID}
STRIPE_CANCEL_URL=http://localhost:3000/payment-cancelled
EVENT_UPDATE_DEBOUNCE_MS=300000
```

Use your own secrets/credentials. Do not commit real secret values to Git.

---

## 3. Start the entire stack

From the project root:

```bash
docker compose up --build
```

Docker Compose starts:

- Redis
- Auth PostgreSQL
- Inventory PostgreSQL
- Order PostgreSQL
- Auth Service
- Inventory Service
- Order Service
- Notification Service
- API Gateway

The Prisma-backed services run `prisma migrate deploy` during container startup, so checked-in migrations are applied automatically.

---

## 4. Check service health

Inventory and order services expose health endpoints internally:

```text
http://localhost:4002/health
http://localhost:4003/health
```

The main application gateway is available at:

```text
http://localhost:3000
```

---

## 5. Local Stripe webhook testing

Install and authenticate the Stripe CLI, then run:

```bash
stripe listen --forward-to localhost:4003/webhooks/stripe
```

Stripe CLI will print a webhook signing secret such as:

```text
whsec_...
```

Put that value in the order-service `.env` as `STRIPE_WEBHOOK_SECRET` and restart the stack if needed.

---

# Testing and validation

The repository contains small scripts for validating the main reliability properties of the system.

## Concurrency test

`load-test.js` can send a large number of users against the same ticket to test the reservation critical section.

The goal is to demonstrate:

```text
Many concurrent requests
        |
        v
Same ticket
        |
        v
Only valid reservations succeed
        |
        v
No duplicate booking / overselling
```

A recent run used **1,000 concurrent requests against one ticket and produced one successful reservation with zero duplicate bookings**.

## Queue test

```bash
node queue-test.js
```

Used to exercise asynchronous queue behavior.

## Rate-limit tests

```bash
node rate-limiting-test.js
node rate-limit-normal.js
```

These scripts exercise the API Gateway's Redis-backed request limits.

---

# Important failure cases handled

ReserveX is intentionally built around failure scenarios rather than only the happy path.

### Reservation / concurrency

- Many requests attempting to reserve the same ticket
- Redis lock unavailable during a reservation attempt
- Concurrent sell/release retries
- Ticket expiry racing with `/pay`
- Reservation sweep racing with a state transition

### Payment

- Double-clicking `/pay`
- Payment deadline passing while Stripe still reports the session as open
- Duplicate Stripe webhook delivery
- Invalid Stripe webhook signature
- Unknown/already-resolved order events
- Payment and expiry/reconciliation racing each other
- Stripe payment succeeding while the normal webhook is delayed or lost
- Stripe Checkout creation failures
- Database failure after a Stripe session is created

### Images, caching and edit notifications

- Cloudinary unavailable during an upload (`502`, nothing is stored) or a delete (the row goes, the file stays behind as an orphan)
- Two uploads racing for the last image slot (the loser's file is deleted again)
- Event cancelled while an image is being uploaded
- Redis down (public pages come from Postgres), a missed cache invalidation (bounded by the TTL)
- Many edits in a row, an edit that is reverted, an event cancelled before the notice goes out
- The same change delivered twice, a crash in the middle of notifying thousands of buyers, auth-service down while the emails are prepared

### Cancellation and refunds

- Event cancelled while orders are paid, being paid, or merely reserved
- Order-service unavailable when the event is cancelled (the notice waits in inventory-service's outbox)
- Cancellation notice delivered twice, refund webhook delivered twice, refund job queued twice
- Payment completing while the event is being cancelled
- Stripe refund pending, failed, rejected as already refunded, or unavailable for a while
- Refund webhook or refund job lost (the reconciler asks Stripe)
- Auth-service unavailable when the refund emails need an address

### Background processing

- Inventory service temporarily unavailable
- BullMQ retries after transient failures
- Outbox relay restarting between queueing and marking an event published
- Notification provider failures
- Abandoned orders that never reach `/pay`

### Infrastructure

- Redis persistence for BullMQ data
- Database readiness through Docker health checks
- Automatic migration deployment during service startup

---

# Design decisions worth looking at

### Why Redis locking is not the only concurrency guarantee

Redis helps reduce contention, but correctness must not depend solely on a distributed lock. PostgreSQL row-level locking and the reservation transaction provide the final database-level guarantee.

### Why Stripe webhooks are authoritative for payment

Creating a Checkout Session is not the same thing as completing payment. The system therefore treats Stripe's signed webhook/payment state as the source of truth before transitioning an order to `PAID`.

### Why the Transactional Outbox is used

Without the outbox, a service could commit an order transition and then crash before publishing the event needed by inventory or notifications. The outbox keeps the database change and the event record in the same transaction.

### Why reconciliation exists

Queues, timers, and webhooks are not assumed to be perfect. Reconciliation provides an independent recovery mechanism that can inspect the durable order state and Stripe state and repair a missed transition.

---

# Known portfolio simplifications

This is a portfolio project, so some production concerns are intentionally simplified:

- Prices are in US dollars (cents); the currency is not configurable per event yet.
- Authentication uses HS256 JWTs signed with one shared secret (the gateway verifies, auth-service signs). A production setup would use asymmetric keys. A user's role is read from the token, so a role change (e.g. organizer approval) shows up after the next token refresh (at most 15 minutes).
- Each event has one price for all tickets. `Event.price` lives in inventory-service; `Order.unitPriceCents` / `amountCents` snapshot it when the tickets are reserved, so later price edits only affect new orders.
- Under heavy contention close to sell-out, an all-or-nothing multi-ticket reservation can be refused ("only N left") while another buyer's rows are briefly locked. Safety (no oversell, no partial orders) is never affected; the buyer can retry.
- Under a flood the inventory service sheds load (`503` + retry) once too many reservations are in flight, as before.
- The outbox relay uses polling and stable BullMQ job IDs, providing at-least-once delivery with idempotent downstream handling.
- Event cancellation refunds in full only: no partial refunds, and no refund policy (fees, cut-off times). Stripe can only refund card payments for 180 days, after which the refund fails and shows up as `failing` for manual handling. Refunds return money to the buyer from the platform's Stripe account; the Stripe processing fee is not recovered.
- A buyer whose payment completes in the same few seconds the event is cancelled can receive the "tickets confirmed" email followed by the "cancelled, refund started" one.
- Images pass through inventory-service on their way to Cloudinary (simple and validated server-side, at the price of the 5 MB request); a direct-to-Cloudinary signed upload would avoid that. Images are not scanned for content, and orphaned files left behind by a failed delete are not cleaned up automatically (the public id is logged).
- The public catalogue cache is invalidated by any host change, not per event, and shows ticket availability up to one TTL late (see "Caching of the public catalogue").
- Buyers are only told about changes of date, end time and venue, in UTC, and are not offered a refund because of them (the organizer can still cancel the event to refund everyone). The merge window is in-process timing on each order-service instance's tick, not a precise timer.
- Check-in has no time window (an organizer can scan before the doors open), no undo, no offline mode, and no separate scanner role (door staff use the organizer's account).
- Promo codes have no price preview before booking, and their code and discount cannot be edited (switch off and create another).
- The waitlist email has no claim link (the frontend has no claim page to link to), waiting users are not told when an event is cancelled, and the queue check is not atomic with booking: a ticket freed in that instant can go to a newcomer (never oversold).
- Payouts are sent and recorded by hand; nothing verifies the transaction id. Stripe's processing and dispute fees are not charged to the organizer (only the platform fee covers them), a dashboard refund that later fails is not reversed, and an organizer who owes money and sells nothing more has to be chased by hand. Sales statistics include dashboard refunds but not open disputes.
- There is no inventory read replica or separate payment service.

---

# Author

**Muneeb Khan**

- GitHub: https://github.com/Muneebkhnnn
- LinkedIn: https://www.linkedin.com/in/muneeb-khan-1281b31bb/
- Portfolio: https://muneebkhan.me/
