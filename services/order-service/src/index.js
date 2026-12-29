import express from "express";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { PrismaClient } from "@prisma/client";
import { startOutboxRelay } from "./outboxRelay.js";
import { stripe, createCheckoutSession } from "./stripe.js";
import { scheduleSessionExpiry, cancelSessionExpiry, startSessionExpiryWorker, PAYMENT_TIMEOUT_MS } from "./sessionExpiryQueue.js";
import { startTicketFulfillmentWorker } from "./ticketFulfillmentQueue.js";
import { startOrderReconciliation } from "./orderReconciliation.js";
import { transitionOrderToPaid, transitionOrderToFailed } from "./orderTransitions.js";
import { INVENTORY_URL, resolveUserEmail } from "./internalClient.js";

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
    let outcome = null; //  can be "paid" , "failed" or "ignored"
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

// for reserving a ticket
app.post("/", async (req, res) => {
  const { userId, ticketId } = req.body;

  try {
    const reserveRes = await fetch(
      `${INVENTORY_URL}/tickets/${ticketId}/reserve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId }),
      }
    );
    if (!reserveRes.ok) {
      const body = await reserveRes.json();
      return res.status(reserveRes.status).json(body);
    }

    const order = await prisma.$transaction(async (tx) => {
      const order = await tx.order.create({
        data: { userId, ticketId, status: "PENDING" },
      });
      await tx.outboxEvent.create({
        data: {
          eventType: "order.created",
          payload: { orderId: order.id, userId, ticketId },
        },
      });
      return order;
    });

    res.status(201).json({ order });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// Starts but does not confirm payment. The Stripe webhook  confirms it — this endpoint's job is purely: is this reservation
// still valid, and if so, hand back a Checkout URL.
app.post("/:id/pay", async (req, res) => {
  const { id } = req.params;
  const { userId } = req.body || {};

  if (!userId) return res.status(400).json({ error: "userId is required" });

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

    // check ticket reservation
    const ticketRes = await fetch(`${INVENTORY_URL}/tickets/${order.ticketId}`);
    if (!ticketRes.ok) {
      return res.status(409).json({ error: "Reservation expired. Please select the ticket again." });
    }

    const { ticket } = await ticketRes.json();

    const stillValid =
      ticket &&
      ticket.status === "RESERVED" &&
      ticket.reservedBy === userId &&
      ticket.reservedUntil &&
      new Date(ticket.reservedUntil) > new Date();

    if (!stillValid) {
      return res.status(409).json({ error: "Reservation expired. Please select the ticket again." });
    }

    if (ticket.paymentStatus === "PAID") {
      return res.status(409).json({ error: "Ticket already paid for" });
    }

    const amountCents = ticket.event?.price;
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      return res.status(500).json({ error: "Ticket price is not configured" });
    }

    // payment flow starts
    const paymentExpiresAt = new Date(Date.now() + PAYMENT_TIMEOUT_MS);

    // mark ticket payment status as pending
    const pendingRes = await fetch(`${INVENTORY_URL}/tickets/${ticket.id}/mark-pending`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": process.env.INTERNAL_SERVICE_SECRET,
      },
      body: JSON.stringify({ userId, paymentExpiresAt: paymentExpiresAt.toISOString() }),
    });

    if (!pendingRes.ok) {
      const body = await pendingRes.json();
      return res.status(pendingRes.status).json(body);
    }

    //to ensure user checksout with the same amount
    await prisma.order.update({
      where: { id: order.id },
      data: { amountCents, paymentExpiresAt },
    });

    let session;
    try {
      session = await createCheckoutSession({ order, ticket, amountCents });
    } catch (err) {
      await prisma.$transaction((tx) => transitionOrderToFailed(tx, { orderId: order.id }));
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
      await prisma.$transaction((tx) => transitionOrderToFailed(tx, { orderId: order.id }));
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
    res.status(500).json({ error: "Internal error" });
  }
});

app.get("/health", (req, res) => res.json({ status: "ok" }));

const PORT = process.env.PORT || 4003;
app.listen(PORT, () => {
  console.log(`order-service listening on ${PORT}`);
  startOutboxRelay();
  startSessionExpiryWorker();
  startTicketFulfillmentWorker();
  startOrderReconciliation();
});
