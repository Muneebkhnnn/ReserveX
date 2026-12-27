# Phase 2 — manual test checklist (events and inventory)

```bash
docker compose up --build        # applies the new inventory migration
```

Existing events keep selling: the migration marks them `PUBLISHED`, starting one year from now, owned by `legacy` (so no organizer can edit them).

You need an organizer token: register, apply (`POST /api/auth/organizer/apply`), approve as admin, then log in again (see phase 1).

```bash
ORG=<organizer accessToken>
H='content-type: application/json'
```

## Capacity estimate

```bash
curl -s -X POST localhost:3000/api/host/capacity-estimate -H "authorization: Bearer $ORG" -H "$H" \
  -d '{"areaM2":1000,"arrangement":"STANDING","declaredMaxOccupancy":500}'
# -> areaEstimate 1428, recommendedMaxTickets 500, limitedBy "declared_occupancy"
```

## Create, publish, inspect

```bash
curl -s -X POST localhost:3000/api/host/events -H "authorization: Bearer $ORG" -H "$H" -d '{
  "title":"Neon Nights","description":"Club night","category":"CLUB",
  "startsAt":"2027-03-14T19:30:00+05:30","endsAt":"2027-03-15T01:00:00+05:30",
  "venueName":"Warehouse 9","venueAddress":"12 Dock Rd","city":"Pune",
  "price":2500,"totalTickets":50,"maxPerCustomer":4}'
# -> status DRAFT, tickets.total 0

EVENT=<event.id>
curl -s -X POST localhost:3000/api/host/events/$EVENT/publish -H "authorization: Bearer $ORG"
curl -s "localhost:3000/api/host/events/$EVENT/tickets?status=AVAILABLE&limit=5" -H "authorization: Bearer $ORG"
curl -s localhost:3000/api/inventory/events            # public catalogue
curl -s localhost:3000/api/inventory/events/$EVENT     # public detail
```

## Book one of the tickets (current flow, one ticket per order)

Quantity-based booking comes in phase 3. Until then pick a ticket id from the organizer ticket list:

```bash
curl -s -X POST localhost:3000/api/orders -H "authorization: Bearer $USER_TOKEN" -H "$H" -d '{"ticketId":"<ticket id>"}'
```

## Manage

```bash
curl -s -X PATCH localhost:3000/api/host/events/$EVENT -H "authorization: Bearer $ORG" -H "$H" -d '{"totalTickets":70,"price":3000}'
curl -s -X POST  localhost:3000/api/host/events/$EVENT/pause  -H "authorization: Bearer $ORG"   # reserving now returns 409
curl -s -X POST  localhost:3000/api/host/events/$EVENT/resume -H "authorization: Bearer $ORG"
curl -s -X POST  localhost:3000/api/host/events/$EVENT/cancel -H "authorization: Bearer $ORG"    # 409 once anything is sold
```

## Things worth checking by hand

- Lowering `totalTickets` below sold + reserved returns `409` with `minimumTotal`.
- A second organizer gets `404` for your event ids.
- `load-test.js` against a ticket of a `PUBLISHED` event still gives exactly one winner.
- Pausing, cancelling or passing the start time makes `POST /tickets/:id/reserve` (send `x-internal-secret`) return `409`.
