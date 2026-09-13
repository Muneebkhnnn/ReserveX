import express from "express";
import { Worker } from "bullmq";
import Redis from "ioredis";
import dotenv from "dotenv";
import { Resend } from "resend";

dotenv.config();

const connection = new Redis(process.env.REDIS_URL || "redis://redis:6379", {
  maxRetriesPerRequest: null, // required by BullMQ's blocking connection usage
});

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM_ADDRESS = process.env.RESEND_FROM_EMAIL || "onboarding@resend.dev";

const worker = new Worker(
  "notifications",
  async (job) => {
    console.log(`Processing ${job.name}`, job.data);

    if (job.name === "order.created") {
      console.log(`Reservation started for order ${job.data.orderId} (no email sent)`);
      return;
    }

    if (job.name === "order.paid") {
      const { orderId, ticketId, email } = job.data;

      if (!email) {
        console.warn(`No email on file for order ${orderId}, skipping send`);
        return;
      }

      if (process.env.SIMULATE_NOTIFICATION_FAILURES === "true" && Math.random() < 0.1) {
        throw new Error("Simulated transient failure");
      }

      const { error } = await resend.emails.send({
        from: FROM_ADDRESS,
        to: email,
        subject: "Your ticket is confirmed",
        html: `<p>Your order <strong>${orderId}</strong> for ticket <strong>${ticketId}</strong> is confirmed. See you there!</p>`,
      });

      /// Throwing err triggers BullMQ to retry with exponential backoff.
      if (error) throw new Error(`Resend error: ${error.message || JSON.stringify(error)}`);

      console.log(`Confirmation email sent for order ${orderId}`);
      return;
    }

    console.log(`Unhandled job type: ${job.name}`);
  },
  { connection, concurrency: 5 }
);

worker.on("failed", (job, err) => console.error(`Job ${job.id} failed: ${err.message}`));
worker.on("completed", (job) => console.log(`Job ${job.id} completed`));

const app = express();
app.get("/health", (req, res) => res.json({ status: "ok" }));
const PORT = process.env.PORT || 4004;
app.listen(PORT, () => console.log(`notification-service listening on ${PORT}`));
