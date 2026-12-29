# Phase 4 (part 1) — manual testing: event cancellation and refunds

Prerequisites: `docker compose up --build`, an organizer token (`ORG`), customer tokens (`U1`, `U2`), the Stripe CLI
forwarding webhooks with the refund events included (the default for `stripe listen`):

```bash
stripe listen --forward-to localhost:3000/api/orders/webhooks/stripe
```

Use Stripe's test card `4242 4242 4242 4242` for the payments below.

## 1. Cancel an event that has sales

1. As the organizer, create and publish an event (price 2000, 20 tickets), see `docs/phase-2-testing.md`.
2. As `U1`: `POST /api/orders {eventId, quantity: 2}`, `POST /api/orders/:id/pay`, pay in Checkout. Wait for `PAID`.
3. As `U2`: `POST /api/orders {eventId, quantity: 1}` and do **not** pay.
4. As the organizer: `POST /api/host/events/:id/cancel`. Expected: `200`, `status: CANCELLED`.
5. Within a few seconds:
   - `GET /api/orders/:id` as `U1`: `REFUND_PENDING` and then `REFUNDED`, `closedReason: EVENT_CANCELLED`, `refundedAt` set.
     In the Stripe dashboard (test mode) the payment shows a full refund of `$40.00`.
   - As `U2`: the order is `CANCELLED` with `closedReason: EVENT_CANCELLED`; the ticket is available again in the event's counts.
   - `U1` gets two emails ("... has been cancelled: your refund is on the way", "Your refund for ... has been issued"),
     `U2` gets "... has been cancelled" saying nothing was charged. (Resend's sandbox sender only reaches your own address.)
6. `GET /api/host/events/:id/refunds`: `refunds.refunded: 1`, `refundedAmountCents: 4000`, `complete: true`.
7. `POST /api/orders {eventId...}` now answers `409 EVENT_CANCELLED`; the cancel endpoint answers `409` the second time.

## 2. Things that should be harmless

- Replaying a webhook from the Stripe dashboard ("Resend"): `{"received":true,"duplicate":true}`, nothing changes.
- Cancelling an event that has no sales, or a draft: works and refunds nothing.
- Another organizer cancelling your event: `404`.

## 3. Failure paths (optional, need a bit of fiddling)

- **order-service down:** `docker compose stop order-service`, cancel an event with a paid order, `docker compose start order-service`.
  The event is cancelled immediately; the refund starts once order-service is back (`SELECT * FROM "OutboxEvent"` in the
  inventory database shows the row with `attempts` going up until it is delivered).
- **Stripe refund fails:** refund the payment by hand in the dashboard first, then cancel the event: the refund job gets
  `charge_already_refunded` and the order still ends `REFUNDED`.
- **Order that needs a human:** in the order database, orders with `status = 'REFUND_PENDING' AND "refundError" IS NOT NULL`.
  After fixing the cause: `UPDATE "Order" SET "refundAttempts" = 0 WHERE id = '...';` and the reconciler retries it within ~10 minutes.

## Automated

`dev-harness/phase4-refunds.mjs` (73 checks) covers all of the above plus: pending / failed / already-refunded Stripe
refunds, `charge.refunded`, a refund finished without a webhook, a payment completing during the cancellation, an order
created after it, auth-service down, order-service down, idempotency of every step. See `dev-harness/README.md`.

---

# Phase 4 (part 2) — manual testing: host statistics

With the organizer token `ORG` and an event that has a few paid orders (see `docs/phase-3-testing.md`):

```bash
curl -s -H "Authorization: Bearer $ORG" "localhost:3000/api/host/events/$EVENT/stats" | jq
curl -s -H "Authorization: Bearer $ORG" "localhost:3000/api/host/events/$EVENT/stats?bucket=hour&from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z" | jq .series
curl -s -H "Authorization: Bearer $ORG" "localhost:3000/api/host/stats" | jq .totals
```

Expected: `sales.grossRevenueCents` = sum of the paid orders, `tickets.sold` matches the tickets in them, `series.points`
adds up to the gross revenue (days without sales are zero rows), `funnel.conversionRate` = paid / (paid + failed +
cancelled by customers). After cancelling the event: gross unchanged, `refundedCents` equals it, `netRevenueCents` is 0.
`bucket=hour` over more than 500 hours answers `400 RANGE_TOO_LARGE`. Another organizer gets `404`, a customer `403`.

Automated: `dev-harness/phase4-stats.mjs` (44 checks; it back-dates `paidAt` to get a deterministic series).

---

# Phase 4 (part 3) — manual testing: images, caching, edit emails

## Images (needs real Cloudinary credentials in the inventory-service `.env`)

```bash
curl -s -X POST "localhost:3000/api/host/events/$EVENT/images" \
  -H "Authorization: Bearer $ORG" -H "Content-Type: image/jpeg" --data-binary @cover.jpg | jq
curl -s "localhost:3000/api/inventory/events/$EVENT" | jq '.event.coverImage'
```

Expected: `201` with `url`, `cardUrl`, `thumbUrl` (open them in a browser; the card one is 800x450, cropped). The file appears in
Cloudinary's Media Library under `reservex/events/<event id>/`. A text file named `.jpg` -> `415`; a 7th image -> `409`;
`PUT /images/order` changes the cover; `DELETE` removes the file from the Media Library. Without credentials: `503`.

## Cache

```bash
curl -si "localhost:3000/api/inventory/events" | grep -i x-cache     # MISS
curl -si "localhost:3000/api/inventory/events" | grep -i x-cache     # HIT
```

Edit or pause an event as the organizer and request the list again: `MISS` with the change visible. Buy a ticket and
reload the event page: the `available` count catches up within `PUBLIC_CACHE_TTL_SECONDS`. Stop Redis (`docker compose stop redis`):
the pages keep working (`X-Cache: BYPASS`).

## Edit emails

1. Two customers buy tickets for a published event (pay in Stripe Checkout).
2. As the organizer change the start time and the venue: `PATCH /api/host/events/:id {"startsAt": "...", "venueName": "..."}` ->
   the response contains `buyerNotification: { fields: ["startsAt", "venue"] }`. Change the venue once more.
3. For testing set `EVENT_UPDATE_DEBOUNCE_MS=10000` in the order-service `.env`; after about 15 seconds each buyer gets ONE email
   with the old and the new values (the venue from before your first edit to the latest one).
4. Changing only the description, title or price sends nothing. Changing a time and changing it back sends nothing.

Automated: `dev-harness/phase4-extras.mjs` (69 checks).
