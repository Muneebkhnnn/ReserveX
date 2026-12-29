// Manual organizer payouts (instead of Stripe Connect). All money is collected by the platform's Stripe account;
// an organizer asks for a withdrawal, the admin sends it by hand and records it here.
//
//   REQUESTED -> IN_PROGRESS (admin approved) -> PAID (money sent, transaction id recorded)
//   REQUESTED | IN_PROGRESS -> REJECTED       (the amount goes back to the balance)
//
// Balance = (paid sales of payable events - gross already covered by non-rejected withdrawals) - platform fee.
// "Payable" = the event ended PAYOUT_DELAY_DAYS ago and was not cancelled; inventory-service decides that, and
// from that moment it also refuses to cancel the event or move its dates, so a payable sale is never refunded
// by ReserveX later. The fee is stored on each withdrawal, so changing the rate only affects money not yet
// withdrawn.
import express from "express";
import { z } from "zod";
import { PrismaClient } from "@prisma/client";
import { callInventory, checkPassword } from "./internalClient.js";
import { decryptDetails, encryptDetails, isConfigured, maskDetails } from "./payoutCrypto.js";

const prisma = new PrismaClient();

function numberSetting(name, fallback, { max, integer = false }) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return n;
}

export const payoutSettings = () => ({
  feePercent: numberSetting("PLATFORM_FEE_PERCENT", 10, { max: 100 }),
  minimumCents: numberSetting("PAYOUT_MIN_CENTS", 1000, { max: 100_000_000, integer: true }),
});

class PayoutError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// Only err.message is logged: request bodies here hold bank details.
const handle = (fn) => async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof PayoutError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
    console.error("payouts:", err.message);
    res.status(500).json({ error: "Internal error" });
  }
};

function parse(schema, data) {
  const result = schema.safeParse(data ?? {});
  if (result.success) return result.data;
  throw new PayoutError(400, "VALIDATION_FAILED", "Validation failed", {
    details: result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
  });
}

function requireKey() {
  if (!isConfigured()) throw new PayoutError(503, "PAYOUTS_NOT_CONFIGURED", "Payouts are not configured");
}

const methodSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("PAYPAL"), email: z.string().trim().email().max(254) }).strict(),
  z.object({
    type: z.literal("UPI"),
    upiId: z.string().trim().regex(/^[\w.-]{2,200}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/, "Use a UPI ID such as name@bank"),
  }).strict(),
  z.object({
    type: z.literal("BANK"),
    accountHolder: z.string().trim().min(2).max(100),
    accountNumber: z.string().trim().regex(/^\d{9,18}$/, "Account number must be 9 to 18 digits"),
    ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Not a valid IFSC code"),
  }).strict(),
]);

// Changing where the money goes needs the password again, not just a logged-in session.
// Never answers 401: clients treat that as an expired access token and retry.
async function requirePassword(userId, password) {
  if (typeof password !== "string" || !password) {
    throw new PayoutError(400, "PASSWORD_REQUIRED", "Enter your password to change payout details");
  }
  const { status } = await checkPassword(userId, password);
  if (status === "wrong") throw new PayoutError(403, "WRONG_PASSWORD", "Wrong password");
  if (status === "locked") throw new PayoutError(429, "TOO_MANY_ATTEMPTS", "Too many wrong passwords. Try again in 15 minutes.");
  if (status !== "ok") throw new PayoutError(503, "PASSWORD_CHECK_UNAVAILABLE", "Could not check your password. Please try again.");
}

// Which of the organizer's events have sales that may be withdrawn (payable) or not yet (held).
async function organizerEvents(organizerId) {
  let answer;
  try {
    answer = await callInventory("/bookings/payout-events", { organizerId });
  } catch (err) {
    console.error("payouts: inventory-service unreachable:", err.message);
  }
  if (!answer?.ok) throw new PayoutError(503, "BALANCE_UNAVAILABLE", "Your balance is temporarily unavailable. Please try again.");
  return answer.body;
}

async function salesOf(db, eventIds) {
  if (eventIds.length === 0) return 0;
  const [row] = await db.$queryRaw`
    SELECT COALESCE(SUM(o."amountCents" - o."externalRefundCents"), 0)::bigint AS gross FROM "Order" o
    WHERE o."eventId" = ANY(${eventIds}::text[]) AND o.status = 'PAID'
      AND COALESCE(o."disputeStatus", '') NOT IN ('OPEN', 'LOST')
      AND NOT EXISTS (SELECT 1 FROM "CancelledEvent" c WHERE c."eventId" = o."eventId")`;
  return Number(row.gross);
}

async function balanceOf(db, organizerId, payableEventIds) {
  const { feePercent, minimumCents } = payoutSettings();
  const gross = await salesOf(db, payableEventIds);
  const [w] = await db.$queryRaw`
    SELECT COALESCE(SUM("grossCents"), 0)::bigint AS gross,
           COALESCE(SUM("amountCents") FILTER (WHERE status = 'PAID'), 0)::bigint AS paid,
           COALESCE(SUM("amountCents") FILTER (WHERE status IN ('REQUESTED', 'IN_PROGRESS')), 0)::bigint AS open
    FROM "PayoutRequest" WHERE "organizerId" = ${organizerId} AND status <> 'REJECTED'`;
  const unwithdrawn = gross - Number(w.gross);
  const fee = unwithdrawn > 0 ? Math.round((unwithdrawn * feePercent) / 100) : 0;
  const available = Math.max(0, unwithdrawn - fee);
  return {
    grossCents: unwithdrawn, // what a withdrawal made now would cover
    feeCents: fee,
    availableCents: available,
    pendingPayoutCents: Number(w.open),
    paidOutCents: Number(w.paid),
    feePercent,
    minimumCents,
    canWithdraw: available > 0 && available >= minimumCents,
  };
}

// How far withdrawals (paid and open) now exceed the sales behind them: a refund or chargeback came later.
async function overdrawnCents(organizerId) {
  const { payableEventIds } = await organizerEvents(organizerId);
  const { grossCents } = await balanceOf(prisma, organizerId, payableEventIds);
  return Math.max(0, -grossCents);
}

const methodDto = (m) => (m ? { type: m.type, hint: m.hint, updatedAt: m.updatedAt } : null);

const payoutDto = (p) => ({
  id: p.id,
  status: p.status,
  grossCents: p.grossCents,
  feeCents: p.feeCents,
  amountCents: p.amountCents,
  method: { type: p.methodType, hint: p.methodHint },
  requestedAt: p.createdAt,
  approvedAt: p.approvedAt,
  paidAt: p.paidAt,
  rejectedAt: p.rejectedAt,
  rejectReason: p.rejectReason,
  transactionRef: p.transactionRef,
  paidInrPaise: p.paidInrPaise,
});

const adminDto = (p) => ({ ...payoutDto(p), organizerId: p.organizerId });

const listSchema = z.object({
  status: z.enum(["REQUESTED", "IN_PROGRESS", "PAID", "REJECTED"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

async function list(query, extra, dto) {
  const q = parse(listSchema, query);
  const where = { ...extra, ...(q.status ? { status: q.status } : {}) };
  const [total, rows] = await Promise.all([
    prisma.payoutRequest.count({ where }),
    prisma.payoutRequest.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    }),
  ]);
  return { payouts: rows.map(dto), page: q.page, limit: q.limit, total };
}

// ---- organizer (/api/payouts) -----------------------------------------------------

export const organizerPayouts = express.Router();

organizerPayouts.get("/method", handle(async (req, res) => {
  const method = await prisma.payoutMethod.findUnique({ where: { organizerId: req.auth.userId } });
  res.json({ method: methodDto(method) });
}));

organizerPayouts.put("/method", handle(async (req, res) => {
  requireKey();
  // The password is taken out first: it is not part of the details and must never be stored with them.
  const { password, ...rest } = req.body ?? {};
  const details = parse(methodSchema, rest); // validated first, so a typo does not use up a password attempt
  const organizerId = req.auth.userId;
  await requirePassword(organizerId, password);
  const data = { type: details.type, encrypted: encryptDetails(organizerId, details), hint: maskDetails(details) };
  const method = await prisma.payoutMethod.upsert({ where: { organizerId }, create: { organizerId, ...data }, update: data });
  res.json({ method: methodDto(method) });
}));

organizerPayouts.get("/balance", handle(async (req, res) => {
  const organizerId = req.auth.userId;
  const events = await organizerEvents(organizerId);
  res.json({
    currency: "usd",
    ...(await balanceOf(prisma, organizerId, events.payableEventIds)),
    heldSalesCents: await salesOf(prisma, events.heldEventIds), // before the fee; not withdrawable yet
    payoutDelayDays: events.payoutDelayDays,
  });
}));

// Withdraws the whole available balance to the saved payout method.
organizerPayouts.post("/", handle(async (req, res) => {
  requireKey();
  parse(z.object({}).strict(), req.body);
  const organizerId = req.auth.userId;
  const { payableEventIds } = await organizerEvents(organizerId);

  const payout = await prisma.$transaction(async (tx) => {
    // One withdrawal at a time per organizer: a double click must not spend the same balance twice.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`payout:${organizerId}`}))`;

    const method = await tx.payoutMethod.findUnique({ where: { organizerId } });
    if (!method) throw new PayoutError(409, "PAYOUT_METHOD_REQUIRED", "Save your payout details first");

    const b = await balanceOf(tx, organizerId, payableEventIds);
    if (!b.canWithdraw) {
      throw new PayoutError(409, "BELOW_MINIMUM", "Your balance is below the minimum withdrawal", {
        availableCents: b.availableCents,
        minimumCents: b.minimumCents,
      });
    }

    const created = await tx.payoutRequest.create({
      data: {
        organizerId,
        grossCents: b.grossCents,
        feeCents: b.feeCents,
        amountCents: b.availableCents,
        // snapshot: editing the saved details later does not redirect a request already made
        methodType: method.type,
        methodEncrypted: method.encrypted,
        methodHint: method.hint,
      },
    });
    // The admin alert carries the request id and amount only.
    await tx.outboxEvent.create({
      data: {
        eventType: "payout.requested",
        payload: { payoutId: created.id, amountCents: created.amountCents, email: process.env.ADMIN_EMAIL || null },
      },
    });
    return created;
  });

  res.status(201).json({ payout: payoutDto(payout) });
}));

organizerPayouts.get("/", handle(async (req, res) => {
  res.json(await list(req.query, { organizerId: req.auth.userId }, payoutDto));
}));

// ---- admin (/api/admin/payouts) ---------------------------------------------------

export const adminPayouts = express.Router();

const notFound = () => new PayoutError(404, "NOT_FOUND", "Payout request not found");

async function find(db, id) {
  const payout = await db.payoutRequest.findUnique({ where: { id } });
  if (!payout) throw notFound();
  return payout;
}

// Conditional update, so of two simultaneous actions on one request only one wins.
async function move(db, id, from, data) {
  const { count } = await db.payoutRequest.updateMany({ where: { id, status: { in: from } }, data });
  const payout = await find(db, id);
  if (count === 0) {
    throw new PayoutError(409, "INVALID_STATE", `This request is ${payout.status}`, { status: payout.status });
  }
  return payout;
}

adminPayouts.get("/", handle(async (req, res) => {
  res.json(await list(req.query, {}, adminDto));
}));

// The only response that contains the full payout details: the admin needs them to send the money.
adminPayouts.get("/:id", handle(async (req, res) => {
  requireKey();
  const payout = await find(prisma, req.params.id);
  res.json({
    payout: {
      ...adminDto(payout),
      details: decryptDetails(payout.organizerId, payout.methodEncrypted),
      overdrawnCents: await overdrawnCents(payout.organizerId).catch(() => null), // check before sending money
    },
  });
}));

adminPayouts.post("/:id/approve", handle(async (req, res) => {
  const { organizerId, status } = await find(prisma, req.params.id);
  const over = status === "REQUESTED" ? await overdrawnCents(organizerId) : 0;
  if (over > 0) {
    throw new PayoutError(409, "BALANCE_CHANGED", "Sales were refunded or disputed after this request. Reject it so the organizer can request again.", {
      overdrawnCents: over,
    });
  }
  const payout = await move(prisma, req.params.id, ["REQUESTED"], { status: "IN_PROGRESS", approvedAt: new Date() });
  res.json({ payout: adminDto(payout) });
}));

const paidSchema = z
  .object({
    transactionRef: z.string().trim().min(4).max(100), // UTR / UPI reference / PayPal transaction id
    paidInrPaise: z.number().int().positive().max(2_000_000_000).optional(), // the INR actually sent
  })
  .strict();

adminPayouts.post("/:id/paid", handle(async (req, res) => {
  const { transactionRef, paidInrPaise } = parse(paidSchema, req.body);
  const payout = await prisma.$transaction(async (tx) => {
    const current = await find(tx, req.params.id);
    if (current.methodType !== "PAYPAL" && !paidInrPaise) {
      throw new PayoutError(400, "INR_AMOUNT_REQUIRED", "paidInrPaise is required for UPI and bank payouts");
    }
    const paid = await move(tx, current.id, ["IN_PROGRESS"], {
      status: "PAID",
      paidAt: new Date(),
      transactionRef,
      paidInrPaise: paidInrPaise ?? null,
    });
    await tx.outboxEvent.create({
      data: {
        eventType: "payout.paid",
        payload: {
          payoutId: paid.id,
          userId: paid.organizerId, // the relay looks the address up
          amountCents: paid.amountCents,
          paidInrPaise: paid.paidInrPaise,
          transactionRef,
        },
      },
    });
    return paid;
  });
  res.json({ payout: adminDto(payout) });
}));

const rejectSchema = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

adminPayouts.post("/:id/reject", handle(async (req, res) => {
  const { reason } = parse(rejectSchema, req.body);
  const payout = await prisma.$transaction(async (tx) => {
    const rejected = await move(tx, req.params.id, ["REQUESTED", "IN_PROGRESS"], {
      status: "REJECTED",
      rejectedAt: new Date(),
      rejectReason: reason,
    });
    await tx.outboxEvent.create({
      data: {
        eventType: "payout.rejected",
        payload: { payoutId: rejected.id, userId: rejected.organizerId, amountCents: rejected.amountCents, reason },
      },
    });
    return rejected;
  });
  res.json({ payout: adminDto(payout) });
}));
