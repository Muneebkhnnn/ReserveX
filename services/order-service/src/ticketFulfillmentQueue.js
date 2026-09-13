import { Queue, Worker } from "bullmq";
import { connection } from "./queue.js"; 
import { callInventoryOrThrow } from "./internalClient.js";

export const ticketFulfillmentQueue = new Queue("ticket-fulfillment", { connection });

export function startTicketFulfillmentWorker() {
  const worker = new Worker(
    "ticket-fulfillment",
    async (job) => {
      const { ticketId, userId } = job.data;

      if (job.name === "sell") {
        await callInventoryOrThrow(`/tickets/${ticketId}/sell`, { userId });
        console.log(`ticket-fulfillment: sold ticket ${ticketId}`);
        return;
      }

      if (job.name === "release") {
        await callInventoryOrThrow(`/tickets/${ticketId}/release`, { userId });
        console.log(`ticket-fulfillment: released ticket ${ticketId}`);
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
