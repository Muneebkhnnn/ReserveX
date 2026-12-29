# Frontend: status and handoff

React 18 + Vite, plain JSX, hash routing. To continue in a new chat: upload the project and ask to read this file.

## Run
- Quick way: start Docker Desktop, then in the project root run `node start.mjs`. It asks for the Stripe test key and the
  Resend key, writes the env files, starts Docker, forwards Stripe webhooks (CLI from a Docker image) and starts Vite.
- Manual way: copy `fill-me.env.example` to `fill-me.env`, fill it, `node apply-env.mjs`, `docker compose up --build`,
  `stripe listen --forward-to localhost:3000/api/orders/webhooks/stripe` (put its `whsec_` in `fill-me.env`, rerun the script,
  `docker compose up -d`). Then `cd frontend && npm install && npm run dev`.
- Mock data only: set `VITE_MOCK=true` in `frontend/.env`.

## Files
`src/api.js` requests and token refresh, `src/mock.js` mock data, `src/main.jsx` routing, `src/events.jsx` list, event page,
waitlist, `src/account.jsx` orders, login, admin, `src/organizer.jsx` overview and manage page, `src/eventForm.jsx` form and
capacity estimator, `src/payouts.jsx`, `src/scanner.jsx` camera QR, `src/shared.jsx`, `src/styles.css`.
Routes: `#`, `#event/<id>`, `#orders`, `#organizer`, `#manage/<id>`, `#account`.

## Done
Everything planned: all earlier flows, plus camera QR check-in (`jsqr`), capacity estimator, organizer totals and sales chart,
promo limit editing, pagination (events, orders, organizer events, payouts, tickets), event page, password on payout
details, Stripe return messages, new design. Production build: `Dockerfile` + `nginx.conf.template` (see `docs/DEPLOY.md`).

## Verified 2026-12-28
60 checks in headless Chromium against the real service code on real Postgres and Redis (real auth-service), including
camera scanning with a fake camera showing a real ticket QR, the build behind nginx, a cross-origin build and mock mode.

## Not verified
Docker (images, Compose startup, the new `start.mjs`), real Prisma, Stripe, Resend and Cloudinary, a real phone or webcam,
browsers other than Chromium.

## Camera on a phone
Browsers allow the camera only on https or `localhost`, so `http://<laptop-ip>:5173` will not work. A laptop webcam on
localhost works. For a phone, use a deployed https URL, or a tunnel (add its host to `server.allowedHosts` in
`vite.config.js`).

## Test order
1. Register, apply to organize. 2. Log in as admin, approve. 3. Log in as organizer, create and publish (try the capacity estimator).
4. Add a promo code. Book it as a customer, pay with 4242 4242 4242 4242, show tickets.
5. Organizer > event > Check-in > Scan with camera. 6. Sales tab: chart.
7. Save payout details with a wrong then right password (5 wrong tries lock it for 15 minutes).
8. Withdraw: use an event with a short end time and at least $10 after the fee; after it ends (`PAYOUT_DELAY_DAYS=0`) withdraw.
9. As admin reject it (check the email), withdraw again, approve, mark paid. 10. Cancel an event with a paid order, check the refund.

The public event list is cached for 5 seconds. "Too many requests" clears within a minute.
