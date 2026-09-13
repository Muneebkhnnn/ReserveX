import { PrismaClient } from "@prisma/client";
import { notificationQueue } from "./queue.js";
import { ticketFulfillmentQueue } from "./ticketFulfillmentQueue.js";

const prisma = new PrismaClient();
const POLL_INTERVAL_MS = 1000;

function ticketFulfillmentJobFor(event) {
  if (event.eventType === "order.paid") return "sell";
  if (event.eventType === "order.failed") return "release";
  return null;
}

async function relayOnce() {
  const events = await prisma.outboxEvent.findMany({
    where: { publishedAt: null },
    orderBy: { createdAt: "asc" },
    take: 50,
  });

  for (const event of events) {

    // if order.created or failed just logs that if order.paid then sends the mail 
    await notificationQueue.add(event.eventType, event.payload, {
      jobId: `${event.id}-notify`,
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
    });

    const fulfillmentJob = ticketFulfillmentJobFor(event);
    if (fulfillmentJob) {
      const { ticketId, userId } = event.payload;
      await ticketFulfillmentQueue.add(
        fulfillmentJob,
        { ticketId, userId },
        {
          jobId: `${event.id}-${fulfillmentJob}`,
          attempts: 5,
          backoff: { type: "exponential", delay: 2000 },
        }
      );
    }

    await prisma.outboxEvent.update({
      where: { id: event.id },
      data: { publishedAt: new Date() },
    });
  }
}

export function startOutboxRelay() {
  setInterval(() => {
    relayOnce().catch((err) => console.error("outbox relay error:", err));
  }, POLL_INTERVAL_MS);
  console.log("outbox relay started");
}
