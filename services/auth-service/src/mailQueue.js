import { Queue } from "bullmq";
import Redis from "ioredis";
import { config } from "./config.js";

const connection = new Redis(config.redisUrl, {
  maxRetriesPerRequest: null, // required by BullMQ
});
connection.on("error", (err) => console.error("mailQueue redis error:", err.message));

// Same queue the order-service publishes to; notification-service owns all email sending.
const notificationQueue = new Queue("notifications", { connection });

// Best effort: a Redis outage must not turn registration / password reset into a 500.
// The user can always request another email.
export async function enqueueEmail(name, data) {
  try {
    await notificationQueue.add(name, data, {
      attempts: 5,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: true, // payloads can contain single-use tokens
      removeOnFail: 500,
    });
    return true;
  } catch (err) {
    console.error(`enqueueEmail(${name}) failed:`, err.message);
    return false;
  }
}
