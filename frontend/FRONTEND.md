# Frontend: status and handoff

React 18 + Vite, plain JSX, hash routing. To continue in a new chat: upload the project and ask to read this file.

## Run
- Quick way: start Docker Desktop, then in the project root run `node start.mjs`. It asks for the Stripe test key and the
  Resend key, writes the env files, starts Docker, forwards Stripe webhooks (CLI from a Docker image) and starts Vite.
- Manual way: copy `fill-me.env.example` to `fill-me.env`, fill it, `node apply-env.mjs`, `docker compose up --build`,
  `stripe listen --forward-to localhost:4003/webhooks/stripe` (put its `whsec_` in `fill-me.env`, rerun the script,
  `docker compose up -d`). Then `cd frontend && npm install && npm run dev`.
- Mock data only: set `VITE_MOCK=true` in `frontend/.env`.

## Files
`src/api.js` requests and token refresh, `src/mock.js` mock data, `src/main.jsx` main screens,
`src/extra.jsx` waitlist, event management, admin payouts,
`src/more.jsx` search, event form, tickets / images, organizer payouts, password reset, `src/shared.jsx` helpers.

## Done
User: register, log in, password reset, resend verification, search / filter / page events, book with promo code, pay,
cancel order, QR tickets, waitlist. Organizer: apply, create, edit, delete draft, publish, pause, resume, cancel, sales,
tickets, refund and waitlist counts, check-in by typed code, percent and fixed promo codes, images, payout details
(UPI / bank / PayPal), withdraw, history. Admin: approve / reject organizers, approve / reject / mark payouts paid.

## Not done
Camera QR scanning, capacity estimator, organizer overview totals (`/host/stats`), stats chart over time, editing
limits on a promo code, pages beyond the first for orders / organizer events / payouts, a separate event page, design polish.

## Verified 2026-12-27
Clicked through in headless Chromium against the real auth, gateway, inventory, order and notification code on real
Postgres and Redis: register, organizer approve / reject, create / publish / pause / resume / edit / delete draft, promo,
image upload, booking, payment webhook, tickets, check-in, cancel order, waitlist join / offer / claim, payout details,
withdraw, admin approve / mark paid, event cancel with refunds, password reset.

Fixed: saving payout details always failed (the form sent an extra `kind` field); the "Claim your tickets" button was
hidden when an offer left other tickets free (now remembered per browser, so claiming from another browser still needs
the event to be sold out).

## Not verified
Stand-ins were used for the Prisma client, Stripe, Resend and Cloudinary, and Docker was not available. So
`docker compose up --build`, real Stripe Checkout, real emails, real image upload and `start.mjs` on a real Docker
(it was only dry-run) are still to be checked.

## Test order
1. Register, apply to organize. 2. Log in as admin, approve. 3. Log in again as organizer, create and publish.
4. Book, pay with 4242 4242 4242 4242, Refresh in My orders, show tickets. 5. Paste a code into check-in.
6. Cancel an event with a paid order and check the refund.
7. Withdraw: use another event that starts a few minutes from now and has a short end time, with a paid order
   (needs $10 after the fee). Wait until it ends (`PAYOUT_DELAY_DAYS=0`), then withdraw.
8. As admin, approve and mark paid.

The public event list is cached for 5 seconds; reload if ticket counts look old. "Too many requests" clears within a minute.
