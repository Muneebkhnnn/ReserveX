import express from "express";
import { z } from "zod";
import { parseOr400, wrap } from "../http.js";
import { requireInternalSecret } from "../gatewayAuth.js";
import { lookupTickets, markPending, releaseTickets, reserveTickets, sellTickets } from "../bookingService.js";
import { issueTicketCodes } from "../checkIn.js";
import { claimOffer, unclaimOffer } from "../waitlist.js";
import { setVoided } from "../checkIn.js";
import { payoutEvents } from "../payoutWindow.js";

// Internal API for order-service. Never reachable through the public gateway.
export function createBookingRouter({ shedLoad }) {
  const router = express.Router();
  router.use(requireInternalSecret);

  const id = z.string().min(1).max(64);
  const ticketIds = z.array(id).min(1).max(20);

  const reserveSchema = z.object({ eventId: id, userId: id, quantity: z.number().int().min(1).max(20) }).strict();
  router.post(
    "/reserve",
    shedLoad,
    wrap(async (req, res) => {
      const data = parseOr400(reserveSchema, req.body, res);
      if (!data) return;
      res.json(await reserveTickets(data));
    })
  );

  router.post(
    "/lookup",
    wrap(async (req, res) => {
      const data = parseOr400(z.object({ ticketIds }).strict(), req.body, res);
      if (!data) return;
      res.json(await lookupTickets(data.ticketIds));
    })
  );

  const pendingSchema = z
    .object({ userId: id, ticketIds, paymentExpiresAt: z.string().datetime({ offset: true }).transform((s) => new Date(s)) })
    .strict();
  router.post(
    "/mark-pending",
    wrap(async (req, res) => {
      const data = parseOr400(pendingSchema, req.body, res);
      if (!data) return;
      await markPending(data);
      res.json({ ok: true });
    })
  );

  const ownedSchema = z.object({ userId: id, ticketIds }).strict();
  router.post(
    "/sell",
    wrap(async (req, res) => {
      const data = parseOr400(ownedSchema, req.body, res);
      if (!data) return;
      await sellTickets(data);
      res.json({ ok: true });
    })
  );

  router.post(
    "/release",
    wrap(async (req, res) => {
      const data = parseOr400(ownedSchema, req.body, res);
      if (!data) return;
      res.json({ ok: true, released: await releaseTickets(data) });
    })
  );

  // Signed entry codes for tickets this user has bought (order-service has already checked the order is PAID).
  router.post(
    "/ticket-codes",
    wrap(async (req, res) => {
      const data = parseOr400(ownedSchema, req.body, res);
      if (!data) return;
      res.json(await issueTicketCodes(data));
    })
  );

  // Waitlist: turn an open offer into a reservation, or put it back if the order could not be created.
  const offerSchema = z.object({ eventId: id, userId: id }).strict();
  for (const [path, action] of [["/claim", claimOffer], ["/unclaim", unclaimOffer]]) {
    router.post(
      path,
      wrap(async (req, res) => {
        const data = parseOr400(offerSchema, req.body, res);
        if (!data) return;
        res.json(await action(data));
      })
    );
  }

  // Tickets of a refunded or disputed payment (order-service/src/externalRefunds.js).
  router.post(
    "/void",
    wrap(async (req, res) => {
      const data = parseOr400(ownedSchema.extend({ voided: z.boolean() }), req.body, res);
      if (!data) return;
      res.json({ ok: true, updated: await setVoided(data) });
    })
  );

  // Which of an organizer's events have sales that may be withdrawn (order-service/src/payouts.js).
  router.post(
    "/payout-events",
    wrap(async (req, res) => {
      const data = parseOr400(z.object({ organizerId: id }).strict(), req.body, res);
      if (!data) return;
      res.json(await payoutEvents(data.organizerId));
    })
  );

  return router;
}
