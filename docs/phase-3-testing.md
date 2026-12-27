# Phase 3 — manual test checklist (booking)

```bash
docker compose up --build        # applies the inventory and order migrations
```

Existing orders are migrated (one ticket each, `ticketIds = [old ticketId]`); existing events keep selling.
You need an organizer's published event (see phase 2) and a normal user token.

```bash
USER=<user accessToken>; H='content-type: application/json'
EVENT=<published event id>
```

## Book tickets

```bash
curl -s -X POST localhost:3000/api/orders -H "authorization: Bearer $USER" -H "$H" -d "{\"eventId\":\"$EVENT\",\"quantity\":2}"
# 201 -> order PENDING, ticketIds (2), unitPriceCents, amountCents = 2 x price, reservedUntil (2 minutes)
```

Things to try: quantity above `maxPerCustomer` or more tickets than are left (`409` with a `code`), booking again
while holding tickets (the limit counts what you already hold), a paused / cancelled event, `{ "ticketId": ... }`
(now `400`).

## Pay

```bash
ORDER=<order.id>
curl -s -X POST localhost:3000/api/orders/$ORDER/pay -H "authorization: Bearer $USER"   # -> { url } (one Stripe session, quantity = tickets)
```

Pay with a Stripe test card (4242 4242 4242 4242). With `stripe listen --forward-to localhost:3000/api/orders/webhooks/stripe`
the order turns `PAID`, the tickets `SOLD`, and the confirmation email lists the event, quantity, total and ticket ids.
Backing out of Checkout lands on `/payment-cancelled?order_id=...`.

## My orders and cancelling

```bash
curl -s "localhost:3000/api/orders?status=PENDING" -H "authorization: Bearer $USER"
curl -s localhost:3000/api/orders/$ORDER -H "authorization: Bearer $USER"
curl -s -X POST localhost:3000/api/orders/$ORDER/cancel -H "authorization: Bearer $USER"   # tickets go back on sale within seconds
```

## Failure paths

- Reserve and never pay: after about 5 minutes the order becomes `FAILED` (`RESERVATION_EXPIRED`) and an email is sent.
- Start checkout and let it lapse (10 minutes): `FAILED` (`PAYMENT_EXPIRED`) and an email.
- `node load-test.js <eventId> 1` against an event with 1 ticket: exactly one order is created, everyone else gets `409`.
