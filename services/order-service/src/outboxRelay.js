import { PrismaClient } from "@prisma/client";
import { notificationQueue } from "./queue.js";
import { ticketFulfillmentQueue } from "./ticketFulfillmentQueue.js";
import { lookupUserEmail } from "./internalClient.js";
import { enqueueRefund } from "./refunds.js";
import { syncTicketAccess } from "./externalRefunds.js";

const prisma = new PrismaClient();
const POLL_INTERVAL_MS = 1000;
const MAX_EMAIL_LOOKUP_ATTEMPTS = 15; // about 10 minutes of auth-service downtime before an email is given up on

function ticketFulfillmentJobFor(event) {
  if (event.eventType === "order.paid") return "sell";
  if (event.eventType === "order.failed" || event.eventType === "order.cancelled") return "release";
  return null;
}

// These events send the buyer an email, but their payload has no address yet.
function needsEmail(event) {
  return (
    ["order.failed", "order.refund_pending", "order.refunded", "order.event_updated", "waitlist.offered", "payout.paid", "payout.rejected"].includes(event.eventType) ||
    (event.eventType === "order.cancelled" && event.payload.reason === "EVENT_CANCELLED")
  );
}

// Leaves the event unpublished and tries again later, without holding up the events behind it.
async function postpone(event, why) {
  const delayMs = Math.min(60_000, 1000 * 2 ** event.attempts);
  await prisma.outboxEvent.update({
    where: { id: event.id },
    data: { attempts: event.attempts + 1, nextAttemptAt: new Date(Date.now() + delayMs) },
  });
  console.warn(`outbox relay: ${event.eventType} ${event.id} postponed ${Math.round(delayMs / 1000)}s (${why})`);
}

async function relayEvent(event) {
  let payload = event.payload;

  // Voiding / restoring tickets sends no email. A failure throws, and the event is retried until it works.
  if (event.eventType === "order.access_changed") {
    await syncTicketAccess(payload.orderId);
    await prisma.outboxEvent.update({ where: { id: event.id }, data: { publishedAt: new Date() } });
    return;
  }

  // 1. Work that must not wait for anything else (releasing / selling tickets, creating the refund). The job ids
  //    are stable, so repeating this step when the event is postponed below only re-adds duplicates that are ignored.
  const fulfillmentJob = ticketFulfillmentJobFor(event);
  if (fulfillmentJob) {
    // Events written before multi-ticket orders have a single ticketId.
    const ticketIds = payload.ticketIds ?? (payload.ticketId ? [payload.ticketId] : []);
    await ticketFulfillmentQueue.add(
      fulfillmentJob,
      { ticketIds, userId: payload.userId },
      {
        jobId: `${event.id}-${fulfillmentJob}`,
        attempts: 5,
        backoff: { type: "exponential", delay: 2000 },
      }
    );
  }
  if (event.eventType === "order.refund_pending") await enqueueRefund(payload.orderId);

  // 2. The email. Its address may have to be looked up; if auth-service is down, retry for a while (without
  //    holding anything else up) rather than quietly losing a refund email.
  if (needsEmail(event) && !payload.email) {
    const found = await lookupUserEmail(payload.userId);
    if (found.status === "unavailable" && event.attempts < MAX_EMAIL_LOOKUP_ATTEMPTS) {
      return postpone(event, "auth-service unavailable");
    }
    payload = { ...payload, email: found.email };
  }

  // order.created is only logged by the notification service; order.cancelled is logged too unless the
  // event was cancelled by the organizer; the others send an email.
  await notificationQueue.add(event.eventType, payload, {
    jobId: `${event.id}-notify`,
    attempts: 5,
    backoff: { type: "exponential", delay: 2000 },
  });

  await prisma.outboxEvent.update({
    where: { id: event.id },
    data: { publishedAt: new Date() },
  });
}

async function relayOnce() {
  const events = await prisma.outboxEvent.findMany({
    where: { publishedAt: null, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
    orderBy: { createdAt: "asc" },
    take: 50,
  });

  for (const event of events) {
    try {
      await relayEvent(event);
    } catch (err) {
      // Redis hiccup, ...: this event is retried with backoff and the others carry on.
      console.error(`outbox relay: ${event.eventType} ${event.id} failed:`, err.message);
      await postpone(event, err.message).catch(() => {});
    }
  }
}

export function startOutboxRelay() {
  setInterval(() => {
    relayOnce().catch((err) => console.error("outbox relay error:", err));
  }, POLL_INTERVAL_MS);
  console.log("outbox relay started");
}
