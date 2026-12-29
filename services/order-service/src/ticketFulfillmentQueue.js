import { Queue, Worker } from "bullmq";
import { connection } from "./queue.js"; 
import { callInventoryOrThrow } from "./internalClient.js";

export const ticketFulfillmentQueue = new Queue("ticket-fulfillment", { connection });

export function startTicketFulfillmentWorker() {
  const worker = new Worker(
    "ticket-fulfillment",
    async (job) => {
      const { userId } = job.data;
      // Jobs queued before multi-ticket orders carry a single ticketId.
      const ticketIds = job.data.ticketIds ?? (job.data.ticketId ? [job.data.ticketId] : []);

      if (job.name === "sell") {
        await callInventoryOrThrow("/bookings/sell", { userId, ticketIds });
        console.log(`ticket-fulfillment: sold ${ticketIds.length} ticket(s)`);
        return;
      }

      if (job.name === "release") {
        await callInventoryOrThrow("/bookings/release", { userId, ticketIds });
        console.log(`ticket-fulfillment: released ${ticketIds.length} ticket(s)`);
        return;
      }

      console.log(`ticket-fulfillment: unhandled job type ${job.name}`);
    },
    { connection, concurrency: 5 }
  );

  worker.on("failed", (job, err) =>
    console.error(`ticket-fulfillment job ${job?.id} (${job?.name}) failed:`, err.message)
  );

  return worker;
}
