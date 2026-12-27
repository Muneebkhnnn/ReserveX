import { prisma } from "./db.js";
import { HttpError } from "./http.js";
import { waitlistHasPriority } from "./waitlist.js";

export const RESERVATION_HOLD_MS = 2 * 60 * 1000;

const TX_OPTIONS = { timeout: 10_000, maxWait: 5_000 };

class ShortOfTickets extends Error {}

function notEnough(available) {
  return available === 0
    ? new HttpError(409, "Sold out", { code: "SOLD_OUT", available: 0 })
    : new HttpError(409, `Only ${available} ticket${available === 1 ? "" : "s"} left`, {
        code: "NOT_ENOUGH_TICKETS",
        available,
      });
}

// Counts AVAILABLE tickets, stopping at `upTo` so it stays cheap even for a 10,000-ticket event.
async function availableUpTo(client, eventId, upTo) {
  const [{ n }] = await client.$queryRaw`
    SELECT COUNT(*)::int AS n FROM (
      SELECT 1 FROM "Ticket" WHERE "eventId" = ${eventId} AND status = 'AVAILABLE' LIMIT ${upTo}::int
    ) x`;
  return n;
}

// Reserves `quantity` tickets for one user, all or nothing.
//
// Concurrency: the tickets are picked with FOR UPDATE SKIP LOCKED, so two buyers racing for the
// same event grab different rows instead of waiting for each other, and a ticket can never be
// handed out twice. An advisory lock on (event, user) makes the max-per-customer check safe
// against the same user firing two requests at once; it never blocks other users.
export async function reserveTickets({ eventId, userId, quantity }) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, name: true, price: true, status: true, startsAt: true, maxPerCustomer: true },
  });

  if (!event || event.status === "DRAFT") throw new HttpError(404, "Event not found", { code: "EVENT_NOT_FOUND" });
  if (event.status === "CANCELLED") throw new HttpError(409, "This event has been cancelled", { code: "EVENT_CANCELLED" });
  if (event.status === "PAUSED") throw new HttpError(409, "Ticket sales are paused for this event", { code: "SALES_PAUSED" });
  if (event.startsAt <= new Date()) throw new HttpError(409, "Ticket sales for this event have closed", { code: "SALES_CLOSED" });
  if (quantity > event.maxPerCustomer) {
    throw new HttpError(409, `You can buy at most ${event.maxPerCustomer} tickets for this event`, {
      code: "LIMIT_EXCEEDED",
      limit: event.maxPerCustomer,
    });
  }

  // Cheap early exit: once an event is (nearly) sold out, most requests end here with one light query.
  const early = await availableUpTo(prisma, eventId, quantity);
  if (early < quantity) throw notEnough(early);
  // Only reached when tickets are free, so the sold-out path stays as cheap as before.
  if (await waitlistHasPriority(prisma, eventId)) {
    throw new HttpError(409, "These tickets are going to the waitlist. Join it to get your turn.", { code: "WAITLIST_ACTIVE" });
  }

  let rows;
  try {
    rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId}), hashtext(${userId}))`;

      const [{ held }] = await tx.$queryRaw`
        SELECT COUNT(*)::int AS held FROM "Ticket"
        WHERE "eventId" = ${eventId} AND "reservedBy" = ${userId} AND status IN ('RESERVED', 'SOLD')`;
      if (held + quantity > event.maxPerCustomer) {
        throw new HttpError(
          409,
          held === 0
            ? `You can buy at most ${event.maxPerCustomer} tickets for this event`
            : `You already hold ${held} ticket${held === 1 ? "" : "s"}; the limit is ${event.maxPerCustomer} per customer`,
          { code: "LIMIT_EXCEEDED", limit: event.maxPerCustomer, alreadyHolding: held }
        );
      }

      const reservedUntil = new Date(Date.now() + RESERVATION_HOLD_MS);
      const reserved = await tx.$queryRaw`
        UPDATE "Ticket"
        SET status = 'RESERVED',
            version = version + 1,
            "reservedBy" = ${userId},
            "reservedUntil" = ${reservedUntil},
            "paymentStatus" = 'NONE',
            "updatedAt" = NOW()
        WHERE id IN (
          SELECT id FROM "Ticket"
          WHERE "eventId" = ${eventId} AND status = 'AVAILABLE'
          LIMIT ${quantity}::int
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id, "seatLabel", "reservedUntil"`;

      // Another buyer took some of them between the early check and now: undo everything.
      if (reserved.length < quantity) throw new ShortOfTickets();
      return reserved;
    }, TX_OPTIONS);
  } catch (err) {
    if (err instanceof ShortOfTickets) throw notEnough(await availableUpTo(prisma, eventId, quantity));
    throw err;
  }

  return {
    eventId: event.id,
    eventName: event.name,
    unitPriceCents: event.price,
    quantity,
    reservedUntil: rows[0].reservedUntil,
    tickets: rows.map((r) => ({ id: r.id, seatLabel: r.seatLabel })),
  };
}

// Current state of tickets and their events, for order-service to validate a payment attempt.
export async function lookupTickets(ticketIds) {
  const tickets = await prisma.ticket.findMany({
    where: { id: { in: ticketIds } },
    select: { id: true, eventId: true, seatLabel: true, status: true, paymentStatus: true, reservedBy: true, reservedUntil: true },
  });
  const eventIds = [...new Set(tickets.map((t) => t.eventId))];
  const events = eventIds.length
    ? await prisma.event.findMany({
        where: { id: { in: eventIds } },
        select: { id: true, name: true, price: true, status: true, startsAt: true },
      })
    : [];
  return { tickets, events };
}

// All-or-nothing: every ticket must still be held by this user and not expired.
export async function markPending({ userId, ticketIds, paymentExpiresAt }) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.ticket.updateMany({
      where: { id: { in: ticketIds }, status: "RESERVED", reservedBy: userId, reservedUntil: { gt: new Date() } },
      data: { paymentStatus: "PENDING", paymentStartedAt: new Date(), paymentExpiresAt },
    });
    if (count !== ticketIds.length) {
      throw new HttpError(409, "Reservation expired. Please select the tickets again.", { code: "RESERVATION_EXPIRED" });
    }
  }, TX_OPTIONS);
}

// Idempotent: selling tickets that are already SOLD to this user is a no-op, so a redelivered
// job or webhook is safe. All-or-nothing otherwise.
export async function sellTickets({ userId, ticketIds }) {
  return prisma.$transaction(async (tx) => {
    await tx.ticket.updateMany({
      where: { id: { in: ticketIds }, status: "RESERVED", reservedBy: userId },
      data: { status: "SOLD", paymentStatus: "PAID", reservedUntil: null, paymentStartedAt: null, paymentExpiresAt: null },
    });
    const sold = await tx.ticket.count({ where: { id: { in: ticketIds }, status: "SOLD", reservedBy: userId } });
    if (sold !== ticketIds.length) {
      throw new HttpError(409, "Some tickets were not in a reserved state", { code: "NOT_RESERVED", sold });
    }
  }, TX_OPTIONS);
}

// Idempotent: tickets that are already AVAILABLE (or no longer held by this user) are left alone.
export async function releaseTickets({ userId, ticketIds }) {
  const { count } = await prisma.ticket.updateMany({
    where: { id: { in: ticketIds }, status: "RESERVED", reservedBy: userId },
    data: {
      status: "AVAILABLE",
      reservedBy: null,
      reservedUntil: null,
      paymentStatus: "NONE",
      paymentStartedAt: null,
      paymentExpiresAt: null,
    },
  });
  return count;
}
