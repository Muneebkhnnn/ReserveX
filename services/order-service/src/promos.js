// Promo codes. order-service owns them because "how often has this been used" must be decided in the same
// transaction that creates the order. inventory-service checks that the caller owns the event, then forwards.
//
// The discount is per ticket, so unitPriceCents * quantity = amountCents still holds and /pay needs no change.
// One order = one use. A use is given back when the order ends FAILED or CANCELLED (orderTransitions.js).
import express from "express";
import { z } from "zod";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

export const MIN_CHARGE_CENTS = 50; // Stripe's minimum for a USD payment
const LIVE_STATUSES = ["PENDING", "PAID", "REFUND_PENDING", "REFUNDED"];

export class PromoError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const invalid = () => new PromoError("PROMO_INVALID", "This promo code is not valid for this event");
const exhausted = () => new PromoError("PROMO_EXHAUSTED", "This promo code has been fully used");
const userLimit = () => new PromoError("PROMO_LIMIT_REACHED", "You have already used this promo code");

export const normalizeCode = (code) => code.trim().toUpperCase();

const usesBy = (client, promoCodeId, userId) =>
  client.order.count({ where: { promoCodeId, userId, status: { in: LIVE_STATUSES } } });

// Read-only check BEFORE any ticket is held, so a dead code costs inventory nothing. Not authoritative.
export async function precheckPromo({ eventId, code, userId }) {
  const promo = await prisma.promoCode.findFirst({ where: { eventId, code } });
  const now = new Date();
  if (!promo || !promo.active || (promo.startsAt && promo.startsAt > now)) throw invalid();
  if (promo.endsAt && promo.endsAt <= now) throw new PromoError("PROMO_EXPIRED", "This promo code has expired");
  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) throw exhausted();
  if ((await usesBy(prisma, promo.id, userId)) >= promo.perUserLimit) throw userLimit();
}

// Authoritative. Must run inside the transaction that creates the order. The UPDATE both checks and counts the
// use, and keeps the promo row locked until commit, so buyers of the same code go one at a time: the total
// limit cannot be overshot, and the per-user count below cannot race with the same user's second request.
export async function claimPromo(tx, { eventId, code, userId, priceCents, quantity }) {
  const [promo] = await tx.$queryRaw`
    UPDATE "PromoCode"
    SET "usedCount" = "usedCount" + 1, "updatedAt" = NOW() AT TIME ZONE 'UTC'
    WHERE "eventId" = ${eventId} AND code = ${code} AND active
      AND ("startsAt" IS NULL OR "startsAt" <= (NOW() AT TIME ZONE 'UTC'))
      AND ("endsAt" IS NULL OR "endsAt" > (NOW() AT TIME ZONE 'UTC'))
      AND ("maxUses" IS NULL OR "usedCount" < "maxUses")
    RETURNING id, code, "discountType"::text AS "discountType", value, "perUserLimit"`;
  // the pre-check passed a moment ago, so this is almost always the last use having just been taken
  if (!promo) throw exhausted();
  if ((await usesBy(tx, promo.id, userId)) >= promo.perUserLimit) throw userLimit();

  const off = promo.discountType === "PERCENT" ? Math.floor((priceCents * promo.value) / 100) : promo.value;
  const unitPriceCents = priceCents - off;
  if (off <= 0 || unitPriceCents <= 0 || unitPriceCents * quantity < MIN_CHARGE_CENTS) {
    throw new PromoError("PROMO_NOT_APPLICABLE", "This promo code cannot be applied to this order");
  }
  return { unitPriceCents, discountCents: off * quantity, promoCodeId: promo.id, promoCode: promo.code };
}

export async function releasePromo(tx, order) {
  if (!order.promoCodeId) return;
  await tx.$executeRaw`
    UPDATE "PromoCode" SET "usedCount" = "usedCount" - 1 WHERE id = ${order.promoCodeId} AND "usedCount" > 0`;
}

// ---- management (internal API for inventory-service) -------------------------------------------

const when = z.string().datetime({ offset: true }).transform((s) => new Date(s)).nullable();
const limits = {
  startsAt: when,
  endsAt: when,
  maxUses: z.number().int().min(1).max(1_000_000).nullable(),
  perUserLimit: z.number().int().min(1).max(20),
};

const createSchema = z
  .object({
    code: z.string().transform(normalizeCode).pipe(z.string().regex(/^[A-Z0-9_-]{3,32}$/, "3-32 letters, digits, - or _")),
    discountType: z.enum(["PERCENT", "FIXED"]),
    value: z.number().int().min(1).max(10_000_000), // percent, or cents off each ticket
    startsAt: limits.startsAt.optional(),
    endsAt: limits.endsAt.optional(),
    maxUses: limits.maxUses.optional(),
    perUserLimit: limits.perUserLimit.default(1),
  })
  .strict()
  .refine((p) => p.discountType !== "PERCENT" || p.value <= 99, { message: "A percentage must be 1-99", path: ["value"] });

// code, type and value are fixed once created: switch a code off and make a new one instead.
const updateSchema = z
  .object({ ...limits, active: z.boolean() })
  .partial()
  .strict()
  .refine((p) => Object.keys(p).length > 0, { message: "Nothing to change" });

const badWindow = (p) => p.startsAt && p.endsAt && p.endsAt <= p.startsAt;
const windowError = { error: "Validation failed", details: [{ field: "endsAt", message: "Must be after startsAt" }] };

const dto = (p, sales) => ({
  id: p.id,
  code: p.code,
  discountType: p.discountType,
  value: p.value,
  startsAt: p.startsAt,
  endsAt: p.endsAt,
  maxUses: p.maxUses,
  perUserLimit: p.perUserLimit,
  active: p.active,
  usedCount: p.usedCount, // includes orders still waiting for payment
  paidOrders: sales?.paidOrders ?? 0,
  discountGivenCents: sales?.discountCents ?? 0,
  createdAt: p.createdAt,
});

async function salesByCode(eventId) {
  const rows = await prisma.$queryRaw`
    SELECT "promoCodeId" AS id, COUNT(*)::int AS "paidOrders", COALESCE(SUM("discountCents"), 0)::int AS "discountCents"
    FROM "Order"
    WHERE "eventId" = ${eventId} AND "promoCodeId" IS NOT NULL AND "paidAt" IS NOT NULL
    GROUP BY "promoCodeId"`;
  return new Map(rows.map((r) => [r.id, r]));
}

const parse = (schema, req, res) => {
  const result = schema.safeParse(req.body ?? {});
  if (result.success) return result.data;
  res.status(400).json({
    error: "Validation failed",
    details: result.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })),
  });
  return null;
};

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.code === "P2002") return res.status(409).json({ error: "This event already has that code", code: "PROMO_EXISTS" });
    console.error("promo route failed:", err);
    res.status(500).json({ error: "Internal error" });
  }
};

export const promoRouter = express.Router({ mergeParams: true });

promoRouter.post(
  "/",
  handle(async (req, res) => {
    const data = parse(createSchema, req, res);
    if (!data) return;
    if (badWindow(data)) return res.status(400).json(windowError);
    const promo = await prisma.promoCode.create({ data: { ...data, eventId: req.params.eventId } });
    res.status(201).json({ promoCode: dto(promo) });
  })
);

promoRouter.get(
  "/",
  handle(async (req, res) => {
    const { eventId } = req.params;
    const [promos, sales] = await Promise.all([
      prisma.promoCode.findMany({ where: { eventId }, orderBy: [{ createdAt: "desc" }] }),
      salesByCode(eventId),
    ]);
    res.json({ promoCodes: promos.map((p) => dto(p, sales.get(p.id))) });
  })
);

promoRouter.patch(
  "/:promoId",
  handle(async (req, res) => {
    const patch = parse(updateSchema, req, res);
    if (!patch) return;
    const { eventId, promoId } = req.params;
    const existing = await prisma.promoCode.findFirst({ where: { id: promoId, eventId } });
    if (!existing) return res.status(404).json({ error: "Promo code not found" });
    if (badWindow({ ...existing, ...patch })) return res.status(400).json(windowError);
    const promo = await prisma.promoCode.update({ where: { id: promoId }, data: patch });
    res.json({ promoCode: dto(promo, (await salesByCode(eventId)).get(promoId)) });
  })
);
