# dev-harness — sandbox test stack (not part of the product)

Used while building the project in an environment where Docker and Prisma's engine downloads are unavailable.
It runs the real service code against real Postgres and Redis:

- `@prisma/client` is replaced by `shim-prisma-client.js` (model calls become SQL, raw SQL is passed through).
- Stripe Checkout and refunds are faked in memory (`fake-stripe.js`; refund behaviour per payment intent is switched with
  files such as `/tmp/rx3/refund-mode-<payment_intent>`, see the comments there); webhooks are signed with the real Stripe SDK.
- Emails are recorded to a file instead of sent (`resend-stub.js`); auth-service is a tiny mock (`mock-auth.mjs`).

```bash
bash dev-harness/infra.sh                       # Postgres 16 + Redis, role rx, databases auth_test / inv_test / ord_test
bash dev-harness/setup.sh                       # builds /tmp/rx3 from the repo (rerun after code changes)
timeout 120 /tmp/rx3/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null   # migrations + legacy data + start all services
cd /tmp/rx3 && timeout 250 node phase3.mjs      # 89 checks: booking, orders, payments, emails, concurrency
timeout 120 /tmp/rx3/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null   # fresh state again
cd /tmp/rx3 && node phase4-refunds.mjs          # 73 checks, about 3 minutes: event cancellation and refunds
timeout 120 /tmp/rx3/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null
cd /tmp/rx3 && node phase4-stats.mjs            # 44 checks, under a minute: host statistics
timeout 120 /tmp/rx3/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null
cd /tmp/rx3 && node phase4-extras.mjs           # 69 checks, about 1.5 minutes: images, cache, edit emails
```

`phase5-checkin.mjs` (25 checks: QR tickets, check-in, scanner rate limit) runs the same way after `fresh.sh`, as does `phase5-promos.mjs`
(33 checks: codes, limits, concurrency)
`phase5-waitlist.mjs` (35 checks) and `phase5-payouts.mjs` (62 checks: payouts, dashboard refunds, chargebacks).

`fake-cloudinary.mjs` (port 4010) stands in for Cloudinary: it verifies the API key, the cloud name, the sha1 request signature
and the image bytes like the real API, keeps assets in memory (`GET /_admin/assets`) and answers 503 while
`/tmp/rx3/cloudinary-mode` contains `down`. `start.sh` turns the public cache on with a 3-second TTL and sets the edit-notice
quiet period to 4 seconds.

`phase4-refunds.mjs` also stops and restarts mock-auth and order-service to test outages, and takes about 3 minutes because
it waits for the 20-second reconciliation loop; run it in the background (`setsid nohup node phase4-refunds.mjs > /tmp/p4.out &`) if
your tool limits a call to 5 minutes.

If suites fail with `ECONNREFUSED`, Postgres or Redis has stopped: run `infra.sh` again.

Notes: start services detached with output redirected (otherwise a tool call can hang); migrations are applied from
the repo's `prisma/migrations` folders, so each run also tests them against legacy data.
You do not need any of this when running the project normally with `docker compose up --build`.

`phase6.mjs` (21 checks: password re-check, proxy rate limit, CORS) needs the real auth-service:
`REAL_AUTH=1 timeout 120 /tmp/rx3/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null` then `cd /tmp/rx3 && node phase6.mjs`.
