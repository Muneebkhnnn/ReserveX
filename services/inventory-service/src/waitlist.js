// Waitlist for sold-out events. An offer is not just a message: the tickets are really held (RESERVED in the
// user's name, reservedUntil = end of the claim window), so nobody else can take them and no extra path to
// overselling exists. Claiming turns that hold into a normal 2-minute reservation and the usual order flow.
import { prisma } from "./db.js";
import { HttpError } from "./http.js";
import { RESERVATION_HOLD_MS } from "./bookingService.js";

export const CLAIM_WINDOW_MS = Number(process.env.WAITLIST_CLAIM_WINDOW_MS || 15 * 60 * 1000);
const TICK_MS = Number(process.env.WAITLIST_TICK_MS || 5000);
const TX = { timeout: 10_000, maxWait: 5_000 };
const ACTIVE = ["WAITING", "OFFERED"];

// Is someone in the queue who could be served with what is free right now? If so, newcomers must not jump it.
export async function waitlistHasPriority(client, eventId) {
  const [{ waiting }] = await client.$queryRaw`
    SELECT EXISTS (
      SELECT 1 FROM "WaitlistEntry" w
      WHERE w."eventId" = ${eventId} AND w.status = 'WAITING' AND w.quantity <= (
        SELECT COUNT(*) FROM (SELECT 1 FROM "Ticket" WHERE "eventId" = ${eventId} AND status = 'AVAILABLE' LIMIT 20) x)
    ) AS waiting`;
  return waiting;
}

const freeTickets = async (client, eventId) => {
  const [{ n }] = await client.$queryRaw`
    SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM "Ticket" WHERE "eventId" = ${eventId} AND status = 'AVAILABLE' LIMIT 20) x`;
  return n;
};

const heldBy = (client, eventId, userId) =>
  client.ticket.count({ where: { eventId, reservedBy: userId, status: { in: ["RESERVED", "SOLD"] } } });

// Frees the tickets of one offer. Matching reservedUntil = offerExpiresAt picks out exactly that hold, never a
// later reservation the same user made on the same tickets.
const releaseHold = (client, entry) =>
  client.ticket.updateMany({
    where: { id: { in: entry.ticketIds }, status: "RESERVED", reservedBy: entry.userId, paymentStatus: "NONE", reservedUntil: entry.offerExpiresAt },
    data: { status: "AVAILABLE", reservedBy: null, reservedUntil: null },
  });

async function describe(entry) {
  let position = null;
  if (entry.status === "WAITING") {
    const ahead = await prisma.waitlistEntry.count({
      where: {
        eventId: entry.eventId,
        status: "WAITING",
        OR: [{ joinedAt: { lt: entry.joinedAt } }, { joinedAt: entry.joinedAt, id: { lt: entry.id } }],
      },
    });
    position = ahead + 1;
  }
  return {
    eventId: entry.eventId,
    status: entry.status,
    quantity: entry.quantity,
    position,
    offerExpiresAt: entry.status === "OFFERED" ? entry.offerExpiresAt : null,
    joinedAt: entry.joinedAt,
  };
}

const findEntry = (eventId, userId) => prisma.waitlistEntry.findFirst({ where: { eventId, userId } });

export async function joinWaitlist({ eventId, userId, quantity }) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.status === "DRAFT") throw new HttpError(404, "Event not found", { code: "EVENT_NOT_FOUND" });
  if (event.status === "CANCELLED") throw new HttpError(409, "This event has been cancelled", { code: "EVENT_CANCELLED" });
  if (event.status === "PAUSED") throw new HttpError(409, "Ticket sales are paused for this event", { code: "SALES_PAUSED" });
  if (event.startsAt <= new Date()) throw new HttpError(409, "Ticket sales for this event have closed", { code: "SALES_CLOSED" });

  const existing = await findEntry(eventId, userId);
  if (existing && ACTIVE.includes(existing.status)) return { created: false, entry: await describe(existing) };

  const held = await heldBy(prisma, eventId, userId);
  if (held + quantity > event.maxPerCustomer || quantity > event.totalTickets) {
    throw new HttpError(409, `The limit is ${event.maxPerCustomer} tickets per customer`, { code: "LIMIT_EXCEEDED", limit: event.maxPerCustomer, alreadyHolding: held });
  }
  if ((await freeTickets(prisma, eventId)) >= quantity && !(await waitlistHasPriority(prisma, eventId))) {
    throw new HttpError(409, "Tickets are available, you can book them now", { code: "TICKETS_AVAILABLE" });
  }

  const fresh = { quantity, status: "WAITING", joinedAt: new Date(), ticketIds: [], offerExpiresAt: null };
  try {
    if (existing) await prisma.waitlistEntry.updateMany({ where: { id: existing.id, status: existing.status }, data: fresh });
    else await prisma.waitlistEntry.create({ data: { eventId, userId, ...fresh } });
  } catch (err) {
    if (err.code !== "P2002") throw err; // the same user joined twice at once
  }
  return { created: true, entry: await describe(await findEntry(eventId, userId)) };
}

export async function getWaitlistEntry({ eventId, userId }) {
  const entry = await findEntry(eventId, userId);
  if (!entry) throw new HttpError(404, "You are not on this waitlist");
  return describe(entry);
}

export async function leaveWaitlist({ eventId, userId }) {
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw`SELECT id FROM "WaitlistEntry" WHERE "eventId" = ${eventId} AND "userId" = ${userId} FOR UPDATE`;
    if (!locked.length) return;
    const entry = await tx.waitlistEntry.findUnique({ where: { id: locked[0].id } });
    if (!ACTIVE.includes(entry.status)) return;
    if (entry.status === "OFFERED") await releaseHold(tx, entry);
    await tx.waitlistEntry.update({ where: { id: entry.id }, data: { status: "LEFT" } });
  }, TX);
}

// Internal (order-service): turn an offer into an ordinary reservation. Same answer shape as reserveTickets.
export async function claimOffer({ eventId, userId }) {
  const noOffer = () => new HttpError(409, "You have no open offer for this event", { code: "NO_ACTIVE_OFFER" });
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.status === "DRAFT") throw new HttpError(404, "Event not found", { code: "EVENT_NOT_FOUND" });
  if (event.status === "CANCELLED") throw new HttpError(409, "This event has been cancelled", { code: "EVENT_CANCELLED" });
  if (event.startsAt <= new Date()) throw new HttpError(409, "Ticket sales for this event have closed", { code: "SALES_CLOSED" });

  return prisma.$transaction(async (tx) => {
    // the conditional update comes first: it locks the row, so two claims cannot both pass
    const { count } = await tx.waitlistEntry.updateMany({
      where: { eventId, userId, status: "OFFERED", offerExpiresAt: { gt: new Date() } },
      data: { status: "CLAIMED" },
    });
    if (!count) throw noOffer();
    const entry = await tx.waitlistEntry.findFirst({ where: { eventId, userId } });

    const reservedUntil = new Date(Date.now() + RESERVATION_HOLD_MS);
    const held = await tx.ticket.updateMany({
      where: { id: { in: entry.ticketIds }, status: "RESERVED", reservedBy: userId, paymentStatus: "NONE", reservedUntil: entry.offerExpiresAt },
      data: { reservedUntil },
    });
    if (held.count !== entry.quantity) throw noOffer();

    const tickets = await tx.ticket.findMany({ where: { id: { in: entry.ticketIds } }, select: { id: true, seatLabel: true } });
    return { eventId, eventName: event.name, unitPriceCents: event.price, quantity: entry.quantity, reservedUntil, tickets };
  }, TX);
}

// Internal: the order could not be created after a claim. Put the offer back if its window is still open.
export async function unclaimOffer({ eventId, userId }) {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.waitlistEntry.updateMany({
      where: { eventId, userId, status: "CLAIMED", offerExpiresAt: { gt: new Date() } },
      data: { status: "OFFERED" },
    });
    const entry = await tx.waitlistEntry.findFirst({ where: { eventId, userId } });
    if (!entry) return { restored: false };
    const where = { id: { in: entry.ticketIds }, status: "RESERVED", reservedBy: userId, paymentStatus: "NONE" };
    const data = count ? { reservedUntil: entry.offerExpiresAt } : { status: "AVAILABLE", reservedBy: null, reservedUntil: null };
    await tx.ticket.updateMany({ where, data });
    return { restored: count > 0 };
  }, TX);
}

export async function waitlistSummary(eventId) {
  const rows = await prisma.$queryRaw`
    SELECT status::text AS status, COUNT(*)::int AS people, COALESCE(SUM(quantity), 0)::int AS tickets
    FROM "WaitlistEntry" WHERE "eventId" = ${eventId} GROUP BY status`;
  return Object.fromEntries(rows.map((r) => [r.status.toLowerCase(), { people: r.people, tickets: r.tickets }]));
}

// ---- the worker ------------------------------------------------------------------------------

async function finishEntries() {
  const now = new Date().toISOString();
  const done = await prisma.$queryRaw`
    SELECT w.id, (e.status = 'CANCELLED' OR e."startsAt" <= ${now}::timestamp) AS closed
    FROM "WaitlistEntry" w JOIN "Event" e ON e.id = w."eventId"
    WHERE (w.status IN ('WAITING', 'OFFERED') AND (e.status = 'CANCELLED' OR e."startsAt" <= ${now}::timestamp))
       OR (w.status = 'OFFERED' AND w."offerExpiresAt" <= ${now}::timestamp)
    LIMIT 200`;

  for (const { id, closed } of done) {
    await prisma.$transaction(async (tx) => {
      const entry = await tx.waitlistEntry.findUnique({ where: { id } });
      // it may have been claimed, left or rejoined since the query above
      const lapsed = entry.status === "OFFERED" && entry.offerExpiresAt <= new Date();
      if (closed ? !ACTIVE.includes(entry.status) : !lapsed) return;
      const { count } = await tx.waitlistEntry.updateMany({
        where: { id, status: entry.status },
        data: { status: closed ? "CLOSED" : "EXPIRED" },
      });
      if (count && entry.status === "OFFERED") await releaseHold(tx, entry);
    }, TX);
  }
}

class Retry extends Error {}

// Serves the first person in line whose quantity fits. Returns false when there is nothing more to do.
async function offerNext(eventId) {
  try {
    return await prisma.$transaction(async (tx) => {
      // one instance at a time offers tickets of an event
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('waitlist'), hashtext(${eventId}))`;
      const event = await tx.event.findUnique({ where: { id: eventId } });
      if (event.status !== "PUBLISHED" || event.startsAt <= new Date()) return false;

      const free = await freeTickets(tx, eventId);
      if (!free) return false;
      const entry = await tx.waitlistEntry.findFirst({
        where: { eventId, status: "WAITING", quantity: { lte: free } },
        orderBy: [{ joinedAt: "asc" }, { id: "asc" }],
      });
      if (!entry) return false;
      const { userId, quantity } = entry;

      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${eventId}), hashtext(${userId}))`; // as in reserveTickets
      if ((await heldBy(tx, eventId, userId)) + quantity > event.maxPerCustomer) {
        await tx.waitlistEntry.updateMany({ where: { id: entry.id, status: "WAITING" }, data: { status: "CLOSED" } });
        return true;
      }

      const offerExpiresAt = new Date(Date.now() + CLAIM_WINDOW_MS);
      const tickets = await tx.$queryRaw`
        UPDATE "Ticket"
        SET status = 'RESERVED', version = version + 1, "reservedBy" = ${userId},
            "reservedUntil" = ${offerExpiresAt.toISOString()}::timestamp, "paymentStatus" = 'NONE',
            "updatedAt" = NOW() AT TIME ZONE 'UTC'
        WHERE id IN (
          SELECT id FROM "Ticket" WHERE "eventId" = ${eventId} AND status = 'AVAILABLE'
          LIMIT ${quantity}::int FOR UPDATE SKIP LOCKED)
        RETURNING id`;
      if (tickets.length < quantity) throw new Retry();

      const { count } = await tx.waitlistEntry.updateMany({
        where: { id: entry.id, status: "WAITING" },
        data: { status: "OFFERED", offerExpiresAt, ticketIds: tickets.map((t) => t.id) },
      });
      if (!count) throw new Retry(); // they left at this very moment

      // Email: delivered to order-service (which can look up addresses) by eventOutbox.js.
      await tx.outboxEvent.create({
        data: {
          eventType: "waitlist.offered",
          payload: { eventId, eventName: event.name, userId, quantity, expiresAt: offerExpiresAt.toISOString() },
        },
      });
      return true;
    }, TX);
  } catch (err) {
    if (err instanceof Retry) return false; // next tick
    throw err;
  }
}

async function tick() {
  await finishEntries();
  const events = await prisma.$queryRaw`
    SELECT DISTINCT w."eventId" AS id FROM "WaitlistEntry" w
    JOIN "Event" e ON e.id = w."eventId"
    WHERE w.status = 'WAITING' AND e.status = 'PUBLISHED'
      AND EXISTS (SELECT 1 FROM "Ticket" t WHERE t."eventId" = w."eventId" AND t.status = 'AVAILABLE')`;
  for (const { id } of events) {
    for (let i = 0; i < 50 && (await offerNext(id)); i++);
  }
}

export function startWaitlistWorker() {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    await tick().catch((err) => console.error("waitlist worker error:", err));
    running = false;
  }, TICK_MS);
  console.log("waitlist worker started");
}
