# Phase 1 — manual test checklist (auth + gateway)

Rebuild so the new migration, dependencies and env are picked up:

```bash
docker compose up --build
```

The first admin is created at startup from `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `services/auth-service/.env`
(local defaults were added there — change the password).

## 1. Register, verify, log in

```bash
curl -s -X POST localhost:3000/api/auth/register -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-good-password"}'
# check the inbox (Resend sandbox only delivers to your own Resend account email) and open the link,
# or skip it: REQUIRE_EMAIL_VERIFICATION=false lets you log in anyway.

curl -s -X POST localhost:3000/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"a-good-password"}'
# -> { user, accessToken, refreshToken, tokenType, expiresIn }
```

## 2. Use the token

```bash
TOKEN=<accessToken>
curl -s localhost:3000/api/auth/me -H "authorization: Bearer $TOKEN"
curl -s -X POST localhost:3000/api/orders -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"ticketId":"ticket-1"}'
```

Expected: no token -> 401; `userId` in the body is ignored.

## 3. Refresh and reuse detection

```bash
curl -s -X POST localhost:3000/api/auth/refresh -H 'content-type: application/json' -d '{"refreshToken":"<refreshToken>"}'
# run the same call again with the OLD refresh token -> 401 TOKEN_REUSED, and the new one stops working too
```

## 4. Password reset

```bash
curl -s -X POST localhost:3000/api/auth/forgot-password -H 'content-type: application/json' -d '{"email":"you@example.com"}'
# the email contains a token (or a link if PASSWORD_RESET_URL is set)
curl -s -X POST localhost:3000/api/auth/reset-password -H 'content-type: application/json' \
  -d '{"token":"<token>","newPassword":"another-good-password"}'
```

## 5. Organizer application

```bash
curl -s -X POST localhost:3000/api/auth/organizer/apply -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"organizerName":"My Events","note":"club nights"}'

# as admin (log in with ADMIN_EMAIL / ADMIN_PASSWORD):
curl -s localhost:3000/api/auth/admin/organizer-applications -H "authorization: Bearer $ADMIN_TOKEN"
curl -s -X POST localhost:3000/api/auth/admin/organizers/<userId>/approve -H "authorization: Bearer $ADMIN_TOKEN"
```

The new role appears in tokens issued after the next login / refresh.

## 6. Scripts

`load-test.js`, `queue-test.js`, `rate-limiting-test.js` and `rate-limit-normal.js` now mint their own tokens
via `test-utils.mjs` (it reads `JWT_SECRET` from the environment or `services/auth-service/.env`).
`load-test.js` relies on `RATE_LIMIT_TRUST_API_KEY=true` in `services/api-gateway/.env` (set locally already).
