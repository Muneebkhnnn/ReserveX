import { prisma } from "./db.js";
import { HttpError } from "./http.js";
import { estimateCapacity } from "./capacity.js";
import { checkInvariants } from "./eventSchemas.js";
import { invalidateEventCache } from "./cache.js";
import { deleteImage } from "./cloudinary.js";
import { endOf, payoutDelayDays, payoutsOpen } from "./payoutWindow.js";

const TX_OPTIONS = { timeout: 30_000, maxWait: 5_000 };
const TICKET_INSERT_CHUNK = 1000;

const toFields = (e) => ({
  title: e.name,
  description: e.description,
  category: e.category,
  startsAt: e.startsAt,
  endsAt: e.endsAt,
  venueName: e.venueName,
  venueAddress: e.venueAddress,
  city: e.city,
  price: e.price,
  totalTickets: e.totalTickets,
  maxPerCustomer: e.maxPerCustomer,
  venueAreaM2: e.venueAreaM2,
  venueArrangement: e.venueArrangement,
  verifiedMaxOccupancy: e.verifiedMaxOccupancy,
});

const toRow = ({ title, ...rest }) => (title === undefined ? rest : { name: title, ...rest });

function validate(fields, opts) {
  const issues = checkInvariants(fields, opts);
  if (issues.length) throw new HttpError(400, "Validation failed", { details: issues });
}

// Locks the event row for the rest of the transaction, so two host actions on the same event
// (edit + publish, pause + cancel, ...) run one after the other. Reservations do not lock this
// row, so the booking hot path is not slowed down by it. A missing event and someone else's
// event both give 404, so ids cannot be probed.
export async function lockEvent(tx, id, organizerId) {
  const rows = await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${id} AND "organizerId" = ${organizerId} FOR UPDATE`;
  if (rows.length === 0) throw new HttpError(404, "Event not found");
  return tx.event.findUnique({ where: { id } });
}

// General admission: one row per ticket, labelled GA-0001, GA-0002, ... Rows are what the booking
// flow locks (FOR UPDATE SKIP LOCKED), so the existing concurrency design is unchanged.
async function createTickets(tx, eventId, count) {
  const [{ maxLabel }] = await tx.$queryRaw`
    SELECT COALESCE(MAX(CAST(SUBSTRING("seatLabel" FROM 4) AS INTEGER)), 0) AS "maxLabel"
    FROM "Ticket" WHERE "eventId" = ${eventId} AND "seatLabel" ~ '^GA-[0-9]+$'`;

  let n = Number(maxLabel);
  for (let created = 0; created < count; created += TICKET_INSERT_CHUNK) {
    const size = Math.min(TICKET_INSERT_CHUNK, count - created);
    const data = Array.from({ length: size }, () => ({ eventId, seatLabel: `GA-${String(++n).padStart(4, "0")}` }));
    await tx.ticket.createMany({ data });
  }
}

// Changing the total of a live event never touches tickets that are sold or held.
async function resizeInventory(tx, event, newTotal) {
  const current = await tx.ticket.count({ where: { eventId: event.id } });

  if (newTotal > current) {
    await createTickets(tx, event.id, newTotal - current);
    return;
  }
  if (newTotal === current) return;

  const held = await tx.ticket.count({ where: { eventId: event.id, status: { in: ["RESERVED", "SOLD"] } } });
  if (newTotal < held) {
    throw new HttpError(409, `${held} tickets are already sold or reserved, so the total cannot go below ${held}`, {
      minimumTotal: held,
    });
  }

  const toRemove = current - newTotal;
  // Highest-numbered AVAILABLE tickets go first. SKIP LOCKED leaves out any ticket a customer is
  // reserving at this very moment; if that means we cannot remove enough, everything rolls back.
  const removed = await tx.$executeRaw`
    DELETE FROM "Ticket" WHERE id IN (
      SELECT id FROM "Ticket"
      WHERE "eventId" = ${event.id} AND status = 'AVAILABLE' AND "seatLabel" ~ '^GA-[0-9]+$'
      ORDER BY CAST(SUBSTRING("seatLabel" FROM 4) AS INTEGER) DESC
      LIMIT ${toRemove}::int
      FOR UPDATE SKIP LOCKED
    )`;
  if (removed !== toRemove) {
    throw new HttpError(409, "Some tickets are being reserved right now. Try again in a moment.");
  }
}

export async function ticketCounts(eventIds) {
  const result = new Map(eventIds.map((id) => [id, { total: 0, available: 0, reserved: 0, sold: 0 }]));
  if (eventIds.length === 0) return result;

  const rows = await prisma.ticket.groupBy({
    by: ["eventId", "status"],
    where: { eventId: { in: eventIds } },
    _count: { _all: true },
  });
  for (const row of rows) {
    const c = result.get(row.eventId);
    c[row.status.toLowerCase()] = row._count._all;
    c.total += row._count._all;
  }
  return result;
}

// Advisory only: never blocks, just tells the organizer the plan looks dense for the floor area.
export function capacityWarnings(e) {
  if (!e.venueAreaM2 || !e.venueArrangement) return [];
  const { estimate } = estimateCapacity({
    areaM2: e.venueAreaM2,
    arrangement: e.venueArrangement,
    declaredMaxOccupancy: e.verifiedMaxOccupancy ?? undefined,
  });
  if (estimate && e.totalTickets > estimate.areaEstimate) {
    return [
      `Your ticket total (${e.totalTickets}) is above the advisory estimate of ${estimate.areaEstimate} for ` +
        `${e.venueAreaM2} m² ${e.venueArrangement.toLowerCase()}. Check your venue's permitted occupancy.`,
    ];
  }
  return [];
}

export async function createEvent(organizerId, data) {
  validate(data, { requireFutureStart: true });
  return prisma.event.create({ data: { ...toRow(data), organizerId, status: "DRAFT" } });
}

// What a buyer needs to hear about: when and where. (A new title, description, price or ticket total is not
// worth an email to everyone who already has tickets.)
const iso = (d) => (d ? d.toISOString() : null);
const venueLine = (e) => [e.venueName, e.venueAddress, e.city].filter(Boolean).join(", ");
export function buyerChanges(before, after) {
  const changes = {};
  if (iso(before.startsAt) !== iso(after.startsAt)) changes.startsAt = { from: iso(before.startsAt), to: iso(after.startsAt) };
  if (iso(before.endsAt) !== iso(after.endsAt)) changes.endsAt = { from: iso(before.endsAt), to: iso(after.endsAt) };
  if (venueLine(before) !== venueLine(after)) changes.venue = { from: venueLine(before), to: venueLine(after) };
  return changes;
}

// Returns { event, buyerNotification } where buyerNotification lists the fields buyers will be emailed about.
// The email itself is order-service's job (it knows who the buyers are): an outbox row written in this same
// transaction carries the change over, see eventOutbox.js and order-service/src/eventNotices.js.
export async function updateEvent(organizerId, id, patch) {
  const result = await prisma.$transaction(async (tx) => {
    const event = await lockEvent(tx, id, organizerId);
    if (event.status === "CANCELLED") throw new HttpError(409, "Cancelled events cannot be edited");

    const merged = { ...toFields(event), ...patch };
    validate(merged, { requireFutureStart: "startsAt" in patch });

    // Dates decide when sales can be paid out: an ended event keeps them, and no edit may end an event in the past.
    const datesChange = ["startsAt", "endsAt"].some((f) => f in patch && patch[f]?.getTime() !== event[f]?.getTime());
    if (event.status !== "DRAFT" && datesChange) {
      if (endOf(event) <= new Date()) {
        throw new HttpError(409, "The event has ended, so its dates can no longer be changed", { code: "EVENT_ENDED" });
      }
      if (endOf(merged) <= new Date()) {
        throw new HttpError(400, "Validation failed", { details: [{ field: "endsAt", message: "End time must be in the future" }] });
      }
    }

    if (event.status !== "DRAFT" && merged.totalTickets !== event.totalTickets) {
      await resizeInventory(tx, event, merged.totalTickets);
    }
    const updated = await tx.event.update({ where: { id }, data: toRow(patch) });

    // A draft has no buyers.
    const changes = event.status === "DRAFT" ? {} : buyerChanges(event, updated);
    if (Object.keys(changes).length > 0) {
      await tx.outboxEvent.create({
        data: {
          eventType: "event.updated",
          payload: { eventId: id, eventName: updated.name, changedAt: updated.updatedAt.toISOString(), changes },
        },
      });
    }
    return { event: updated, buyerNotification: Object.keys(changes) };
  }, TX_OPTIONS);

  await invalidateEventCache();
  return result;
}

export async function publishEvent(organizerId, id) {
  const result = await prisma.$transaction(async (tx) => {
    const event = await lockEvent(tx, id, organizerId);
    if (event.status !== "DRAFT") throw new HttpError(409, `Event is already ${event.status.toLowerCase()}`);

    validate(toFields(event), { requireFutureStart: true });
    await createTickets(tx, id, event.totalTickets);
    return tx.event.update({ where: { id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
  }, TX_OPTIONS);
  await invalidateEventCache();
  return result;
}

// Pause only stops NEW reservations. Someone who already holds tickets can still pay for them.
export async function pauseEvent(organizerId, id) {
  const result = await prisma.$transaction(async (tx) => {
    const event = await lockEvent(tx, id, organizerId);
    if (event.status !== "PUBLISHED") throw new HttpError(409, `Only a published event can be paused (it is ${event.status.toLowerCase()})`);
    return tx.event.update({ where: { id }, data: { status: "PAUSED" } });
  }, TX_OPTIONS);
  await invalidateEventCache();
  return result;
}

export async function resumeEvent(organizerId, id) {
  const result = await prisma.$transaction(async (tx) => {
    const event = await lockEvent(tx, id, organizerId);
    if (event.status !== "PAUSED") throw new HttpError(409, `Only a paused event can be resumed (it is ${event.status.toLowerCase()})`);
    if (event.startsAt <= new Date()) throw new HttpError(409, "The event has already started");
    return tx.event.update({ where: { id }, data: { status: "PUBLISHED" } });
  }, TX_OPTIONS);
  await invalidateEventCache();
  return result;
}

// Cancelling is allowed in any state except CANCELLED, with or without sales. The event stops selling at once
// (reservations and payments are refused for CANCELLED events). Everything about the orders happens in
// order-service, which cannot be called inside this transaction without risking "cancelled here, never told
// there": an outbox row is written in the same transaction instead, and eventOutbox.js delivers it (retrying
// until order-service has it). order-service then cancels unpaid orders and refunds paid ones.
export async function cancelEvent(organizerId, id) {
  const result = await prisma.$transaction(async (tx) => {
    const event = await lockEvent(tx, id, organizerId);
    if (event.status === "CANCELLED") throw new HttpError(409, "Event is already cancelled");
    if (event.status !== "DRAFT" && payoutsOpen(event)) {
      throw new HttpError(409, `The event ended more than ${payoutDelayDays()} days ago and its sales can be paid out, so it can no longer be cancelled`, {
        code: "CANCEL_WINDOW_CLOSED",
      });
    }

    const cancelledAt = new Date();
    const cancelled = await tx.event.update({ where: { id }, data: { status: "CANCELLED", cancelledAt } });

    // A draft never had tickets or orders, so there is nobody to tell.
    if (event.status !== "DRAFT") {
      await tx.outboxEvent.create({
        data: {
          eventType: "event.cancelled",
          payload: { eventId: id, eventName: event.name, cancelledAt: cancelledAt.toISOString() },
        },
      });
    }
    return cancelled;
  }, TX_OPTIONS);
  await invalidateEventCache();
  return result;
}

export async function deleteDraft(organizerId, id) {
  const images = await prisma.eventImage.findMany({ where: { eventId: id } });
  const { count } = await prisma.event.deleteMany({ where: { id, organizerId, status: "DRAFT" } });
  if (count === 0) {
    const exists = await prisma.event.findFirst({ where: { id, organizerId }, select: { status: true } });
    if (!exists) throw new HttpError(404, "Event not found");
    throw new HttpError(409, "Only draft events can be deleted. Cancel the event instead.");
  }
  // the rows went with the event (ON DELETE CASCADE); the files in Cloudinary are removed separately
  await Promise.all(images.map((i) => deleteImage(i.publicId)));
}

export async function getOwnedEvent(organizerId, id) {
  const event = await prisma.event.findFirst({ where: { id, organizerId } });
  if (!event) throw new HttpError(404, "Event not found");
  return event;
}
