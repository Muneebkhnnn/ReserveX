// Order state machine. Every transition is a conditional UPDATE ... WHERE status = 'PENDING' plus an
// outbox event in the SAME transaction, so a transition happens at most once no matter how many things
// race to cause it (webhook, expiry job, reconciliation, the customer cancelling).
//
//   PENDING -> PAID        order.paid       (tickets are sold, confirmation email)
//   PENDING -> FAILED      order.failed     (tickets are released, "could not complete" email)
//   PENDING -> CANCELLED   order.cancelled  (tickets are released; by the customer or because the event was cancelled)
//
// Event cancellation adds a refund flow for orders that were already paid:
//
//   PAID           -> REFUND_PENDING  order.refund_pending  (BullMQ refund job + "event cancelled, refund started" email)
//   REFUND_PENDING -> REFUNDED        order.refunded        ("refund issued" email)

import { releasePromo } from "./promos.js";

export const FAILURE_REASONS = {
  PAYMENT_EXPIRED: "PAYMENT_EXPIRED", // the payment window (or the Stripe session) ran out
  RESERVATION_EXPIRED: "RESERVATION_EXPIRED", // the hold ended before payment was started
  PAYMENT_FAILED: "PAYMENT_FAILED", // payment could not be started
};

function eventPayload(order, extra = {}) {
  return {
    orderId: order.id,
    userId: order.userId,
    eventId: order.eventId,
    eventName: order.eventName,
    ticketIds: order.ticketIds,
    quantity: order.quantity,
    amountCents: order.amountCents,
    ...extra,
  };
}

export async function transitionOrderToPaid(tx, { orderId, paymentIntentId, userEmail }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: { status: "PAID", stripePaymentIntentId: paymentIntentId ?? null, paidAt: new Date() },
  });
  if (result.count === 0) return null; // unknown order, or already resolved by someone else

  const order = await tx.order.findUnique({ where: { id: orderId } });

  // Add the order.paid event to the OutboxEvent table so the relay can publish it to
  // the notification and ticket-fulfillment queues.
  await tx.outboxEvent.create({
    data: { eventType: "order.paid", payload: eventPayload(order, { email: userEmail }) },
  });

  return order;
}

export async function transitionOrderToFailed(tx, { orderId, reason = FAILURE_REASONS.PAYMENT_EXPIRED }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: { status: "FAILED", closedReason: reason },
  });
  if (result.count === 0) return null; // unknown order, or already resolved by someone else

  const order = await tx.order.findUnique({ where: { id: orderId } });

  await releasePromo(tx, order);

  await tx.outboxEvent.create({
    data: { eventType: "order.failed", payload: eventPayload(order, { reason }) },
  });

  return order;
}

export const CANCEL_REASONS = {
  CANCELLED_BY_CUSTOMER: "CANCELLED_BY_CUSTOMER",
  EVENT_CANCELLED: "EVENT_CANCELLED", // the organizer cancelled the event
};

export async function transitionOrderToCancelled(tx, { orderId, reason = CANCEL_REASONS.CANCELLED_BY_CUSTOMER }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: { status: "CANCELLED", closedReason: reason },
  });
  if (result.count === 0) return null;

  const order = await tx.order.findUnique({ where: { id: orderId } });

  await releasePromo(tx, order);

  await tx.outboxEvent.create({
    data: { eventType: "order.cancelled", payload: eventPayload(order, { reason }) },
  });

  return order;
}

// The organizer cancelled the event: this paid order is owed a full refund. The outbox event makes the
// relay queue the Stripe refund job and tell the buyer; the job itself lives in refunds.js.
export async function transitionOrderToRefundPending(tx, { orderId, reason = CANCEL_REASONS.EVENT_CANCELLED }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PAID" },
    data: { status: "REFUND_PENDING", closedReason: reason, refundRequestedAt: new Date() },
  });
  if (result.count === 0) return null; // not paid (any more), or already moved on

  const order = await tx.order.findUnique({ where: { id: orderId } });

  await tx.outboxEvent.create({
    data: { eventType: "order.refund_pending", payload: eventPayload(order, { reason }) },
  });

  return order;
}

// Stripe confirmed the refund (refund.succeeded via the webhook, the refund job, or reconciliation).
export async function transitionOrderToRefunded(tx, { orderId, refundId = null }) {
  const data = { status: "REFUNDED", refundedAt: new Date(), refundError: null };
  if (refundId) data.stripeRefundId = refundId; // never overwrite a known id with null

  const result = await tx.order.updateMany({ where: { id: orderId, status: "REFUND_PENDING" }, data });
  if (result.count === 0) return null;

  const order = await tx.order.findUnique({ where: { id: orderId } });

  await tx.outboxEvent.create({
    data: { eventType: "order.refunded", payload: eventPayload(order, { refundId: order.stripeRefundId }) },
  });

  return order;
}
