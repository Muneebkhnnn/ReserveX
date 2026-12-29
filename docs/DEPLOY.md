# Deploying

Nothing here has been run on Docker or a cloud provider yet.

## Before either option
- Set real values: `JWT_SECRET`, `INTERNAL_SERVICE_SECRET`, `TICKET_SIGNING_SECRET`, `PAYOUT_ENCRYPTION_KEY` (never change
  after use), a strong `ADMIN_PASSWORD`, database passwords (in `docker-compose.yml` and each `DATABASE_URL`), `PAYOUT_DELAY_DAYS=3`,
  `RATE_LIMIT_GLOBAL_MAX=60` or your choice.
- Point these at your https address: `STRIPE_SUCCESS_URL=https://site/?payment=success`,
  `STRIPE_CANCEL_URL=https://site/?payment=cancelled`, `PASSWORD_RESET_URL=https://site/?reset={token}`, `PUBLIC_BASE_URL` (API address).
- Stripe webhook: `https://<api or site>/api/orders/webhooks/stripe` with `checkout.session.completed`, `checkout.session.expired`,
  `refund.created`, `refund.updated`, `refund.failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`.

## Option A: one server (simplest)
`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`

nginx serves the app and proxies `/api` on port 80 (`WEB_PORT`), so no CORS. Put TLS in front (camera needs https), and then
set `TRUST_PROXY=2` in your shell. With nginx alone it is 1.

## Option B: Cloud Run + static hosting
- Frontend: `VITE_API_BASE=https://api-url npm run build`, upload `dist/` to any static host.
- Gateway: `CORS_ORIGINS=https://site-url`, `TRUST_PROXY=1`.
- The other services must not be public: use internal ingress (the gateway then needs VPC egress).
- order-service, inventory-service and notification-service run queue workers and timers: set minimum instances 1 and
  CPU always allocated, or jobs stall between requests.
- Use managed Postgres and Redis (Memorystore), secrets in Secret Manager, and run `npx prisma migrate deploy` per service.

## Check TRUST_PROXY after deploying
Open `/api/inventory/events` from two networks (Wi-Fi and mobile data) and compare the `X-RateLimit-Remaining` header: each
should count down on its own. If they share one counter the number is too low. Never set it higher than the real number of
proxies, or clients can fake their address.
