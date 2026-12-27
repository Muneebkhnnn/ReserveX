// Sales numbers for the organizer's dashboard (inventory-service merges them with its ticket counts).
//
// Vocabulary used in the responses:
//   "paid" orders   = every order that was ever paid: status PAID, REFUND_PENDING or REFUNDED.
//   gross revenue   = what buyers paid for those orders.
//   net revenue     = gross - refunded - refund pending (money that is, or is about to be, back with the buyers).
//   conversion rate = paid orders / orders that reached an outcome (paid + FAILED + cancelled by the customer).
//                     Still-PENDING orders are not counted yet, and orders cancelled because the organizer
//                     cancelled the event are not the buyer's decision, so they are left out too.
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export const MAX_SERIES_POINTS = 500;
const BUCKET_MS = { hour: 3600_000, day: 86_400_000 };

export class StatsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const truncate = (date, bucket) => {
  const d = new Date(date);
  if (bucket === "day") d.setUTCHours(0, 0, 0, 0);
  else d.setUTCMinutes(0, 0, 0);
  return d;
};

const rate = (num, den) => (den > 0 ? Math.round((num / den) * 10000) / 10000 : null);

// One row per event that has paid orders. Used for a single event and for the host's overview.
async function salesRows(eventIds) {
  if (eventIds.length === 0) return [];
  return prisma.$queryRaw`
    SELECT "eventId",
           COUNT(*)::int AS "paidOrders",
           COALESCE(SUM(quantity), 0)::int AS "ticketsSold",
           COALESCE(SUM(quantity) FILTER (WHERE status IN ('REFUND_PENDING', 'REFUNDED')), 0)::int AS "ticketsRefunded",
           COALESCE(SUM("amountCents"), 0)::bigint AS gross,
           (COALESCE(SUM("amountCents") FILTER (WHERE status = 'REFUNDED'), 0)
            + COALESCE(SUM("externalRefundCents") FILTER (WHERE status = 'PAID'), 0))::bigint AS refunded,
           COALESCE(SUM("amountCents") FILTER (WHERE status = 'REFUND_PENDING'), 0)::bigint AS "refundPending"
    FROM "Order"
    WHERE "eventId" = ANY(${eventIds}::text[]) AND status IN ('PAID', 'REFUND_PENDING', 'REFUNDED')
    GROUP BY "eventId"`;
}

function toSales(row) {
  const gross = Number(row?.gross ?? 0);
  const refunded = Number(row?.refunded ?? 0);
  const refundPending = Number(row?.refundPending ?? 0);
  const paidOrders = row?.paidOrders ?? 0;
  return {
    paidOrders,
    ticketsSold: row?.ticketsSold ?? 0,
    ticketsRefunded: row?.ticketsRefunded ?? 0,
    grossRevenueCents: gross,
    refundedCents: refunded,
    refundPendingCents: refundPending,
    netRevenueCents: gross - refunded - refundPending,
    averageOrderCents: paidOrders > 0 ? Math.round(gross / paidOrders) : null,
  };
}

// { [eventId]: sales } for up to a few hundred events at once (the host's overview page).
export async function salesTotals(eventIds) {
  const rows = new Map((await salesRows(eventIds)).map((r) => [r.eventId, r]));
  return Object.fromEntries(eventIds.map((id) => [id, toSales(rows.get(id))]));
}

async function funnel(eventId) {
  const rows = await prisma.$queryRaw`
    SELECT status::text AS status, COALESCE("closedReason", '') AS reason, COUNT(*)::int AS orders
    FROM "Order" WHERE "eventId" = ${eventId}
    GROUP BY 1, 2`;

  const f = { totalOrders: 0, pending: 0, paid: 0, refundPending: 0, refunded: 0, failed: 0, cancelled: 0, failedReasons: {}, cancelledReasons: {} };
  let cancelledByOrganizer = 0;
  for (const { status, reason, orders } of rows) {
    f.totalOrders += orders;
    if (status === "PENDING") f.pending += orders;
    else if (status === "PAID") f.paid += orders;
    else if (status === "REFUND_PENDING") f.refundPending += orders;
    else if (status === "REFUNDED") f.refunded += orders;
    else if (status === "FAILED") {
      f.failed += orders;
      if (reason) f.failedReasons[reason] = (f.failedReasons[reason] ?? 0) + orders;
    } else if (status === "CANCELLED") {
      f.cancelled += orders;
      if (reason) f.cancelledReasons[reason] = (f.cancelledReasons[reason] ?? 0) + orders;
      if (reason === "EVENT_CANCELLED") cancelledByOrganizer += orders;
    }
  }
  const everPaid = f.paid + f.refundPending + f.refunded;
  const resolved = everPaid + f.failed + (f.cancelled - cancelledByOrganizer);
  return { ...f, conversionRate: rate(everPaid, resolved) };
}

// Paid orders per hour or day (UTC), zero-filled so a chart can plot it directly.
async function series(eventId, { bucket, from, to }) {
  let start = from;
  if (!start) {
    const [first] = await prisma.$queryRaw`SELECT MIN("paidAt") AS first FROM "Order" WHERE "eventId" = ${eventId}`;
    if (!first?.first) return { bucket, from: null, to: null, points: [] }; // nothing paid yet
    start = new Date(first.first);
  }
  const end = to ?? new Date();
  start = truncate(start, bucket);
  if (!(start < end)) throw new StatsError("INVALID_RANGE", "`from` must be before `to`");

  const pointCount = Math.ceil((end - start) / BUCKET_MS[bucket]);
  if (pointCount > MAX_SERIES_POINTS) {
    throw new StatsError("RANGE_TOO_LARGE", `That range has ${pointCount} ${bucket} buckets; the limit is ${MAX_SERIES_POINTS}. Use a shorter range${bucket === "hour" ? " or the day bucket" : ""}.`);
  }

  // ISO strings with an explicit ::timestamp cast: the column is UTC without a time zone.
  const rows = await prisma.$queryRaw`
    SELECT date_trunc(${bucket}::text, "paidAt") AS start,
           COUNT(*)::int AS orders,
           COALESCE(SUM(quantity), 0)::int AS tickets,
           COALESCE(SUM("amountCents"), 0)::bigint AS revenue
    FROM "Order"
    WHERE "eventId" = ${eventId} AND "paidAt" IS NOT NULL
      AND "paidAt" >= ${start.toISOString()}::timestamp AND "paidAt" < ${end.toISOString()}::timestamp
    GROUP BY 1`;
  const byStart = new Map(rows.map((r) => [new Date(r.start).toISOString(), r]));

  const points = [];
  for (let t = start.getTime(); t < end.getTime(); t += BUCKET_MS[bucket]) {
    const key = new Date(t).toISOString();
    const r = byStart.get(key);
    points.push({ start: key, orders: r?.orders ?? 0, tickets: r?.tickets ?? 0, revenueCents: Number(r?.revenue ?? 0) });
  }
  return { bucket, from: start.toISOString(), to: end.toISOString(), points };
}

export async function eventStats(eventId, { bucket = "day", from = null, to = null } = {}) {
  const totals = await salesTotals([eventId]);
  return {
    eventId,
    sales: totals[eventId],
    funnel: await funnel(eventId),
    series: await series(eventId, { bucket, from, to }),
    generatedAt: new Date().toISOString(),
  };
}
