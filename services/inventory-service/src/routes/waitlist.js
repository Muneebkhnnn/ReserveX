import express from "express";
import { z } from "zod";
import { HttpError, idParam, parseOr400, wrap } from "../http.js";
import { requireGatewayAuth } from "../gatewayAuth.js";
import { getWaitlistEntry, joinWaitlist, leaveWaitlist } from "../waitlist.js";

// Customer routes, reached through the gateway as /api/waitlist/:eventId.
const router = express.Router();
router.use(requireGatewayAuth);

function who(req) {
  const parsed = idParam.safeParse(req.params.eventId);
  if (!parsed.success) throw new HttpError(404, "Event not found", { code: "EVENT_NOT_FOUND" });
  return { eventId: parsed.data, userId: req.auth.userId };
}

const joinSchema = z.object({ quantity: z.number().int().min(1).max(20).default(1) }).strict();

router.post(
  "/:eventId",
  wrap(async (req, res) => {
    const body = parseOr400(joinSchema, req.body, res);
    if (!body) return;
    const { created, entry } = await joinWaitlist({ ...who(req), ...body });
    res.status(created ? 201 : 200).json({ entry });
  })
);

router.get("/:eventId", wrap(async (req, res) => res.json({ entry: await getWaitlistEntry(who(req)) })));

router.delete(
  "/:eventId",
  wrap(async (req, res) => {
    await leaveWaitlist(who(req));
    res.status(204).end();
  })
);

export default router;
