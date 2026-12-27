import { prisma } from "./db.js";
import { HttpError } from "./http.js";
import { parseTicketCode, signatureMatches, ticketCode } from "./ticketCode.js";

const cancelled = () => new HttpError(409, "This event has been cancelled", { code: "EVENT_CANCELLED" });
const voided = () => new HttpError(409, "This ticket was refunded or its payment is disputed", { code: "TICKET_VOIDED" });
const invalid = () => new HttpError(400, "This is not a valid ticket", { code: "INVALID_TICKET" });

// All or nothing: every ticket must be SOLD to this user. Right after payment they can still be RESERVED for a
// moment (selling happens through a queue), which the buyer sees as "try again".
export async function issueTicketCodes({ userId, ticketIds }) {
  const tickets = await prisma.ticket.findMany({
    where: { id: { in: ticketIds }, status: "SOLD", reservedBy: userId },
    orderBy: [{ seatLabel: "asc" }],
  });
  if (tickets.length !== ticketIds.length) {
    throw new HttpError(409, "Your tickets are still being finalized. Please try again in a moment.", { code: "TICKETS_NOT_READY" });
  }

  if (tickets.some((t) => t.voidedAt)) throw voided();

  const event = await prisma.event.findUnique({ where: { id: tickets[0].eventId } });
  if (event.status === "CANCELLED") throw cancelled();

  return {
    event: {
      id: event.id,
      title: event.name,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      venue: { name: event.venueName, address: event.venueAddress, city: event.city },
    },
    tickets: tickets.map((t) => ({ id: t.id, seatLabel: t.seatLabel, checkedInAt: t.checkedInAt, code: ticketCode(t) })),
  };
}

// Idempotent. Not tied to SOLD: the queued "sell" may not have run yet when a void arrives.
export async function setVoided({ userId, ticketIds, voided: on }) {
  const { count } = await prisma.ticket.updateMany({
    where: { id: { in: ticketIds }, reservedBy: userId },
    data: { voidedAt: on ? new Date() : null },
  });
  return count;
}

// `event` must already be checked to belong to the scanning organizer.
export async function checkIn({ event, code, scannedBy }) {
  const parsed = parseTicketCode(code);
  if (!parsed) throw invalid();

  const ticket = await prisma.ticket.findUnique({ where: { id: parsed.ticketId } });
  // Unknown ticket and bad signature answer the same, so ticket ids cannot be probed.
  if (!ticket || !ticket.reservedBy || !signatureMatches(ticket, parsed.signature)) throw invalid();
  if (ticket.eventId !== event.id) throw new HttpError(409, "This ticket is for a different event", { code: "WRONG_EVENT" });
  if (event.status === "CANCELLED") throw cancelled();
  if (ticket.voidedAt) throw voided();
  if (ticket.status !== "SOLD") throw new HttpError(409, "This ticket has not been paid for", { code: "NOT_SOLD" });

  // Double-scan protection: one conditional UPDATE. Of any number of simultaneous scans exactly one changes
  // the row; the others match nothing.
  const checkedInAt = new Date();
  const { count } = await prisma.ticket.updateMany({
    where: { id: ticket.id, eventId: event.id, status: "SOLD", checkedInAt: null, voidedAt: null },
    data: { checkedInAt, checkedInBy: scannedBy },
  });

  if (count === 0) {
    const current = await prisma.ticket.findUnique({ where: { id: ticket.id } });
    if (current?.voidedAt) throw voided();
    throw new HttpError(409, "This ticket has already been used", {
      code: "ALREADY_CHECKED_IN",
      seatLabel: ticket.seatLabel,
      checkedInAt: current?.checkedInAt,
    });
  }

  return { ok: true, ticket: { id: ticket.id, seatLabel: ticket.seatLabel, checkedInAt } };
}

export async function attendance(eventId) {
  const [sold, checkedIn] = await Promise.all([
    prisma.ticket.count({ where: { eventId, status: "SOLD", voidedAt: null } }),
    prisma.ticket.count({ where: { eventId, status: "SOLD", voidedAt: null, checkedInAt: { not: null } } }),
  ]);
  return { sold, checkedIn, remaining: sold - checkedIn };
}
