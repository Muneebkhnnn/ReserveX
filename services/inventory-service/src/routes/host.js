import express from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { HttpError, idParam, parseOr400, wrap } from "../http.js";
import { requireGatewayAuth, requireRole } from "../gatewayAuth.js";
import { capacityEstimateSchema, createEventSchema, updateEventSchema } from "../eventSchemas.js";
import { estimateCapacity } from "../capacity.js";
import { attendance, checkIn } from "../checkIn.js";
import { waitlistSummary } from "../waitlist.js";
import { getEventStats, getRefundSummary, getSalesTotals, promoRequest } from "../orderClient.js";
import { hostEventDto } from "../eventDto.js";
import { addEventImage, assertCanAddImage, imagesByEvent, MAX_IMAGE_BYTES, MAX_IMAGES, removeEventImage, reorderEventImages } from "../eventImages.js";
import { imageDto } from "../eventDto.js";
import {
  cancelEvent,
  capacityWarnings,
  createEvent,
  deleteDraft,
  getOwnedEvent,
  pauseEvent,
  publishEvent,
  resumeEvent,
  ticketCounts,
  updateEvent,
} from "../eventService.js";

const router = express.Router();
router.use(requireGatewayAuth, requireRole("ORGANIZER"));

async function view(event) {
  const counts = (await ticketCounts([event.id])).get(event.id);
  const images = (await imagesByEvent([event.id])).get(event.id);
  return hostEventDto(event, counts, capacityWarnings(event), images);
}

// Ids are uuids; anything else cannot exist, so answer like a missing event.
function eventId(req) {
  const parsed = idParam.safeParse(req.params.id);
  if (!parsed.success) throw new HttpError(404, "Event not found");
  return parsed.data;
}

// ---- capacity planning ------------------------------------------------------------

router.post(
  "/capacity-estimate",
  wrap(async (req, res) => {
    const data = parseOr400(capacityEstimateSchema, req.body, res);
    if (!data) return;
    const result = estimateCapacity(data);
    if (result.error) return res.status(400).json({ error: result.error });
    res.json(result.estimate);
  })
);

// ---- events -----------------------------------------------------------------------

router.post(
  "/events",
  wrap(async (req, res) => {
    const data = parseOr400(createEventSchema, req.body, res);
    if (!data) return;
    const event = await createEvent(req.auth.userId, data);
    res.status(201).json({ event: await view(event) });
  })
);

const listSchema = z.object({
  status: z.enum(["DRAFT", "PUBLISHED", "PAUSED", "CANCELLED"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

router.get(
  "/events",
  wrap(async (req, res) => {
    const q = parseOr400(listSchema, req.query, res);
    if (!q) return;

    const where = { organizerId: req.auth.userId, ...(q.status ? { status: q.status } : {}) };
    const [total, events] = await Promise.all([
      prisma.event.count({ where }),
      prisma.event.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
    ]);
    const counts = await ticketCounts(events.map((e) => e.id));
    const images = await imagesByEvent(events.map((e) => e.id));
    res.json({
      events: events.map((e) => hostEventDto(e, counts.get(e.id), capacityWarnings(e), images.get(e.id))),
      page: q.page,
      limit: q.limit,
      total,
    });
  })
);

router.get(
  "/events/:id",
  wrap(async (req, res) => {
    res.json({ event: await view(await getOwnedEvent(req.auth.userId, eventId(req))) });
  })
);

router.patch(
  "/events/:id",
  wrap(async (req, res) => {
    const id = eventId(req);
    const patch = parseOr400(updateEventSchema, req.body, res);
    if (!patch) return;
    const { event, buyerNotification } = await updateEvent(req.auth.userId, id, patch);
    // `buyerNotification`: when or where changed, so everyone with a paid order will be emailed (once, after the
    // organizer has stopped editing for a few minutes).
    res.json({ event: await view(event), ...(buyerNotification.length ? { buyerNotification: { fields: buyerNotification } } : {}) });
  })
);

router.delete(
  "/events/:id",
  wrap(async (req, res) => {
    await deleteDraft(req.auth.userId, eventId(req));
    res.status(204).end();
  })
);

// ---- images -----------------------------------------------------------------------
// The image is the request body (Content-Type image/jpeg, image/png or image/webp, at most 5 MB, up to 6 per
// event). The first image is the cover. Checks that do not need the body run before it is read.
router.post(
  "/events/:id/images",
  wrap(async (req, res, next) => {
    await assertCanAddImage(req.auth.userId, eventId(req));
    next();
  }),
  express.raw({ type: ["image/jpeg", "image/png", "image/webp"], limit: MAX_IMAGE_BYTES }),
  wrap(async (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      throw new HttpError(415, "Send the image as the request body with Content-Type image/jpeg, image/png or image/webp");
    }
    const image = await addEventImage(req.auth.userId, eventId(req), req.body);
    res.status(201).json({ image: imageDto(image), maxImages: MAX_IMAGES });
  })
);

const reorderSchema = z.object({ imageIds: z.array(z.string().uuid()).min(1).max(MAX_IMAGES) }).strict();

router.put(
  "/events/:id/images/order",
  wrap(async (req, res) => {
    const body = parseOr400(reorderSchema, req.body, res);
    if (!body) return;
    await reorderEventImages(req.auth.userId, eventId(req), body.imageIds);
    res.json({ event: await view(await getOwnedEvent(req.auth.userId, eventId(req))) });
  })
);

router.delete(
  "/events/:id/images/:imageId",
  wrap(async (req, res) => {
    const imageId = idParam.safeParse(req.params.imageId);
    if (!imageId.success) throw new HttpError(404, "Image not found");
    await removeEventImage(req.auth.userId, eventId(req), imageId.data);
    res.status(204).end();
  })
);

// Status changes: DRAFT -> PUBLISHED <-> PAUSED, and DRAFT / PUBLISHED / PAUSED -> CANCELLED.
const actions = { publish: publishEvent, pause: pauseEvent, resume: resumeEvent, cancel: cancelEvent };
for (const [name, action] of Object.entries(actions)) {
  router.post(
    `/events/:id/${name}`,
    wrap(async (req, res) => {
      res.json({ event: await view(await action(req.auth.userId, eventId(req))) });
    })
  );
}

// ---- door check-in ----------------------------------------------------------------

const checkInSchema = z.object({ code: z.string().trim().min(1).max(200) }).strict();

// The scanner sends whatever it read from the QR code. 200 = let them in; anything else = do not (see `code`).
router.post(
  "/events/:id/check-in",
  wrap(async (req, res) => {
    const id = eventId(req);
    const body = parseOr400(checkInSchema, req.body, res);
    if (!body) return;
    const event = await getOwnedEvent(req.auth.userId, id);
    res.json(await checkIn({ event, code: body.code, scannedBy: req.auth.userId }));
  })
);

router.get(
  "/events/:id/check-in",
  wrap(async (req, res) => {
    const event = await getOwnedEvent(req.auth.userId, eventId(req));
    res.json(await attendance(event.id));
  })
);

// ---- promo codes ------------------------------------------------------------------
// Ownership is checked here; the codes themselves (validation, limits, usage) live in order-service.

async function forwardPromo(req, res, method) {
  const event = await getOwnedEvent(req.auth.userId, eventId(req));
  if (method !== "GET" && event.status === "CANCELLED") throw new HttpError(409, "This event has been cancelled");

  let promoId;
  if (req.params.promoId !== undefined) {
    const parsed = idParam.safeParse(req.params.promoId);
    if (!parsed.success) throw new HttpError(404, "Promo code not found");
    promoId = parsed.data;
  }

  let answer;
  try {
    answer = await promoRequest(method, event.id, { promoId, body: method === "GET" ? undefined : req.body });
  } catch (err) {
    console.error("promo code request failed:", err.message);
    throw new HttpError(503, "Promo codes are temporarily unavailable. Please try again.");
  }
  res.status(answer.status).json(answer.body);
}

router.post("/events/:id/promo-codes", wrap((req, res) => forwardPromo(req, res, "POST")));
router.get("/events/:id/promo-codes", wrap((req, res) => forwardPromo(req, res, "GET")));
router.patch("/events/:id/promo-codes/:promoId", wrap((req, res) => forwardPromo(req, res, "PATCH")));

router.get(
  "/events/:id/waitlist",
  wrap(async (req, res) => {
    const event = await getOwnedEvent(req.auth.userId, eventId(req));
    res.json({ waitlist: await waitlistSummary(event.id) });
  })
);

// ---- monitoring -------------------------------------------------------------------

// Where the refunds of a cancelled event stand. The numbers come from order-service (inventory cannot see orders).
router.get(
  "/events/:id/refunds",
  wrap(async (req, res) => {
    const event = await getOwnedEvent(req.auth.userId, eventId(req));
    if (event.status !== "CANCELLED") throw new HttpError(409, "Only a cancelled event has refunds");
    try {
      res.json(await getRefundSummary(event.id));
    } catch (err) {
      console.error("refund summary failed:", err.message);
      throw new HttpError(503, "Refund status is temporarily unavailable. Please try again.");
    }
  })
);

// ---- statistics -------------------------------------------------------------------
// Ticket counts come from this service, money and orders from order-service. tickets.* is inventory's view of
// the tickets, sales.* is the view of the payments; they agree except for a moment while a sale is being finalized.

const sellThroughPercent = (c) => (c.total > 0 ? Math.round((c.sold / c.total) * 1000) / 10 : 0);
const withSellThrough = (c) => ({ ...c, sellThroughPercent: sellThroughPercent(c) });

function statsUnavailable(err) {
  if (err.status === 400) return new HttpError(400, err.message, { code: err.code });
  console.error("statistics failed:", err.message);
  return new HttpError(503, "Sales statistics are temporarily unavailable. Please try again.");
}

const statsQuerySchema = z.object({
  bucket: z.enum(["hour", "day"]).default("day"),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

// One event: tickets, revenue, order funnel and sales over time (zero-filled buckets, UTC, `from` defaults to the
// first sale and `to` to now; at most 500 buckets).
router.get(
  "/events/:id/stats",
  wrap(async (req, res) => {
    const event = await getOwnedEvent(req.auth.userId, eventId(req));
    const q = parseOr400(statsQuerySchema, req.query, res);
    if (!q) return;

    const counts = (await ticketCounts([event.id])).get(event.id);
    let stats;
    try {
      stats = await getEventStats(event.id, q);
    } catch (err) {
      throw statsUnavailable(err);
    }

    res.json({
      event: { id: event.id, title: event.name, status: event.status, startsAt: event.startsAt, price: event.price, totalTickets: event.totalTickets, cancelledAt: event.cancelledAt },
      tickets: withSellThrough(counts),
      sales: stats.sales,
      funnel: stats.funnel,
      series: stats.series,
      generatedAt: stats.generatedAt,
    });
  })
);

// All of the organizer's events at a glance: a page of events with their numbers, and totals over every event
// that matches the filter (not just the page).
router.get(
  "/stats",
  wrap(async (req, res) => {
    const q = parseOr400(listSchema, req.query, res);
    if (!q) return;

    const where = { organizerId: req.auth.userId, ...(q.status ? { status: q.status } : {}) };
    const [all, events] = await Promise.all([
      prisma.event.findMany({ where, select: { id: true } }),
      prisma.event.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
    ]);
    const ids = all.map((e) => e.id);

    let sales;
    try {
      sales = await getSalesTotals(ids);
    } catch (err) {
      throw statsUnavailable(err);
    }
    const counts = await ticketCounts(ids);

    const totals = { events: ids.length, ticketsTotal: 0, ticketsSold: 0, ticketsReserved: 0, paidOrders: 0, grossRevenueCents: 0, refundedCents: 0, refundPendingCents: 0, netRevenueCents: 0 };
    for (const id of ids) {
      const c = counts.get(id), s = sales[id];
      totals.ticketsTotal += c.total;
      totals.ticketsSold += c.sold;
      totals.ticketsReserved += c.reserved;
      totals.paidOrders += s.paidOrders;
      totals.grossRevenueCents += s.grossRevenueCents;
      totals.refundedCents += s.refundedCents;
      totals.refundPendingCents += s.refundPendingCents;
      totals.netRevenueCents += s.netRevenueCents;
    }

    res.json({
      totals,
      events: events.map((e) => ({
        id: e.id,
        title: e.name,
        status: e.status,
        startsAt: e.startsAt,
        price: e.price,
        totalTickets: e.totalTickets, // the plan; tickets.total is 0 until the event is published
        tickets: withSellThrough(counts.get(e.id)),
        sales: sales[e.id],
      })),
      page: q.page,
      limit: q.limit,
      total: ids.length,
    });
  })
);

const ticketListSchema = z.object({
  status: z.enum(["AVAILABLE", "RESERVED", "SOLD"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// Ticket-level view for the organizer. Buyer ids are deliberately not included.
router.get(
  "/events/:id/tickets",
  wrap(async (req, res) => {
    const id = eventId(req);
    const q = parseOr400(ticketListSchema, req.query, res);
    if (!q) return;
    await getOwnedEvent(req.auth.userId, id);

    const where = { eventId: id, ...(q.status ? { status: q.status } : {}) };
    const tickets = await prisma.ticket.findMany({
      where,
      orderBy: [{ seatLabel: "asc" }, { id: "asc" }],
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      select: { id: true, seatLabel: true, status: true, paymentStatus: true, reservedUntil: true, checkedInAt: true, updatedAt: true },
    });
    res.json({ tickets, page: q.page, limit: q.limit });
  })
);

export default router;
