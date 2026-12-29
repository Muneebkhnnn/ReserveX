# Phase 5 (part 1) — manual testing: QR tickets and check-in

1. Add to `services/inventory-service/.env`: `TICKET_SIGNING_SECRET=` followed by the output of `openssl rand -hex 32`.
2. `docker compose up --build` (rebuild needed: order-service has a new dependency, `qrcode`).
3. Buy tickets as `U1` and pay (card `4242 4242 4242 4242`) until the order is `PAID`.
4. `GET /api/orders/:id/tickets` as `U1`: each ticket has `code` and `qrDataUrl`. Paste a `qrDataUrl` into the browser's
   address bar to see the QR image; a phone camera should read it as the `code` text.
5. As the organizer: `POST /api/host/events/:eventId/check-in` with `{ "code": "RX1..." }` -> `200`.
6. The same request again -> `409 ALREADY_CHECKED_IN` with the time of the first scan.
7. Change one character of the code -> `400 INVALID_TICKET`. Scan it at another of your events -> `409 WRONG_EVENT`.
8. `GET /api/host/events/:eventId/check-in` -> `{ sold, checkedIn, remaining }`.
9. Cancel an event with a paid order, then scan its ticket -> `409 EVENT_CANCELLED`.

## Promo codes (part 2)

1. As the organizer: `POST /api/host/events/:eventId/promo-codes` with `{ "code": "EARLY20", "discountType": "PERCENT", "value": 20 }`.
2. As `U1`: `POST /api/orders` with `{ "eventId": "...", "quantity": 2, "promoCode": "early20" }` -> discounted `amountCents`.
3. `POST /api/orders/:id/pay`: Stripe Checkout shows the discounted price. Pay it.
4. Use the code again as `U1` -> `409 PROMO_LIMIT_REACHED`.
5. `GET /api/host/events/:eventId/promo-codes` -> `usedCount: 1`, `paidOrders: 1`, `discountGivenCents`.
6. Create a code with `"maxUses": 1`, book with it and cancel the order: another user can then use it.
7. `PATCH .../promo-codes/:promoId` with `{ "active": false }` -> booking with it answers `409 PROMO_INVALID`.

## Waitlist (part 3)

Set `WAITLIST_CLAIM_WINDOW_MS=120000` in `services/inventory-service/.env` to see expiry quickly.

1. Publish an event with 1 ticket (`maxPerCustomer: 1`). Book it as `U1`.
2. As `U2`: `POST /api/waitlist/:eventId` `{ "quantity": 1 }` -> `201`, position 1.
3. Cancel `U1`'s order. Within ~5 s `GET /api/waitlist/:eventId` as `U2` shows `OFFERED` and an email arrives.
4. `POST /api/orders` as `U3` -> `409 SOLD_OUT`.
5. `POST /api/orders` as `U2` with `{ "eventId": "...", "fromWaitlist": true }` -> `201`; pay as usual.
6. Repeat, but let the window pass: the entry becomes `EXPIRED` and the ticket is bookable or offered to the next person.

## Organizer payouts (part 4)

Set `PAYOUT_DELAY_DAYS=0` in `services/inventory-service/.env` to skip the wait (test setups only), and
`PAYOUT_ENCRYPTION_KEY` / `ADMIN_EMAIL` in `services/order-service/.env`.

1. Publish an event that starts in a few minutes, buy and pay $20 of tickets, wait until it has ended.
2. As the organizer: `PUT /api/payouts/method` `{ "type": "UPI", "upiId": "you@bank" }`, then `GET /api/payouts/balance` -> `availableCents: 1800`.
3. `POST /api/payouts` -> `201 REQUESTED`; the admin address gets an email without payout details. Again -> `409 BELOW_MINIMUM`.
4. As the admin: `GET /api/admin/payouts/:id`, `POST .../approve`, send the money, `POST .../paid`
   `{ "transactionRef": "UTR123456", "paidInrPaise": 150000 }`. The organizer gets an email.
5. `POST /api/host/events/:id/cancel` -> `409 CANCEL_WINDOW_CLOSED`.

## Dashboard refunds and chargebacks (part 5)

Run `stripe listen` (see the README) so the events arrive.

1. Buy and pay a ticket, keep its code from `GET /api/orders/:id/tickets`.
2. Refund the payment in full in the Stripe dashboard -> the order is `REFUNDED`; scanning the code gives `409 TICKET_VOIDED`.
3. Buy another with the test card `4000000000000259` (creates a dispute) -> the ticket is voided and leaves the balance.
4. Submit `winning_evidence` as the dispute evidence text in the dashboard -> the dispute is won and the ticket works again.
