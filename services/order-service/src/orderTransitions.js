export async function transitionOrderToPaid(tx, { orderId, paymentIntentId, userEmail }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: { status: "PAID", stripePaymentIntentId: paymentIntentId ?? null },
  });
  if (result.count === 0) return null; // unknown order, or already resolved by someone else

  const order = await tx.order.findUnique({ where: { id: orderId } });

  // Add the order.paid event to the OutboxEvent table so the relay can publish it to
  // the notification and ticket-fulfillment queues.
  await tx.outboxEvent.create({
    data: {
      eventType: "order.paid",
      payload: {
        orderId: order.id,
        userId: order.userId,
        ticketId: order.ticketId,
        email: userEmail,
      },
    },
  });

  return order;
}

export async function transitionOrderToFailed(tx, { orderId }) {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "PENDING" },
    data: { status: "FAILED" },
  });
  if (result.count === 0) return null; // unknown order, or already resolved by someone else

  const order = await tx.order.findUnique({ where: { id: orderId } });

  // Add the order.failed event to the OutboxEvent table so the relay can publish it to
  // the notification and ticket-fulfillment queues and mark order as fail
  await tx.outboxEvent.create({
    data: {
      eventType: "order.failed",
      payload: { orderId: order.id, userId: order.userId, ticketId: order.ticketId },
    },
  });

  return order;
}
