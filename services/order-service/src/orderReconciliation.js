import { PrismaClient } from "@prisma/client";
import { stripe } from "./stripe.js";
import { cancelSessionExpiry } from "./sessionExpiryQueue.js";
import { resolveUserEmail } from "./internalClient.js";
import { transitionOrderToPaid, transitionOrderToFailed, FAILURE_REASONS } from "./orderTransitions.js";
import { sweepCancelledEvents } from "./eventCancellation.js";
import { retryStuckRefunds } from "./refunds.js";

const prisma = new PrismaClient();

// simply this is the backup/recovery mechanism for the 10-minute payment timeout.

const RECONCILE_INTERVAL_MS = 20 * 1000; // how often the backup checks the database for orders that are overdue.

const RECONCILE_GRACE_MS = 30 * 1000; // how long the backup waits after that deadline before intervening.

const NEVER_PAID_GRACE_MS = 5 * 60 * 1000;

async function reconcileOrder(orderId) {
  
  const current = await prisma.order.findUnique({ where: { id: orderId } });
  if (!current || current.status !== "PENDING" || !current.stripeCheckoutSessionId) return;

  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(current.stripeCheckoutSessionId);
  } catch (err) {
    console.error(`orderReconciliation: failed to retrieve Stripe session for order ${current.id}:`, err.message);
    return; // try again 
  }

  if (isPaid(session)) {
    await recoverAsPaid(current, session, "webhook never arrived");
    return;
  }

  if (session.status === "open") {
    try {
      await stripe.checkout.sessions.expire(current.stripeCheckoutSessionId);
    } catch (err) {
      let recheck;
      try {
        recheck = await stripe.checkout.sessions.retrieve(current.stripeCheckoutSessionId);
      } catch (retrieveErr) {
        console.error(
          `orderReconciliation: expire() failed for order ${current.id} (${err.message}), and re-checking Stripe also failed:`,
          retrieveErr.message
        );
        return; // try again next tick
      }

      if (isPaid(recheck)) {
        await recoverAsPaid(current, recheck, "paid concurrently with our expire() attempt");
        return;
      }

      if (recheck.status === "open") {
        // Still  open/unpaid and expire() still failed against that
        // state — unexpected, but not evidence the order should be failed.
        // Leave it PENDING and let the next tick retry.
        console.error(
          `orderReconciliation: expire() failed for order ${current.id} but session is still open, leaving PENDING:`,
          err.message
        );
        return;
      }

      // Anything else (already expired/canceled some other way) — safe to
      // fall through to the FAILED transition below.
      console.log(
        `orderReconciliation: expire() no-op for order ${current.id}, session already ${recheck.status}`
      );
    }
  }

  const order = await prisma.$transaction((tx) => transitionOrderToFailed(tx, { orderId: current.id }));
  if (order) {
    console.log(
      `orderReconciliation: recovered overdue PENDING order ${order.id} (payment window elapsed, normal expiry path missed it)`
    );
    await cancelSessionExpiry(order.id);
  }
}

async function reconcileNeverStartedOrder(orderId) {
  const order = await prisma.$transaction((tx) =>
    transitionOrderToFailed(tx, { orderId, reason: FAILURE_REASONS.RESERVATION_EXPIRED })
  );
  if (order) {
    console.log(
      `orderReconciliation: failed abandoned order ${order.id} (reservation timed out, payment was never started)`
    );
  }
}

function isPaid(session) {
  return session.payment_status === "paid";
}

// Stripe says it's paid but our webhook never marked it — most likely a
// missed/delayed webhook delivery, recover it as PAID
async function recoverAsPaid(current, session, reason) {
  const userEmail = await resolveUserEmail(current.userId);
  const order = await prisma.$transaction((tx) =>
    transitionOrderToPaid(tx, {
      orderId: current.id,
      paymentIntentId: session.payment_intent ?? null, //Payment Intent ID from the Stripe Checkout Session
      userEmail,
    })
  );
  if (order) {
    console.log(`orderReconciliation: recovered missed payment for order ${order.id} (${reason})`);
    await cancelSessionExpiry(order.id);
  }
}



async function reconcileOnce() {
  // for Payment which was started but expired.
  const cutoff = new Date(Date.now() - RECONCILE_GRACE_MS);

  const overdue = await prisma.order.findMany({
    where: { status: "PENDING", paymentExpiresAt: { lt: cutoff } },
    select: { id: true },
    take: 50,
  });

  for (const { id } of overdue) {
    await reconcileOrder(id).catch((err) =>
      console.error(`orderReconciliation: failed for order ${id}:`, err.message)
    );
  }

  // for Users who never reached POST /:id/pay.
  const neverPaidCutoff = new Date(Date.now() - NEVER_PAID_GRACE_MS);

  const abandoned = await prisma.order.findMany({
    where: {
      status: "PENDING",
      paymentExpiresAt: null,
      createdAt: { lt: neverPaidCutoff },
    },
    select: { id: true },
    take: 50,
  });

  for (const { id } of abandoned) {
    await reconcileNeverStartedOrder(id).catch((err) =>
      console.error(
        `orderReconciliation: failed for abandoned order ${id}:`,
        err.message
      )
    );
  }

  // Orders of cancelled events that still need to be cancelled or refunded, and refunds that got stuck.
  await sweepCancelledEvents().catch((err) => console.error("orderReconciliation: cancelled-event sweep failed:", err.message));
  await retryStuckRefunds().catch((err) => console.error("orderReconciliation: refund retry failed:", err.message));
}


export function startOrderReconciliation() {
  setInterval(() => {
    reconcileOnce().catch((err) => console.error("orderReconciliation: sweep error:", err));
  }, RECONCILE_INTERVAL_MS);
  console.log("order reconciliation started");
}
