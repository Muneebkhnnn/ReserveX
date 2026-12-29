import express from "express";
import { z } from "zod";
import { prisma } from "../db.js";
import { HttpError, idParam, parseOr400, wrap } from "../http.js";
import { CATEGORIES } from "../eventSchemas.js";
import { publicEventDto } from "../eventDto.js";
import { ticketCounts } from "../eventService.js";
import { imagesByEvent } from "../eventImages.js";
import { cachedPublic } from "../cache.js";

// Public, read-only. The gateway lets GET requests to /api/inventory through without a token.
const router = express.Router();

const isoDate = z.string().datetime({ offset: true }).transform((s) => new Date(s));
const listSchema = z.object({
  category: z.enum(CATEGORIES).optional(),
  city: z.string().trim().min(1).max(80).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

// Upcoming events that are on sale or paused. Drafts and cancelled events are not listed.
router.get(
  "/",
  wrap(async (req, res) => {
    const q = parseOr400(listSchema, req.query, res);
    if (!q) return;

    // Free-text search has too many distinct queries to be worth caching; everything else is.
    const compute = async () => {
      const now = new Date();
      const startsAt = { gte: q.from && q.from > now ? q.from : now, ...(q.to ? { lte: q.to } : {}) };
      const where = {
        status: { in: ["PUBLISHED", "PAUSED"] },
        startsAt,
        ...(q.category ? { category: q.category } : {}),
        ...(q.city ? { city: { equals: q.city, mode: "insensitive" } } : {}),
        ...(q.q
          ? {
              OR: [
                { name: { contains: q.q, mode: "insensitive" } },
                { venueName: { contains: q.q, mode: "insensitive" } },
              ],
            }
          : {}),
      };

      const [total, events] = await Promise.all([
        prisma.event.count({ where }),
        prisma.event.findMany({
          where,
          orderBy: [{ startsAt: "asc" }, { id: "asc" }],
          skip: (q.page - 1) * q.limit,
          take: q.limit,
        }),
      ]);
      const ids = events.map((e) => e.id);
      const [counts, images] = await Promise.all([ticketCounts(ids), imagesByEvent(ids)]);
      return {
        events: events.map((e) => publicEventDto(e, counts.get(e.id).available, images.get(e.id))),
        page: q.page,
        limit: q.limit,
        total,
      };
    };

    const { value, status } = q.q
      ? { value: await compute(), status: "BYPASS" }
      : await cachedPublic("list", { ...q, from: q.from?.toISOString(), to: q.to?.toISOString() }, compute);
    res.set("X-Cache", status).json(value);
  })
);

// Cancelled events stay reachable by id so people who held tickets can see what happened.
router.get(
  "/:id",
  wrap(async (req, res) => {
    const id = idParam.safeParse(req.params.id);
    if (!id.success) throw new HttpError(404, "Event not found");

    // A missing event throws (404) and is therefore never cached.
    const { value, status } = await cachedPublic("detail", id.data, async () => {
      const event = await prisma.event.findFirst({ where: { id: id.data, status: { not: "DRAFT" } } });
      if (!event) throw new HttpError(404, "Event not found");
      const [counts, images] = await Promise.all([ticketCounts([event.id]), imagesByEvent([event.id])]);
      return { event: publicEventDto(event, counts.get(event.id).available, images.get(event.id)) };
    });
    res.set("X-Cache", status).json(value);
  })
);

export default router;
