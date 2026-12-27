// Money that goes back to a buyer outside ReserveX: a refund made in the Stripe dashboard, or a chargeback.
//
//   partial refund          -> Order.externalRefundCents (tickets stay valid: Stripe cannot say which one)
//   full refund             -> PAID -> REFUNDED, tickets voided
//   dispute opened / lost   -> Order.disputeStatus OPEN / LOST, tickets voided
//   dispute won             -> Order.disputeStatus WON, tickets valid again
//
// payouts.js leaves all of this out of the organizer's balance. Voiding happens in inventory-service through the
// outbox ("order.access_changed"), retried until it succeeds.
import { PrismaClient } from "@prisma/client";
import { callInventory } from "./internalClient.js";
import { transitionOrderToRefunded } from "./orderTransitions.js";

const prisma = new PrismaClient();

const idOf = (v) => (typeof v === "string" ? v : v?.id ?? null);
const BLOCKING = ["OPEN", "LOST"];

export const DISPUTE_WEBHOOK_TYPES = new Set(["charge.dispute.created", "charge.dispute.closed"]);
export const isDisputed = (order) => BLOCKING.includes(order.disputeStatus);

async function orderFor(tx, stripeObject) {
  const pi = idOf(stripeObject.payment_intent);
  return pi ? tx.order.findFirst({ where: { stripePaymentIntentId: pi } }) : null;
}

const accessChanged = (tx, orderId) =>
  tx.outboxEvent.create({ data: { eventType: "order.access_changed", payload: { orderId } } });

// charge.refunded, for an order we were not refunding ourselves. amount_refunded is the total so far.
export async function applyExternalRefund(tx, charge) {
  const order = await orderFor(tx, charge);
  if (!order || order.status !== "PAID") return null;

  if (charge.refunded === true) {
    const { count } = await tx.order.updateMany({
      where: { id: order.id, status: "PAID" },
      data: { status: "REFUND_PENDING", externalRefundCents: order.amountCents ?? 0, refundRequestedAt: new Date() },
    });
    if (count === 0) return null;
    await accessChanged(tx, order.id);
    return transitionOrderToRefunded(tx, { orderId: order.id }); // same transaction; emails the buyer
  }

  const cents = Math.min(charge.amount_refunded ?? 0, order.amountCents ?? 0);
  // only ever upwards, so an older event that arrives late changes nothing
  await tx.order.updateMany({ where: { id: order.id, externalRefundCents: { lt: cents } }, data: { externalRefundCents: cents } });
  return null;
}

export async function applyDisputeWebhook(tx, type, dispute) {
  const order = await orderFor(tx, dispute);
  if (!order) return null;

  if (type === "charge.dispute.closed") {
    // "won" and "warning_closed" (an inquiry that never became a chargeback) give the ticket back
    const disputeStatus = dispute.status === "lost" ? "LOST" : "WON";
    await tx.order.updateMany({ where: { id: order.id }, data: { disputeId: dispute.id, disputeStatus } });
  } else {
    // a "created" that arrives after its own "closed" must not reopen it
    const { count } = await tx.order.updateMany({
      where: { id: order.id, OR: [{ disputeId: null }, { disputeId: { not: dispute.id }, disputeStatus: "WON" }] },
      data: { disputeId: dispute.id, disputeStatus: "OPEN" },
    });
    if (count === 0) return null;
  }
  await accessChanged(tx, order.id);
  return order;
}

// Sends the order's current state, not the change that queued it, so the order of delivery does not matter.
export async function syncTicketAccess(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) return;
  // callInventory has a timeout, so a hung inventory-service cannot stall the outbox relay
  const res = await callInventory("/bookings/void", {
    userId: order.userId,
    ticketIds: order.ticketIds,
    voided: order.status === "REFUNDED" || isDisputed(order),
  });
  if (!res.ok) throw new Error(`inventory-service /bookings/void failed: ${res.status}`);
}
