import express from "express";
import dotenv from "dotenv";
import { z } from "zod";
import { PrismaClient } from "@prisma/client";
import QRCode from "qrcode";
import { claimPromo, normalizeCode, precheckPromo, promoRouter, PromoError } from "./promos.js";
import { startOutboxRelay } from "./outboxRelay.js";
import { stripe, createCheckoutSession } from "./stripe.js";
import { scheduleSessionExpiry, cancelSessionExpiry, startSessionExpiryWorker, PAYMENT_TIMEOUT_MS } from "./sessionExpiryQueue.js";
import { startTicketFulfillmentWorker } from "./ticketFulfillmentQueue.js";
import { startOrderReconciliation } from "./orderReconciliation.js";
import { transitionOrderToPaid, transitionOrderToFailed, transitionOrderToCancelled, FAILURE_REASONS } from "./orderTransitions.js";
import { callInventory, resolveUserEmail } from "./internalClient.js";
import { requireGatewayAuth, requireInternalSecret, requireRole } from "./gatewayAuth.js";
import { applyDisputeWebhook, applyExternalRefund, DISPUTE_WEBHOOK_TYPES, isDisputed } from "./externalRefunds.js";
import { adminPayouts, organizerPayouts, payoutSettings } from "./payouts.js";
import { recordEventCancelled, sweepCancelledEvents, refundSummary } from "./eventCancellation.js";
import { eventStats, salesTotals, StatsError } from "./stats.js";
import { recordEventChange, startEventNoticeWorker } from "./eventNotices.js";
import { startRefundWorker, REFUND_WEBHOOK_TYPES, applyRefundWebhook, applyChargeRefunded } from "./refunds.js";

dotenv.config();
const app = express();
const prisma = new PrismaClient();

/* stripe requires raw req.body for signature verification */
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      req.headers["stripe-signature"],
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("Stripe webhook signature verification failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    let outcome = null; //  can be "paid", "failed", "refunded" or "ignored"
    let order = null;
    
    let userEmail = null;
    if (event.type === "checkout.session.completed") {
      const orderId = event.data.object.metadata?.orderId;
      const preRead = orderId ? await prisma.order.findUnique({ where: { id: orderId } }) : null;
      if (preRead && preRead.status === "PENDING") {
        userEmail = await resolveUserEmail(preRead.userId);
      }
    }

    try {
      await prisma.$transaction(async (tx) => {
        await tx.processedStripeEvent.create({
          data: { stripeEventId: event.id, type: event.type },
        });

        if (event.type === "checkout.session.completed") {
          const session = event.data.object;
          const orderId = session.metadata?.orderId;

          order = orderId
            ? await transitionOrderToPaid(tx, {
                orderId,
                paymentIntentId: session.payment_intent ?? null,
                userEmail,
              })
            : null;
          outcome = order ? "paid" : "ignored"; // unknown order, or already resolved by someone else
        } else if (event.type === "checkout.session.expired") {
          const session = event.data.object;
          const orderId = session.metadata?.orderId;

          order = orderId ? await transitionOrderToFailed(tx, { orderId }) : null;
          outcome = order ? "failed" : "ignored"; // unknown order, or already resolved by someone else
        } else if (REFUND_WEBHOOK_TYPES.has(event.type)) {
          // Refunds are started by our refund job; these events tell us how Stripe's side ended.
          order = await applyRefundWebhook(tx, event.data.object);
          outcome = order ? "refunded" : "ignored";
        } else if (event.type === "charge.refunded") {
          // either one of our own refunds completing, or one made in the Stripe dashboard
          order =
            (await applyChargeRefunded(tx, event.data.object)) ?? (await applyExternalRefund(tx, event.data.object));
          outcome = order ? "refunded" : "ignored";
        } else if (DISPUTE_WEBHOOK_TYPES.has(event.type)) {
          order = await applyDisputeWebhook(tx, event.type, event.data.object);
          outcome = order ? "disputed" : "ignored";
        } else {
          outcome = "ignored"; // event type we don't act on, but still recorded above
        }
      });
    } catch (err) {
      if (err.code === "P2002") {
        return res.json({ received: true, duplicate: true });
      }
      throw err;
    }

    // The DB transaction above already wrote the order.paid / order.failed
    // outbox event, which is what actually drives the ticket SOLD/AVAILABLE
    // transition now (via outboxRelay.js -> ticketFulfillmentQueue.js)
    if (outcome === "paid" && order) {
      await cancelSessionExpiry(order.id); 
    } else if (outcome === "failed" && order) {
      await cancelSessionExpiry(order.id); 
    }

    res.json({ received: true });
  } catch (err) {
    console.error("webhook handling error:", err);
    // Non-2xx tells Stripe to retry — safe, since the idempotency check above
    // means a retry either replays cleanly or picks up where this left off.
    res.status(500).json({ error: "Internal error" });
  }
});

app.use(express.json());

app.get("/health", (req, res) => res.json({ status: "ok" }));

const orderDto = (o) => ({
  id: o.id,
  status: o.status,
  closedReason: o.closedReason,
  eventId: o.eventId,
  eventName: o.eventName,
  quantity: o.quantity,
  ticketIds: o.ticketIds,
  unitPriceCents: o.unitPriceCents,
  amountCents: o.amountCents,
  promoCode: o.promoCode,
  discountCents: o.discountCents,
  reservedUntil: o.reservedUntil,
  paymentExpiresAt: o.paymentExpiresAt,
  refundedAt: o.refundedAt,
  createdAt: o.createdAt,
});

const isNetworkError = (err) =>
  ["TimeoutError", "AbortError"].includes(err?.name) || Boolean(err?.code?.startsWith?.("ECONN")) || err?.name === "FetchError";

const validationError = (res, error) =>
  res.status(400).json({
    error: "Validation failed",
    details: error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
  });

// Organizer payouts (gateway: /api/payouts and /api/admin/payouts). Mounted before the "/:id" order routes.
app.use("/payouts", requireGatewayAuth, requireRole("ORGANIZER"), organizerPayouts);
app.use("/admin/payouts", requireGatewayAuth, requireRole("ADMIN"), adminPayouts);

// ---- internal API (inventory-service -> order-service) ---------------------------------------------
// Reachable only with x-internal-secret; the gateway also refuses /api/orders/internal.

const eventCancelledSchema = z
  .object({
    eventId: z.string().trim().min(1).max(64),
    eventName: z.string().max(300).nullish(),
    cancelledAt: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
  })
  .strict();

app.use("/internal/events/:eventId/promo-codes", requireInternalSecret, promoRouter);

// The organizer cancelled an event. Idempotent: inventory-service delivers it at least once.
app.post("/internal/events/cancelled", requireInternalSecret, async (req, res) => {
  const parsed = eventCancelledSchema.safeParse(req.body ?? {});
  if (!parsed.success) return validationError(res, parsed.error);

  try {
    await recordEventCancelled(parsed.data);
  } catch (err) {
    console.error("recordEventCancelled failed:", err);
    return res.status(500).json({ error: "Internal error" }); // inventory-service retries
  }

  // Answer now; refunding thousands of orders happens in the background (and again on every
  // reconciliation tick until nothing is left).
  res.json({ ok: true });
  sweepCancelledEvents().catch((err) => console.error("cancelled-event sweep failed:", err.message));
});

// Inventory is holding tickets for someone on a waitlist: queue their email. The offer id is the outbox row id,
// so a repeated delivery is ignored.
const offerSchema = z
  .object({
    offerId: z.string().min(1).max(64),
    eventId: z.string().min(1).max(64),
    eventName: z.string().max(300),
    userId: z.string().min(1).max(64),
    quantity: z.number().int().min(1).max(20),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

app.post("/internal/waitlist/offered", requireInternalSecret, async (req, res) => {
  const parsed = offerSchema.safeParse(req.body ?? {});
  if (!parsed.success) return validationError(res, parsed.error);
  const { offerId, ...payload } = parsed.data;
  try {
    await prisma.outboxEvent.create({ data: { id: offerId, eventType: "waitlist.offered", payload } });
  } catch (err) {
    if (err.code !== "P2002") {
      console.error("waitlist offer failed:", err);
      return res.status(500).json({ error: "Internal error" }); // inventory-service retries
    }
  }
  res.json({ ok: true });
});

// The organizer changed when or where an event happens. Idempotent (`updateId`); the buyers are emailed later,
// once per batch of edits, see eventNotices.js.
const changePair = z.object({ from: z.string().max(500).nullable(), to: z.string().max(500).nullable() }).strict();
const eventUpdatedSchema = z
  .object({
    updateId: z.string().trim().min(1).max(64),
    eventId: z.string().trim().min(1).max(64),
    eventName: z.string().max(300),
    changedAt: z.string().datetime({ offset: true }).transform((s) => new Date(s)),
    changes: z.object({ startsAt: changePair.optional(), endsAt: changePair.optional(), venue: changePair.optional() }).strict(),
  })
  .strict();

app.post("/internal/events/updated", requireInternalSecret, async (req, res) => {
  const parsed = eventUpdatedSchema.safeParse(req.body ?? {});
  if (!parsed.success) return validationError(res, parsed.error);
  try {
    await recordEventChange(parsed.data);
    res.json({ ok: true });
  } catch (err) {
    console.error("recordEventChange failed:", err);
    res.status(500).json({ error: "Internal error" }); // inventory-service retries
  }
});

app.get("/internal/events/:eventId/refunds", requireInternalSecret, async (req, res) => {
  try {
    res.json(await refundSummary(req.params.eventId));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

const statsQuerySchema = z
  .object({
    bucket: z.enum(["hour", "day"]).default("day"),
    from: z.string().datetime({ offset: true }).transform((s) => new Date(s)).optional(),
    to: z.string().datetime({ offset: true }).transform((s) => new Date(s)).optional(),
  })
  .strict();

// Sales, order funnel and a sales-over-time series for one event (inventory-service adds the ticket counts).
app.get("/internal/events/:eventId/stats", requireInternalSecret, async (req, res) => {
  const parsed = statsQuerySchema.safeParse(req.query ?? {});
  if (!parsed.success) return validationError(res, parsed.error);

  try {
    res.json(await eventStats(req.params.eventId, parsed.data));
  } catch (err) {
    if (err instanceof StatsError) return res.status(400).json({ error: err.message, code: err.code });
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// Sales totals of many events at once, for the organizer's overview.
const salesTotalsSchema = z.object({ eventIds: z.array(z.string().trim().min(1).max(64)).max(500) }).strict();

app.post("/internal/events/sales-totals", requireInternalSecret, async (req, res) => {
  const parsed = salesTotalsSchema.safeParse(req.body ?? {});
  if (!parsed.success) return validationError(res, parsed.error);

  try {
    res.json({ totals: await salesTotals([...new Set(parsed.data.eventIds)]) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

const createOrderSchema = z
  .object({
    eventId: z.string().trim().min(1).max(64),
    quantity: z.number().int().min(1).max(20).default(1),
    promoCode: z.string().trim().min(1).max(32).transform(normalizeCode).optional(),
    fromWaitlist: z.boolean().optional(), // claim the tickets offered to you; the offer decides the quantity
  })
  .strict();

// Reserves `quantity` tickets for the event (all or nothing) and creates a PENDING order for them.
// The user comes from the gateway-verified token, never from the body.
app.post("/", requireGatewayAuth, async (req, res) => {
  const userId = req.auth.userId;
  const parsed = createOrderSchema.safeParse(req.body ?? {});
  if (!parsed.success) return validationError(res, parsed.error);
  const { eventId, quantity, promoCode, fromWaitlist } = parsed.data;

  if (promoCode) {
    try {
      await precheckPromo({ eventId, code: promoCode, userId });
    } catch (err) {
      if (err instanceof PromoError) return res.status(409).json({ error: err.message, code: err.code });
      console.error(err);
      return res.status(500).json({ error: "Internal error" });
    }
  }

  let reservation;
  try {
    const reserved = fromWaitlist
      ? await callInventory("/bookings/claim", { eventId, userId })
      : await callInventory("/bookings/reserve", { eventId, userId, quantity });
    // sold out, not enough tickets, limit per customer, sales paused/closed, ... : tell the customer why
    if (!reserved.ok) return res.status(reserved.status).json(reserved.body);
    reservation = reserved.body;
  } catch (err) {
    console.error("reserve failed:", err.message);
    return res.status(503).json({ error: "Booking is temporarily unavailable. Please try again." });
  }

  const ticketIds = reservation.tickets.map((t) => t.id);

  try {
    const order = await prisma.$transaction(async (tx) => {
      const price = promoCode
        ? await claimPromo(tx, { eventId, code: promoCode, userId, priceCents: reservation.unitPriceCents, quantity: reservation.quantity })
        : { unitPriceCents: reservation.unitPriceCents };
      const order = await tx.order.create({
        data: {
          userId,
          eventId: reservation.eventId,
          eventName: reservation.eventName,
          quantity: reservation.quantity,
          ticketIds,
          ...price,
          amountCents: price.unitPriceCents * reservation.quantity,
          reservedUntil: reservation.reservedUntil,
          status: "PENDING",
        },
      });
      await tx.outboxEvent.create({
        data: {
          eventType: "order.created",
          payload: {
            orderId: order.id,
            userId,
            eventId: order.eventId,
            eventName: order.eventName,
            ticketIds,
            quantity: order.quantity,
          },
        },
      });
      return order;
    }, { timeout: 10_000, maxWait: 5_000 }); // buyers of one popular code queue on its row

    res.status(201).json({ order: orderDto(order), tickets: reservation.tickets });
  } catch (err) {
    // The tickets are held but no order exists: give them back now instead of waiting for the sweep.
    // A waitlist claim is undone instead, so a refused promo code does not cost the buyer their offer.
    const undo = fromWaitlist ? callInventory("/bookings/unclaim", { eventId, userId }) : callInventory("/bookings/release", { userId, ticketIds });
    await undo.catch(() => {});
    if (err instanceof PromoError) return res.status(409).json({ error: err.message, code: err.code });
    console.error(err);
    if (["P2024", "P2028"].includes(err.code)) return res.status(503).json({ error: "Server is busy. Please try again." });
    res.status(500).json({ error: "Internal error" });
  }
});

// Starts but does not confirm payment. The Stripe webhook  confirms it — this endpoint's job is purely: is this reservation
// still valid, and if so, hand back a Checkout URL.
app.post("/:id/pay", requireGatewayAuth, async (req, res) => {
  const { id } = req.params;
  const userId = req.auth.userId;

  try {
    const order = await prisma.order.findUnique({ where: { id } });
    if (!order) return res.status(404).json({ error: "Order not found" });

    if (order.userId !== userId) {
      return res.status(403).json({ error: "This order does not belong to you" });
    }

    if (order.status !== "PENDING") {
      return res.status(409).json({ error: `Order is ${order.status.toLowerCase()}, cannot be paid` });
    }

    if (order.stripeCheckoutSessionId) {
      const existing = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId);

      if (existing.status === "open") {
        // has the 10 min deadline passed if so expire the session 
        if (order.paymentExpiresAt && new Date(order.paymentExpiresAt) <= new Date()) {
          try {
            await stripe.checkout.sessions.expire(order.stripeCheckoutSessionId);
          } catch (err) {
            // The session may have changed state between our status check and the
            // expire() call (for example, the user may have completed payment).
            // Re-check Stripe before deciding that the payment window has expired.
            const recheck = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId).catch(() => null);
            if (recheck?.payment_status === "paid") {
              return res.status(409).json({ error: "Payment already completed; confirmation is being processed" });
            } 
            if (recheck?.status === "open") {
              return res.status(409).json({ error: "Payment window expired. Please reserve the ticket again." });
            }
          }
          return res.status(409).json({ error: "Payment window expired. Please reserve the ticket again." });
        }
        // if 10 min deadline has not passed then return the existing session url
        return res.json({ url: existing.url });
      }
    }

    // Every ticket in the order must still be held by this user.
    const lookup = await callInventory("/bookings/lookup", { ticketIds: order.ticketIds });
    if (!lookup.ok) {
      return res.status(503).json({ error: "Could not check your reservation. Please try again." });
    }
    const { tickets, events } = lookup.body;
    const byId = new Map(tickets.map((t) => [t.id, t]));
    const now = new Date();

    const stillValid = order.ticketIds.every((id) => {
      const t = byId.get(id);
      return (
        t &&
        t.status === "RESERVED" &&
        t.reservedBy === userId &&
        t.reservedUntil &&
        new Date(t.reservedUntil) > now
      );
    });
    if (!stillValid) {
      return res
        .status(409)
        .json({ error: "Reservation expired. Please select the tickets again.", code: "RESERVATION_EXPIRED" });
    }

    if (tickets.some((t) => t.paymentStatus === "PAID")) {
      return res.status(409).json({ error: "Tickets already paid for" });
    }

    // A pause only stops new reservations, so paying for an existing hold is still fine.
    // A cancelled event must not take any more money.
    const event = events[0];
    if (event?.status === "CANCELLED") {
      return res.status(409).json({ error: "This event has been cancelled" });
    }

    // The price was fixed when the tickets were reserved. Orders from before that fall back to the current price.
    const unitAmountCents = order.unitPriceCents ?? event?.price;
    if (!Number.isInteger(unitAmountCents) || unitAmountCents <= 0) {
      return res.status(500).json({ error: "Ticket price is not configured" });
    }
    const amountCents = unitAmountCents * order.quantity;
    const eventName = order.eventName ?? event?.name ?? null;

    // payment flow starts
    const paymentExpiresAt = new Date(Date.now() + PAYMENT_TIMEOUT_MS);

    // mark the tickets' payment status as pending (all or nothing)
    const pending = await callInventory("/bookings/mark-pending", {
      userId,
      ticketIds: order.ticketIds,
      paymentExpiresAt: paymentExpiresAt.toISOString(),
    });
    if (!pending.ok) return res.status(pending.status).json(pending.body);

    //to ensure user checksout with the same amount
    await prisma.order.update({
      where: { id: order.id },
      data: { unitPriceCents: unitAmountCents, amountCents, paymentExpiresAt },
    });

    let session;
    try {
      session = await createCheckoutSession({ order, eventName, unitAmountCents, quantity: order.quantity });
    } catch (err) {
      await prisma.$transaction((tx) =>
        transitionOrderToFailed(tx, { orderId: order.id, reason: FAILURE_REASONS.PAYMENT_FAILED })
      );
      return res.status(502).json({ error: "Stripe: Unable to start payment" });
    }

    try {
      await prisma.order.update({
        where: { id: order.id },
        data: { stripeCheckoutSessionId: session.id },
      });
    } catch (err) {
      try {
        await stripe.checkout.sessions.expire(session.id);
      } catch (expireErr) {
        console.error(`Failed to expire orphaned Stripe session ${session.id}:`, expireErr.message);
      }
      await prisma.$transaction((tx) =>
        transitionOrderToFailed(tx, { orderId: order.id, reason: FAILURE_REASONS.PAYMENT_FAILED })
      );
      return res.status(500).json({ error: "Unable to persist payment session" });
    }

    // schedules seesion expiry 10 mins from now
    await scheduleSessionExpiry({
      orderId: order.id,
      stripeCheckoutSessionId: session.id,
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error(err);
    if (isNetworkError(err)) return res.status(503).json({ error: "Please try again in a moment." });
    res.status(500).json({ error: "Internal error" });
  }
});

const listOrdersSchema = z.object({
  status: z.enum(["PENDING", "PAID", "FAILED", "CANCELLED", "REFUND_PENDING", "REFUNDED"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

// My orders, newest first.
app.get("/", requireGatewayAuth, async (req, res) => {
  const q = listOrdersSchema.safeParse(req.query);
  if (!q.success) return validationError(res, q.error);

  try {
    const where = { userId: req.auth.userId, ...(q.data.status ? { status: q.data.status } : {}) };
    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        skip: (q.data.page - 1) * q.data.limit,
        take: q.data.limit,
      }),
    ]);
    res.json({ orders: orders.map(orderDto), page: q.data.page, limit: q.data.limit, total });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// Someone else's order looks exactly like one that does not exist.
app.get("/:id", requireGatewayAuth, async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order || order.userId !== req.auth.userId) return res.status(404).json({ error: "Order not found" });
    res.json({ order: orderDto(order) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// The buyer's tickets, each with a signed code and that code as a QR image, to be shown at the door.
app.get("/:id/tickets", requireGatewayAuth, async (req, res) => {
  res.set("Cache-Control", "no-store"); // the codes let whoever holds them in
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order || order.userId !== req.auth.userId) return res.status(404).json({ error: "Order not found" });
    if (isDisputed(order)) {
      return res.status(409).json({ error: "This payment is disputed, its tickets are not valid", code: "NO_TICKETS" });
    }
    if (order.status !== "PAID") {
      return res.status(409).json({ error: `Order is ${order.status.toLowerCase()}, it has no valid tickets`, code: "NO_TICKETS" });
    }

    const issued = await callInventory("/bookings/ticket-codes", { userId: order.userId, ticketIds: order.ticketIds });
    if (!issued.ok) return res.status(issued.status).json(issued.body);

    const tickets = await Promise.all(
      issued.body.tickets.map(async (t) => ({
        ...t,
        qrDataUrl: await QRCode.toDataURL(t.code, { errorCorrectionLevel: "M", margin: 2, width: 320 }),
      }))
    );
    res.json({ orderId: order.id, event: issued.body.event, tickets });
  } catch (err) {
    console.error(err);
    if (isNetworkError(err)) return res.status(503).json({ error: "Please try again in a moment." });
    res.status(500).json({ error: "Internal error" });
  }
});

// The customer gives up on a PENDING order (for example after backing out of Stripe Checkout).
// The Stripe session is expired first so it can no longer be paid, then the order moves to CANCELLED
// and the tickets go back on sale. Repeating the call is harmless.
app.post("/:id/cancel", requireGatewayAuth, async (req, res) => {
  try {
    const order = await prisma.order.findUnique({ where: { id: req.params.id } });
    if (!order || order.userId !== req.auth.userId) return res.status(404).json({ error: "Order not found" });

    if (order.status === "CANCELLED") return res.json({ order: orderDto(order) });
    if (order.status !== "PENDING") {
      return res.status(409).json({ error: `Order is ${order.status.toLowerCase()}, cannot be cancelled` });
    }

    if (order.stripeCheckoutSessionId) {
      try {
        await stripe.checkout.sessions.expire(order.stripeCheckoutSessionId);
      } catch (err) {
        // The customer may have paid at the very same moment. Ask Stripe before deciding.
        const recheck = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId).catch(() => null);
        if (recheck?.payment_status === "paid") {
          return res.status(409).json({ error: "Payment already completed; confirmation is being processed" });
        }
        if (!recheck || recheck.status === "open") {
          return res.status(502).json({ error: "Could not cancel the payment session. Please try again." });
        }
        // already expired some other way: safe to carry on
      }
    }

    const cancelled = await prisma.$transaction((tx) => transitionOrderToCancelled(tx, { orderId: order.id }));
    if (!cancelled) {
      // something else resolved the order first (payment, expiry)
      const current = await prisma.order.findUnique({ where: { id: order.id } });
      return res.status(409).json({ error: `Order is ${current?.status.toLowerCase()}, cannot be cancelled` });
    }

    await cancelSessionExpiry(order.id);
    res.json({ order: orderDto(cancelled) });
  } catch (err) {
    console.error(err);
    if (isNetworkError(err)) return res.status(503).json({ error: "Please try again in a moment." });
    res.status(500).json({ error: "Internal error" });
  }
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Malformed JSON body" });
  console.error(err);
  res.status(500).json({ error: "Internal error" });
});

const PORT = process.env.PORT || 4003;
payoutSettings(); // a mistyped fee or minimum stops the service at startup, not at the first withdrawal
app.listen(PORT, () => {
  console.log(`order-service listening on ${PORT}`);
  startOutboxRelay();
  startSessionExpiryWorker();
  startTicketFulfillmentWorker();
  startRefundWorker();
  startEventNoticeWorker();
  startOrderReconciliation();
});
