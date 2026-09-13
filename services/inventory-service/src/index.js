import express from "express";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";
import { withLock } from "./lock.js";

dotenv.config();
const app = express();
app.use(express.json());
const prisma = new PrismaClient();

const RESERVATION_HOLD_MS = 2 * 60 * 1000; 

// The sweep is a cleanup mechanism only, which makes ticket available again if payment hasnt started and 2 mins have been passed
// endpoint in order-service independently re-checks reservedUntil every time,
// so an un-swept expired reservation still gets rejected at payment time.

const SWEEP_INTERVAL_MS = 15 * 1000;

const INTERNAL_SECRET = process.env.INTERNAL_SERVICE_SECRET;

function requireInternalSecret(req, res, next) {
  const provided = req.headers["x-internal-secret"];
  if (!INTERNAL_SECRET || provided !== INTERNAL_SECRET) {
    return res.status(403).json({ error: "Forbidden" });
  }
  next();
}

// Double-protection against overselling:
// 1) Redis serializes requests for the same ticket and reduces contention. serializes means to process tasks, commands, or transactions strictly one after another in a single line instead of running them at the same time
// 2) PostgreSQL transaction + SELECT ... FOR UPDATE is the correctness guarantee.
// If Redis is unavailable, withLock falls back to the database transaction.

app.post("/tickets/:id/reserve", async (req, res) => {
  const { id } = req.params;
  const { userId } = req.body || {};

  if (!userId) {
    return res.status(400).json({ error: "userId is required" });
  }

  try {
    const ticket = await withLock(`ticket:${id}`, 5000, async () => {
      return prisma.$transaction(async (tx) => { 
        const rows = await tx.$queryRaw`
          SELECT * FROM "Ticket" WHERE id = ${id} FOR UPDATE
        `;

        const row = rows[0];

        if (!row) {
          const err = new Error("Ticket not found");
          err.code = "NOT_FOUND"; 
          throw err;
        }

        if (row.status !== "AVAILABLE") {
          const err = new Error("Ticket already reserved or sold");
          err.code = "UNAVAILABLE"; 
          throw err;
        }

        return tx.ticket.update({
          where: { id, version: row.version }, // optimistic guard in addition to the row lock
          data: {
            status: "RESERVED",
            version: { increment: 1 },
            reservedBy: userId,
            reservedUntil: new Date(Date.now() + RESERVATION_HOLD_MS),
            paymentStatus: "NONE",
          },
        });
      });
    });

    res.json({ ticket });

  } catch (err) {
  if (err.code === "LOCK_BUSY")
    return res.status(409).json({ error: "Ticket is being processed, try again" });

  if (err.code === "NOT_FOUND")
    return res.status(404).json({ error: err.message });

  if (err.code === "UNAVAILABLE")
    return res.status(409).json({ error: err.message });

  if (err.code === "P2025")
    return res.status(409).json({
      error: "Ticket was updated by another request. Please try again."
    });

  console.error(err);
  res.status(500).json({ error: "Internal error" });
}
});

app.get("/tickets/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const ticket = await prisma.ticket.findUnique({
      where: { id },
      include: { event: { select: { id: true, name: true, price: true } } },
    });
    if (!ticket) return res.status(404).json({ error: "Ticket not found" });
    res.json({ ticket });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});


app.post("/tickets/:id/mark-pending", requireInternalSecret, async (req, res) => {
  const { id } = req.params;
  const { userId, paymentExpiresAt } = req.body || {};

  if (!userId) return res.status(400).json({ error: "userId is required" });
  if (!paymentExpiresAt) return res.status(400).json({ error: "paymentExpiresAt is required" });

  try {
    const result = await prisma.ticket.updateMany({
      where: {
        id,
        status: "RESERVED",
        reservedBy: userId,
        reservedUntil: { gt: new Date() },
      },
      data: {
        paymentStatus: "PENDING",
        paymentStartedAt: new Date(),
        paymentExpiresAt: new Date(paymentExpiresAt),
      },
    });

    if (result.count === 0) {
      return res.status(409).json({ error: "Reservation expired. Please select the ticket again." });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// called ONLY by order-service after the Stripe webhook to confirm payment
// Idempotent: replaying the same sell (e.g. Stripe redelivers the webhook)
// is a safe no-op once the ticket is already SOLD.
app.post("/tickets/:id/sell", requireInternalSecret, async (req, res) => {
  const { id } = req.params;
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: "userId is required" });

  try {
    const result = await prisma.ticket.updateMany({
      where: { id, status: "RESERVED", reservedBy: req.body?.userId },
      data: {
        status: "SOLD",
        paymentStatus: "PAID",
        reservedUntil: null,
        paymentStartedAt: null,
        paymentExpiresAt: null,
      },
    });

    if (result.count === 0) {
      const ticket = await prisma.ticket.findUnique({ where: { id } });
      if (ticket?.status === "SOLD") {
        // already sold due to most likely a redelivered webhook, which treat as success
        return res.json({ ok: true, alreadySold: true });
      }
      return res.status(409).json({ error: "Ticket was not in a reserved state" });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

// called ONLY by order-service when a payment fails or a
// Stripe Checkout Session expires. Releases the hold back to AVAILABLE.
// Idempotent for the same reason as /sell.

app.post("/tickets/:id/release", requireInternalSecret, async (req, res) => {
  const { id } = req.params;
  const { userId } = req.body || {};
  if (!userId) return res.status(400).json({ error: "userId is required" });

  try {
    const result = await prisma.ticket.updateMany({
      where: { id, status: "RESERVED", reservedBy: userId },
      data: {
        status: "AVAILABLE",
        reservedBy: null,
        reservedUntil: null,
        paymentStatus: "NONE",
        paymentStartedAt: null,
        paymentExpiresAt: null,
      },
    });

    if (result.count === 0) {
      const ticket = await prisma.ticket.findUnique({ where: { id } });
      if (ticket?.status === "AVAILABLE") {
        return res.json({ ok: true, alreadyReleased: true });
      }
      return res.status(409).json({ error: "Ticket was not in a reserved state" });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal error" });
  }
});

setInterval(async () => {
  const now = new Date();
  try {
    const expiredUninitiatedReservations = await prisma.ticket.updateMany({
      where: { status: "RESERVED", paymentStatus: "NONE", reservedUntil: { lt: now } },
      data: {
        status: "AVAILABLE",
        reservedBy: null,
        reservedUntil: null,
        paymentStatus: "NONE",
        paymentStartedAt: null,
        paymentExpiresAt: null,
      },
    });
    if (expiredUninitiatedReservations.count) console.log(`Sweep: released ${expiredUninitiatedReservations.count} unpaid, expired reservation(s)`);
  } catch (err) {
    console.error("reservation sweep error:", err);
  }
}, SWEEP_INTERVAL_MS);

app.get("/health", (req, res) => res.json({ status: "ok" }));

const PORT = process.env.PORT || 4002;
app.listen(PORT, () => console.log(`inventory-service listening on ${PORT}`));
