// What order-service does when an organizer cancels an event (inventory-service tells us through
// POST /internal/events/cancelled, see index.js):
//
//   PAID orders     -> REFUND_PENDING   (the refund job and the buyer's email follow from the outbox event)
//   PENDING orders  -> CANCELLED        (Stripe session expired first, tickets released, nobody is charged)
//
// The cancellation is recorded in CancelledEvent and the sweep is idempotent and also runs from the
// reconciliation loop, so orders that only turn PAID or PENDING after the event was cancelled (a slow Stripe
// webhook, a reservation that raced the cancel) are caught on the next tick instead of being forgotten.
import { PrismaClient } from "@prisma/client";
import { stripe } from "./stripe.js";
import { cancelSessionExpiry } from "./sessionExpiryQueue.js";
import { transitionOrderToCancelled, transitionOrderToRefundPending, CANCEL_REASONS } from "./orderTransitions.js";

const prisma = new PrismaClient();

const BATCH = 100;
const MAX_BATCHES_PER_SWEEP = 50; // 5,000 orders per sweep; the next tick continues

export async function recordEventCancelled({ eventId, eventName, cancelledAt }) {
  await prisma.$executeRaw`
    INSERT INTO "CancelledEvent" ("eventId", "eventName", "cancelledAt")
    VALUES (${eventId}, ${eventName ?? null}, ${cancelledAt.toISOString()}::timestamp)
    ON CONFLICT ("eventId") DO NOTHING`;
}

// Orders of cancelled events in one status, keyset-paginated by id so an order that cannot be processed right
// now (Stripe unreachable) does not block the ones after it.
async function ordersOfCancelledEvents(status, afterId) {
  return prisma.$queryRaw`
    SELECT o.id FROM "Order" o
    JOIN "CancelledEvent" c ON c."eventId" = o."eventId"
    WHERE o.status = ${status}::"OrderStatus" AND o.id > ${afterId}
    ORDER BY o.id
    LIMIT ${BATCH}::int`;
}

async function cancelPendingOrder(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.status !== "PENDING") return;

  if (order.stripeCheckoutSessionId) {
    try {
      await stripe.checkout.sessions.expire(order.stripeCheckoutSessionId);
    } catch (err) {
      // The customer may be paying at this very moment. Ask Stripe before deciding.
      const recheck = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId).catch(() => null);
      if (!recheck || recheck.status === "open" || recheck.payment_status === "paid") {
        // Unknown, still open, or paid: leave it PENDING. A paid session is marked PAID by its webhook (or
        // the reconciler), and the next sweep then refunds it. Anything else is retried on the next tick.
        console.warn(`eventCancellation: order ${orderId} left PENDING for now (${err.message})`);
        return;
      }
      // already expired some other way: safe to carry on
    }
  }

  const cancelled = await prisma.$transaction((tx) =>
    transitionOrderToCancelled(tx, { orderId, reason: CANCEL_REASONS.EVENT_CANCELLED })
  );
  if (cancelled) await cancelSessionExpiry(orderId);
}

async function sweepStatus(status, handle) {
  let afterId = "";
  for (let i = 0; i < MAX_BATCHES_PER_SWEEP; i++) {
    const rows = await ordersOfCancelledEvents(status, afterId);
    if (rows.length === 0) return;
    for (const { id } of rows) {
      await handle(id).catch((err) => console.error(`eventCancellation: order ${id} (${status}):`, err.message));
    }
    afterId = rows[rows.length - 1].id;
  }
}

let sweeping = false;

export async function sweepCancelledEvents() {
  if (sweeping) return; // one sweep at a time per instance; the transitions are idempotent anyway
  sweeping = true;
  try {
    await sweepStatus("PAID", (orderId) => prisma.$transaction((tx) => transitionOrderToRefundPending(tx, { orderId })));
    await sweepStatus("PENDING", cancelPendingOrder);
  } finally {
    sweeping = false;
  }
}

// What the organizer sees under GET /api/host/events/:id/refunds.
export async function refundSummary(eventId) {
  const [cancelled] = await prisma.$queryRaw`SELECT "cancelledAt" FROM "CancelledEvent" WHERE "eventId" = ${eventId}`;
  const rows = await prisma.$queryRaw`
    SELECT status::text AS status,
           COUNT(*)::int AS orders,
           COALESCE(SUM("amountCents"), 0)::bigint AS "amountCents",
           (COUNT(*) FILTER (WHERE "refundError" IS NOT NULL))::int AS failing
    FROM "Order" WHERE "eventId" = ${eventId}
    GROUP BY status`;

  const by = Object.fromEntries(rows.map((r) => [r.status, { orders: r.orders, amountCents: Number(r.amountCents), failing: r.failing }]));
  const n = (s) => by[s]?.orders ?? 0;
  const amount = (s) => by[s]?.amountCents ?? 0;

  const summary = {
    eventId,
    ordersNotified: Boolean(cancelled), // false for a moment after cancelling, until inventory-service has delivered it
    cancelledAt: cancelled?.cancelledAt ?? null,
    ordersByStatus: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { orders: v.orders, amountCents: v.amountCents }])),
    refunds: {
      awaitingRefund: n("PAID"), // paid, not yet picked up by the cancellation sweep
      pending: n("REFUND_PENDING"),
      refunded: n("REFUNDED"),
      failing: by.REFUND_PENDING?.failing ?? 0, // REFUND_PENDING with an error: needs attention
      refundedAmountCents: amount("REFUNDED"),
      outstandingAmountCents: amount("PAID") + amount("REFUND_PENDING"),
    },
  };
  summary.complete = summary.ordersNotified && n("PAID") === 0 && n("REFUND_PENDING") === 0 && n("PENDING") === 0;
  return summary;
}
