// Telling buyers that their event moved. Two background steps, both safe to run on several instances and to
// repeat:
//
//   1. buildNotices: edits that arrived via POST /internal/events/updated sit in EventChange. Once an event has had
//      no new edit for EVENT_UPDATE_DEBOUNCE_MS (default 5 minutes) they are merged into one EventNotice: for each
//      field the oldest "from" and the newest "to"; a field that ended up where it started is dropped, and if
//      nothing is left (the organizer changed it back) nobody is bothered.
//   2. fanOutNotices: for each notice, batches of PAID orders (placed before the first change, so people who
//      bought after the new details were visible are not told about a change they never saw) become
//      `order.event_updated` outbox events, which the relay turns into emails (looking up addresses, retrying
//      while auth-service is down). The batch and the cursor move forward in one transaction.
//
// A notice for an event that has been cancelled in the meantime is dropped: those buyers get the cancellation
// and refund emails instead.
import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const TICK_MS = 5000;
const BATCH = 200;
const debounceMs = () => Math.max(0, Number(process.env.EVENT_UPDATE_DEBOUNCE_MS ?? 5 * 60 * 1000));
const FIELDS = ["startsAt", "endsAt", "venue"];

export async function recordEventChange({ updateId, eventId, eventName, changedAt, changes }) {
  await prisma.$executeRaw`
    INSERT INTO "EventChange" (id, "eventId", "eventName", "changedAt", changes, "receivedAt")
    VALUES (${updateId}, ${eventId}, ${eventName}, ${changedAt.toISOString()}::timestamp, ${JSON.stringify(changes)}::jsonb, ${new Date().toISOString()}::timestamp)
    ON CONFLICT (id) DO NOTHING`;
}

// rows are ordered oldest first
export function mergeChanges(rows) {
  const merged = {};
  for (const row of rows) {
    for (const f of FIELDS) {
      const c = row.changes[f];
      if (!c) continue;
      merged[f] = merged[f] ? { from: merged[f].from, to: c.to } : { from: c.from, to: c.to };
    }
  }
  for (const f of FIELDS) if (merged[f] && merged[f].from === merged[f].to) delete merged[f];
  return merged;
}

async function buildNotices() {
  const cutoff = new Date(Date.now() - debounceMs());
  const quiet = await prisma.$queryRaw`
    SELECT "eventId" FROM "EventChange"
    WHERE "processedAt" IS NULL
    GROUP BY "eventId"
    HAVING MAX("receivedAt") < ${cutoff.toISOString()}::timestamp
    LIMIT 50`;

  for (const { eventId } of quiet) {
    await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw`
        SELECT id, "eventName", "changedAt", changes FROM "EventChange"
        WHERE "eventId" = ${eventId} AND "processedAt" IS NULL
        ORDER BY "changedAt", id
        FOR UPDATE SKIP LOCKED`;
      if (rows.length === 0) return; // another instance has it

      const merged = mergeChanges(rows);
      const now = new Date();
      const noticeId = Object.keys(merged).length ? randomUUID() : null;
      if (noticeId) {
        await tx.$executeRaw`
          INSERT INTO "EventNotice" (id, "eventId", "eventName", "changedAt", changes, "createdAt")
          VALUES (${noticeId}, ${eventId}, ${rows[rows.length - 1].eventName}, ${new Date(rows[0].changedAt).toISOString()}::timestamp,
                  ${JSON.stringify(merged)}::jsonb, ${now.toISOString()}::timestamp)`;
      }
      await tx.$executeRaw`
        UPDATE "EventChange" SET "processedAt" = ${now.toISOString()}::timestamp, "noticeId" = ${noticeId}
        WHERE id = ANY(${rows.map((r) => r.id)}::text[])`;
    });
  }
}

// One batch of one notice. Returns true if there may be more to do.
async function fanOutBatch(noticeId) {
  return prisma.$transaction(async (tx) => {
    const [notice] = await tx.$queryRaw`
      SELECT id, "eventId", "eventName", "changedAt", changes, cursor FROM "EventNotice"
      WHERE id = ${noticeId} AND "completedAt" IS NULL FOR UPDATE SKIP LOCKED`;
    if (!notice) return false; // finished, or being handled by another instance

    const done = () => tx.$executeRaw`UPDATE "EventNotice" SET "completedAt" = ${new Date().toISOString()}::timestamp WHERE id = ${noticeId}`;

    const [cancelled] = await tx.$queryRaw`SELECT 1 AS x FROM "CancelledEvent" WHERE "eventId" = ${notice.eventId}`;
    if (cancelled) { await done(); return false; }

    const orders = await tx.$queryRaw`
      SELECT id, "userId", quantity FROM "Order"
      WHERE "eventId" = ${notice.eventId} AND status = 'PAID'
        AND ("paidAt" IS NULL OR "paidAt" < ${new Date(notice.changedAt).toISOString()}::timestamp)
        AND id > ${notice.cursor}
      ORDER BY id LIMIT ${BATCH}::int`;

    if (orders.length > 0) {
      await tx.outboxEvent.createMany({
        data: orders.map((o) => ({
          eventType: "order.event_updated",
          payload: { orderId: o.id, userId: o.userId, eventId: notice.eventId, eventName: notice.eventName, quantity: o.quantity, changes: notice.changes, noticeId },
        })),
      });
      await tx.$executeRaw`UPDATE "EventNotice" SET cursor = ${orders[orders.length - 1].id} WHERE id = ${noticeId}`;
    }
    if (orders.length < BATCH) { await done(); return false; }
    return true;
  }, { timeout: 30_000 });
}

async function fanOutNotices() {
  const open = await prisma.$queryRaw`SELECT id FROM "EventNotice" WHERE "completedAt" IS NULL ORDER BY "createdAt" LIMIT 5`;
  for (const { id } of open) {
    for (let i = 0; i < 50 && (await fanOutBatch(id)); i++); // up to 10,000 buyers per tick, the next tick continues
  }
}

export async function processEventNotices() {
  await buildNotices();
  await fanOutNotices();
}

export function startEventNoticeWorker() {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await processEventNotices();
    } catch (err) {
      console.error("eventNotices error:", err.message);
    } finally {
      running = false;
    }
  }, TICK_MS);
  console.log("event notice worker started");
}
