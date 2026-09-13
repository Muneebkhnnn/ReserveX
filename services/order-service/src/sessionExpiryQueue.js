/*When a user starts payment, give them 10 minutes to complete it. After 10 minutes, automatically tell Stripe to expire the Checkout Session.

It does not directly mark the order as failed or release the ticket.

*/
import { Queue, Worker } from "bullmq";
import { PrismaClient } from "@prisma/client";
import { connection } from "./queue.js"; 
import { stripe } from "./stripe.js";

const prisma = new PrismaClient();


export const PAYMENT_TIMEOUT_MS = 10 * 60 * 1000; 

export const sessionExpiryQueue = new Queue("session-expiry", { connection });

// Called from POST /:id/pay right after the Checkout Session is created.
export async function scheduleSessionExpiry({ orderId, stripeCheckoutSessionId }) {
  await sessionExpiryQueue.add(
    "expire-session",
    { orderId, stripeCheckoutSessionId },
    {
      delay: PAYMENT_TIMEOUT_MS,
      jobId: orderId, 
      removeOnComplete: true,
      removeOnFail: true, //exhausted its retries ? finally fails
      attempts: 3,
      backoff: { type: "fixed", delay: 2000 },
    }
  );
}

//already resolved (PAID or FAILED) then remove it from sessionExpiryQueue
export async function cancelSessionExpiry(orderId) {
  try {
    const job = await sessionExpiryQueue.getJob(orderId);
    if (job) await job.remove();
  } catch (err) {
    console.error("failed to cancel session-expiry job:", err);
  }
}

export function startSessionExpiryWorker() {
  const worker = new Worker(
    "session-expiry",
    async (job) => {
      const { orderId, stripeCheckoutSessionId } = job.data;

      const order = await prisma.order.findUnique({ where: { id: orderId } });
      if (!order || order.status !== "PENDING") {
        console.log(`session-expiry: order ${orderId} already ${order?.status ?? "gone"}, skipping`);
        return;
      }

      try {
        await stripe.checkout.sessions.expire(stripeCheckoutSessionId);
        // expire the session and let the webhook or reconciliation mark the order as FAILED and release the ticket
        console.log(`session-expiry: expired Stripe session for order ${orderId} (10 min payment timeout)`);
      } catch (err) {
        // similar to reconciliation, expire() can fail if the user paid concurrently with this worker. Re-read the order to see if it resolved in the meantime.
        const recheck = await prisma.order.findUnique({ where: { id: orderId } });
        if (recheck && recheck.status !== "PENDING") {
          console.log(`session-expiry: order ${orderId} resolved concurrently, ignoring expire error`);
          return;
        }
        throw err; //let BullMQ retry/alert
      }
    },
    { connection, concurrency: 5 }
  );

  worker.on("failed", (job, err) =>
    console.error(`session-expiry job ${job?.id} failed:`, err.message)
  );

  return worker;
}
