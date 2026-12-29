import express from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { parseOr400, publicUser, wrap } from "../http.js";
import { requireGatewayAuth, requireRole } from "../gatewayAuth.js";
import { enqueueEmail } from "../mailQueue.js";

const router = express.Router();
router.use(requireGatewayAuth, requireRole("ADMIN"));

// The role in the JWT can be up to one access-token lifetime old, so confirm
// against the database before allowing any admin action.
router.use(
  wrap(async (req, res, next) => {
    const admin = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { role: true } });
    if (admin?.role !== "ADMIN") return res.status(403).json({ error: "Forbidden" });
    next();
  })
);

const listSchema = z.object({
  status: z.enum(["PENDING", "APPROVED", "REJECTED"]).default("PENDING"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const userIdSchema = z.string().uuid();
const rejectSchema = z.object({ reason: z.string().trim().max(300).optional() });

router.get(
  "/organizer-applications",
  wrap(async (req, res) => {
    const q = parseOr400(listSchema, req.query, res);
    if (!q) return;

    const users = await prisma.user.findMany({
      where: { organizerStatus: q.status },
      orderBy: { organizerAppliedAt: "asc" },
      take: q.limit,
      select: {
        id: true,
        email: true,
        organizerName: true,
        organizerNote: true,
        organizerStatus: true,
        organizerAppliedAt: true,
        organizerReviewedAt: true,
        emailVerified: true,
      },
    });
    res.json({ applications: users });
  })
);

router.post(
  "/organizers/:userId/approve",
  wrap(async (req, res) => {
    const id = userIdSchema.safeParse(req.params.userId);
    if (!id.success) return res.status(400).json({ error: "Invalid user id" });

    // Conditional update so approving twice (or approving a non-applicant) is a clean 409.
    const { count } = await prisma.user.updateMany({
      where: { id: id.data, role: "USER", organizerStatus: "PENDING" },
      data: {
        role: "ORGANIZER",
        organizerStatus: "APPROVED",
        organizerReviewedAt: new Date(),
        organizerReviewNote: null,
      },
    });
    if (count === 0) return res.status(409).json({ error: "No pending application for this user" });

    const user = await prisma.user.findUnique({ where: { id: id.data } });
    await enqueueEmail("auth.organizer_decision", {
      email: user.email,
      approved: true,
      organizerName: user.organizerName,
    });
    res.json({ user: publicUser(user) });
  })
);

router.post(
  "/organizers/:userId/reject",
  wrap(async (req, res) => {
    const id = userIdSchema.safeParse(req.params.userId);
    if (!id.success) return res.status(400).json({ error: "Invalid user id" });
    const body = parseOr400(rejectSchema, req.body, res);
    if (!body) return;

    const { count } = await prisma.user.updateMany({
      where: { id: id.data, role: "USER", organizerStatus: "PENDING" },
      data: {
        organizerStatus: "REJECTED",
        organizerReviewedAt: new Date(),
        organizerReviewNote: body.reason ?? null,
      },
    });
    if (count === 0) return res.status(409).json({ error: "No pending application for this user" });

    const user = await prisma.user.findUnique({ where: { id: id.data } });
    await enqueueEmail("auth.organizer_decision", {
      email: user.email,
      approved: false,
      organizerName: user.organizerName,
      note: body.reason,
    });
    res.json({ user: publicUser(user) });
  })
);

export default router;
