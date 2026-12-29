#!/bin/bash
# usage: start.sh  (starts everything detached)
cd /tmp/rx3
export JWT_SECRET=testsecret-jwt INTERNAL_SERVICE_SECRET=testsecret-internal REDIS_URL=redis://localhost:6379
export TEST_DATABASE_URL_INV=postgresql://rx:rx@localhost:5432/inv_test TEST_DATABASE_URL_ORD=postgresql://rx:rx@localhost:5432/ord_test
launch() { name=$1; shift; ( cd /tmp/rx3/$name && env "$@" setsid nohup node ${ENTRY:-src/index.js} > /tmp/rx3/$name.log 2>&1 < /dev/null & ); }
( cd /tmp/rx3 && setsid nohup node fake-cloudinary.mjs > fake-cloudinary.log 2>&1 < /dev/null & )
# REAL_AUTH=1 runs the real auth-service instead of the mock (register / login / password checks)
if [ -n "$REAL_AUTH" ]; then
  launch auth-service PORT=4001 TEST_DATABASE_URL=postgresql://rx:rx@localhost:5432/auth_test ADMIN_EMAIL=admin@test.local ADMIN_PASSWORD=admin-password-1 PASSWORD_RESET_URL='http://localhost:5173/?reset={token}'
else
  ( cd /tmp/rx3 && setsid nohup node mock-auth.mjs > mock-auth.log 2>&1 < /dev/null & )
fi
launch inventory-service PORT=4002 TICKET_SIGNING_SECRET=ticket-test-secret WAITLIST_CLAIM_WINDOW_MS=8000 WAITLIST_TICK_MS=500 TEST_DATABASE_URL=$TEST_DATABASE_URL_INV RESERVE_MAX_IN_FLIGHT=500 ORDER_SERVICE_URL=http://localhost:4003 CLOUDINARY_CLOUD_NAME=demo CLOUDINARY_API_KEY=123456789 CLOUDINARY_API_SECRET=cloudinary-test-secret CLOUDINARY_API_BASE=http://localhost:4010 PUBLIC_CACHE_TTL_SECONDS=3
launch order-service PORT=4003 TEST_DATABASE_URL=$TEST_DATABASE_URL_ORD INVENTORY_SERVICE_URL=http://localhost:4002 AUTH_SERVICE_URL=http://localhost:4001 STRIPE_SECRET_KEY=sk_test_x STRIPE_WEBHOOK_SECRET=whsec_test EVENT_UPDATE_DEBOUNCE_MS=4000 ADMIN_EMAIL=admin@test.local PAYOUT_ENCRYPTION_KEY=test-payout-encryption-key-0123456789abcdef
launch notification-service PORT=4004 RESEND_API_KEY=re_test
launch api-gateway PORT=3000 AUTH_SERVICE_URL=http://localhost:4001 ORDER_SERVICE_URL=http://localhost:4003 INVENTORY_SERVICE_URL=http://localhost:4002 RATE_LIMIT_TRUST_API_KEY=false ${GATEWAY_ENV:-}
