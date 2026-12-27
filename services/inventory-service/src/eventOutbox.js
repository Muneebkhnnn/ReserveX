// Delivers outbox rows to order-service. Polling + retry with backoff; a row is only marked published after
// order-service answered 2xx, so a crash or an order-service outage delays the refunds but never loses them.
// With several inventory-service instances two of them may deliver the same row: the endpoint is idempotent.
import { prisma } from "./db.js";
import { postEventCancelled, postEventUpdated, postWaitlistOffered } from "./orderClient.js";

const POLL_INTERVAL_MS = 1000;

async function deliver(event) {
  if (event.eventType === "event.cancelled") return postEventCancelled(event.payload);
  // the outbox row id doubles as the update id, so order-service can ignore a delivery it has already seen
  if (event.eventType === "event.updated") return postEventUpdated({ ...event.payload, updateId: event.id });
  if (event.eventType === "waitlist.offered") return postWaitlistOffered({ ...event.payload, offerId: event.id });
  console.warn(`event outbox: unknown event type ${event.eventType}, marking as published`);
}

async function relayOnce() {
  const due = await prisma.outboxEvent.findMany({
    where: { publishedAt: null, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
    orderBy: { createdAt: "asc" },
    take: 20,
  });

  for (const event of due) {
    try {
      await deliver(event);
      await prisma.outboxEvent.update({ where: { id: event.id }, data: { publishedAt: new Date(), lastError: null } });
    } catch (err) {
      const delayMs = Math.min(60_000, 1000 * 2 ** event.attempts);
      console.warn(`event outbox: ${event.eventType} ${event.id} not delivered (${err.message}), retry in ${delayMs / 1000}s`);
      await prisma.outboxEvent
        .update({
          where: { id: event.id },
          data: { attempts: event.attempts + 1, nextAttemptAt: new Date(Date.now() + delayMs), lastError: String(err.message).slice(0, 300) },
        })
        .catch(() => {});
    }
  }
}

export function startEventOutbox() {
  setInterval(() => relayOnce().catch((err) => console.error("event outbox error:", err)), POLL_INTERVAL_MS);
  console.log("event outbox relay started");
}
