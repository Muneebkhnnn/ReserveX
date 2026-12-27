import express from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { parseOr400, publicUser, wrap } from "../http.js";
import { requireGatewayAuth } from "../gatewayAuth.js";

const router = express.Router();
router.use(requireGatewayAuth);

const applySchema = z.object({
  organizerName: z.string().trim().min(2).max(80),
  note: z.string().trim().max(500).optional(),
});

// A regular user applies to host events. An admin approves (see routes/admin.js).
router.post(
  "/apply",
  wrap(async (req, res) => {
    const data = parseOr400(applySchema, req.body, res);
    if (!data) return;

    const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
    if (!user) return res.status(404).json({ error: "User not found" });

    if (user.role !== "USER") return res.status(409).json({ error: "You can already host events" });
    if (user.organizerStatus === "PENDING") {
      return res.status(409).json({ error: "Your application is already pending review" });
    }
    if (config.requireEmailVerification && !user.emailVerified) {
      return res.status(403).json({ error: "Please verify your email first", code: "EMAIL_NOT_VERIFIED" });
    }

    const updated = await prisma.user.update({
      where: { id: user.id },
      data: {
        organizerStatus: "PENDING",
        organizerName: data.organizerName,
        organizerNote: data.note ?? null,
        organizerAppliedAt: new Date(),
        organizerReviewedAt: null,
        organizerReviewNote: null,
      },
    });
    res.json({ user: publicUser(updated) });
  })
);

export default router;
