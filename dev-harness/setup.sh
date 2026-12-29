#!/bin/bash
# Rebuilds the sandbox test stack in /tmp/rx3 from this repo (run infra.sh first).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
W=/tmp/rx3
rm -rf $W && mkdir -p $W
for s in auth-service inventory-service order-service api-gateway notification-service; do
  cp -r "$REPO/services/$s" "$W/$s"; rm -f "$W/$s/.env"
  (cd "$W/$s" && npm install --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null 2>&1)
done
# Prisma's engine binaries cannot be downloaded in the sandbox, so @prisma/client is replaced by a thin
# stand-in that runs the same queries on real Postgres (raw SQL goes through unchanged).
for s in auth-service inventory-service order-service; do
  (cd "$W/$s" && npm install pg --no-save --ignore-scripts --no-audit --no-fund >/dev/null 2>&1)
  rm -rf "$W/$s/node_modules/@prisma/client"; mkdir -p "$W/$s/node_modules/@prisma/client"
  cp "$HERE/shim-prisma-client.js" "$W/$s/node_modules/@prisma/client/index.js"
  echo '{"name":"@prisma/client","version":"5.22.0","type":"module","main":"index.js"}' > "$W/$s/node_modules/@prisma/client/package.json"
done
cat "$HERE/fake-stripe.js" >> "$W/order-service/src/stripe.js"          # in-memory Checkout; webhooks still use the real SDK
mkdir -p "$W/notification-service/node_modules/resend"                  # records emails instead of sending them
cp "$HERE/resend-stub.js" "$W/notification-service/node_modules/resend/index.js"
echo '{"name":"resend","version":"4.0.0","main":"index.js"}' > "$W/notification-service/node_modules/resend/package.json"
cp "$HERE/mock-auth.mjs" "$HERE/phase3.mjs" "$HERE/phase4-refunds.mjs" "$HERE/phase4-stats.mjs" "$HERE/phase4-extras.mjs" "$HERE/phase5-checkin.mjs" "$HERE/phase5-promos.mjs" "$HERE/phase5-waitlist.mjs" "$HERE/phase5-payouts.mjs" "$HERE/fake-cloudinary.mjs" "$HERE/phase6.mjs" "$HERE/reset-db.sh" "$HERE/start.sh" "$HERE/stop.sh" "$HERE/fresh.sh" "$W/"
sed -i "s#/home/claude/reserveX#$REPO#g" "$W/reset-db.sh"   # so the harness works wherever the repo is
chmod +x "$W"/*.sh
echo "stack ready in $W  (next: timeout 120 $W/fresh.sh > /tmp/fresh.out 2>&1 < /dev/null)"
