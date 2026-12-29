// The text inside a ticket's QR code:  RX1.<ticketId>.<HMAC-SHA256, base64url>
//
// The signature covers the ticket, its event and its holder, all read from the database at scan time, so a code
// cannot be forged or edited, carries no personal data, and stops working if the ticket ever changes hands.
// Codes are derived on demand and never stored. Changing TICKET_SIGNING_SECRET invalidates every code already
// handed out (buyers get a fresh one by opening their tickets again).
import crypto from "crypto";
import { HttpError } from "./http.js";

const FORMAT = /^RX1\.([^.]{1,64})\.([A-Za-z0-9_-]{43})$/;

function secret() {
  const value = process.env.TICKET_SIGNING_SECRET;
  // Fail closed: without a secret no code is issued and none is accepted.
  if (!value) throw new HttpError(503, "Ticketing is not configured", { code: "TICKETING_NOT_CONFIGURED" });
  return value;
}

const sign = (ticket) =>
  crypto
    .createHmac("sha256", secret())
    .update(JSON.stringify(["rx-ticket-v1", ticket.id, ticket.eventId, ticket.reservedBy]))
    .digest("base64url");

export const ticketCode = (ticket) => `RX1.${ticket.id}.${sign(ticket)}`;

export function parseTicketCode(code) {
  secret();
  const match = FORMAT.exec(code);
  return match ? { ticketId: match[1], signature: match[2] } : null;
}

export function signatureMatches(ticket, signature) {
  const expected = Buffer.from(sign(ticket));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
