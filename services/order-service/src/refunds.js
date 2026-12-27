// Refunds for orders of cancelled events: PAID -> REFUND_PENDING -> REFUNDED.
//
// Three things can move a REFUND_PENDING order forward, and all of them are safe to run twice:
//   1. the BullMQ "refunds" job queued by the outbox relay (the normal, fast path),
//   2. Stripe's refund webhooks (refund.updated / refund.failed / charge.refunded), handled in index.js,
//   3. retryStuckRefunds(), called by the reconciliation loop, which covers lost jobs and lost webhooks.
//
// Double refunds are prevented in layers: the Stripe idempotency key `refund-<orderId>`, the refund id stored
// on the order (an existing refund is looked up instead of created again), a look at the payment intent's
// existing refunds on every retry (idempotency keys expire after 24 hours), and the conditional
// REFUND_PENDING -> REFUNDED update.
import { Queue, Worker } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { connection } from "./queue.js";
import { stripe } from "./stripe.js";
import { transitionOrderToRefunded } from "./orderTransitions.js";

const prisma = new PrismaClient();

export const refundQueue = new Queue("refunds", { connection });

// After this many attempts the order is left in REFUND_PENDING with refundError set, for a human to look at.
// (To retry one by hand: UPDATE "Order" SET "refundAttempts" = 0 WHERE id = '...';)
export const MAX_REFUND_ATTEMPTS = 25;
const RETRY_AFTER_MS = 10 * 60 * 1000; // reconciler: how long after the last attempt a refund is tried again
const NEVER_STARTED_AFTER_MS = 2 * 60 * 1000; // reconciler: a refund job that never ran (lost from Redis)

const TRANSIENT_STRIPE_CODES = new Set(["lock_timeout", "idempotency_key_in_use", "rate_limit"]);

export function enqueueRefund(orderId) {
  return refundQueue.add(
    "refund",
    { orderId },
    {
      jobId: `refund-${orderId}`, // one job per order, however often the outbox event is relayed
      attempts: 5,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: true,
    }
  );
}

function isTransient(err) {
  if (TRANSIENT_STRIPE_CODES.has(err?.code)) return true;
  // Connection problems, Stripe 5xx, rate limits. Invalid requests and card errors will not get better by retrying.
  return !["StripeInvalidRequestError", "StripeCardError", "StripePermissionError", "StripeAuthenticationError"].includes(err?.type);
}

const idOf = (v) => (typeof v === "string" ? v : v?.id ?? null);

async function paymentIntentFor(order) {
  if (order.stripePaymentIntentId) return order.stripePaymentIntentId;
  if (!order.stripeCheckoutSessionId) return null;
  const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId);
  const pi = idOf(session.payment_intent);
  if (pi) await prisma.order.updateMany({ where: { id: order.id }, data: { stripePaymentIntentId: pi } });
  return pi;
}

const markRefunded = (orderId, refundId) =>
  prisma.$transaction((tx) => transitionOrderToRefunded(tx, { orderId, refundId }));

async function giveUp(orderId, message) {
  // Out of automatic retries: the order stays REFUND_PENDING and refundError says why.
  await prisma.order.updateMany({
    where: { id: orderId, status: "REFUND_PENDING" },
    data: { refundError: message.slice(0, 500), refundAttempts: MAX_REFUND_ATTEMPTS },
  });
  console.error(`refunds: order ${orderId} needs manual attention: ${message}`);
}

// Looks at a Stripe refund object and moves the order accordingly. Returns "refunded" | "pending" | "failed".
async function applyRefund(order, refund) {
  if (refund.status === "succeeded") {
    await markRefunded(order.id, refund.id);
    return "refunded";
  }
  if (refund.status === "failed" || refund.status === "canceled") {
    // A failed card refund cannot be fixed by asking again (closed account, ...). Stripe returns the money to
    // the platform balance and it has to be paid out another way, so stop retrying and flag it.
    await giveUp(order.id, `Stripe refund ${refund.id} ${refund.status}${refund.failure_reason ? `: ${refund.failure_reason}` : ""}`);
    return "failed";
  }
  // pending / requires_action: Stripe is still working on it. Remember the id; the webhook (or the
  // reconciler) completes the order.
  await prisma.order.updateMany({
    where: { id: order.id, status: "REFUND_PENDING" },
    data: { stripeRefundId: refund.id, refundError: null },
  });
  return "pending";
}

// charge_already_refunded: someone (or an earlier attempt of ours) already refunded this payment.
async function adoptExistingRefund(order, paymentIntent) {
  const list = await stripe.refunds.list({ payment_intent: paymentIntent, limit: 10 });
  const done = list.data.find((r) => r.status === "succeeded");
  await markRefunded(order.id, done?.id ?? null);
  return "refunded";
}

export async function processRefund(orderId) {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.status !== "REFUND_PENDING") return "skipped"; // done already, or never needed

  if (order.refundAttempts >= MAX_REFUND_ATTEMPTS) return "skipped"; // left for a human, see giveUp()

  // Counted before talking to Stripe, so a crash in the middle still counts as an attempt.
  await prisma.order.updateMany({
    where: { id: orderId, status: "REFUND_PENDING" },
    data: { refundAttempts: order.refundAttempts + 1, lastRefundAttemptAt: new Date() },
  });

  let paymentIntent = null;
  try {
    // A refund we already created: just ask where it stands.
    if (order.stripeRefundId) {
      return await applyRefund(order, await stripe.refunds.retrieve(order.stripeRefundId));
    }

    paymentIntent = await paymentIntentFor(order);
    if (!paymentIntent) {
      await giveUp(orderId, "No Stripe payment intent is known for this order, so it cannot be refunded automatically");
      return "failed";
    }

    // On a retry an earlier attempt may have created the refund without us hearing back.
    if (order.refundAttempts > 0) {
      const existing = await stripe.refunds.list({ payment_intent: paymentIntent, limit: 10 });
      const mine = existing.data.find(
        (r) => r.metadata?.orderId === order.id && r.status !== "failed" && r.status !== "canceled"
      );
      if (mine) return await applyRefund(order, mine);
    }

    const refund = await stripe.refunds.create(
      {
        payment_intent: paymentIntent,
        ...(Number.isInteger(order.amountCents) && order.amountCents > 0 ? { amount: order.amountCents } : {}),
        reason: "requested_by_customer",
        metadata: { orderId: order.id, eventId: order.eventId ?? "", closedReason: order.closedReason ?? "" },
      },
      { idempotencyKey: `refund-${order.id}` }
    );
    return await applyRefund(order, refund);
  } catch (err) {
    if (err?.code === "charge_already_refunded" && paymentIntent) {
      return await adoptExistingRefund(order, paymentIntent);
    }

    const message = `${err?.code ? `${err.code}: ` : ""}${err?.message ?? String(err)}`;
    if (isTransient(err)) {
      await prisma.order.updateMany({
        where: { id: orderId, status: "REFUND_PENDING" },
        data: { refundError: message.slice(0, 500) },
      });
      if (order.refundAttempts + 1 >= MAX_REFUND_ATTEMPTS) {
        console.error(`refunds: order ${orderId} needs manual attention, out of retries: ${message}`);
      }
      throw err; // BullMQ retries with backoff; the reconciler picks it up if the retries run out
    }
    await giveUp(orderId, message);
    return "failed";
  }
}

export function startRefundWorker() {
  const worker = new Worker(
    "refunds",
    async (job) => {
      const outcome = await processRefund(job.data.orderId);
      console.log(`refunds: order ${job.data.orderId} -> ${outcome}`);
    },
    // Stripe's test mode allows ~25 requests per second; stay well below it however many orders there are.
    { connection, concurrency: 5, limiter: { max: 15, duration: 1000 } }
  );
  worker.on("failed", (job, err) => console.error(`refund job ${job?.id} failed:`, err.message));
  return worker;
}

// Backup for the job queue and for lost webhooks (called every reconciliation tick).
export async function retryStuckRefunds() {
  const retryBefore = new Date(Date.now() - RETRY_AFTER_MS);
  const neverStartedBefore = new Date(Date.now() - NEVER_STARTED_AFTER_MS);

  const stuck = await prisma.order.findMany({
    where: {
      status: "REFUND_PENDING",
      refundAttempts: { lt: MAX_REFUND_ATTEMPTS },
      OR: [
        { lastRefundAttemptAt: null, refundRequestedAt: { lt: neverStartedBefore } },
        { lastRefundAttemptAt: { lt: retryBefore } },
      ],
    },
    select: { id: true },
    take: 50,
  });

  for (const { id } of stuck) {
    await processRefund(id).catch((err) => console.error(`refunds: retry failed for order ${id}:`, err.message));
  }
}

// ---- Stripe webhooks ----------------------------------------------------------------------------

export const REFUND_WEBHOOK_TYPES = new Set(["refund.created", "refund.updated", "refund.failed"]);

// Runs inside the webhook's database transaction. Returns the order that changed state, or null.
export async function applyRefundWebhook(tx, refund) {
  let orderId = refund.metadata?.orderId ?? null;
  if (!orderId) {
    const pi = idOf(refund.payment_intent);
    const found = pi ? await tx.order.findFirst({ where: { stripePaymentIntentId: pi }, select: { id: true } }) : null;
    orderId = found?.id ?? null;
  }
  if (!orderId) return null;

  if (refund.status === "succeeded") return transitionOrderToRefunded(tx, { orderId, refundId: refund.id });

  if (refund.status === "failed" || refund.status === "canceled") {
    await tx.order.updateMany({
      where: { id: orderId, status: "REFUND_PENDING" },
      data: {
        refundError: `Stripe refund ${refund.id} ${refund.status}${refund.failure_reason ? `: ${refund.failure_reason}` : ""}`.slice(0, 500),
        refundAttempts: MAX_REFUND_ATTEMPTS,
      },
    });
  }
  return null; // pending: nothing to do yet
}

// charge.refunded fires when a charge is (partially) refunded. Only a full refund completes the order.
export async function applyChargeRefunded(tx, charge) {
  const pi = idOf(charge.payment_intent);
  if (!pi || charge.refunded !== true) return null;
  const order = await tx.order.findFirst({ where: { stripePaymentIntentId: pi, status: "REFUND_PENDING" }, select: { id: true } });
  return order ? transitionOrderToRefunded(tx, { orderId: order.id }) : null;
}
