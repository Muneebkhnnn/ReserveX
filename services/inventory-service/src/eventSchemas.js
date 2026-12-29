import { z } from "zod";
import { MAX_PER_CUSTOMER_LIMIT, MAX_TICKETS_PER_EVENT } from "./limits.js";

export const CATEGORIES = ["CONCERT", "FESTIVAL", "CLUB", "HOUSE", "SPORTS", "OTHER"];
export const ARRANGEMENTS = ["STANDING", "SEATED", "MIXED"];

// ISO 8601 with an explicit offset, e.g. 2027-03-14T19:30:00+05:30 or ...Z
const dateTime = z
  .string()
  .datetime({ offset: true, message: "Use an ISO 8601 date-time with a timezone, e.g. 2027-03-14T19:30:00+05:30" })
  .transform((s) => new Date(s));

const fields = {
  title: z.string().trim().min(3).max(120),
  description: z.string().trim().max(5000),
  category: z.enum(CATEGORIES),
  startsAt: dateTime,
  endsAt: dateTime.nullable(),
  venueName: z.string().trim().min(2).max(120),
  venueAddress: z.string().trim().max(300),
  city: z.string().trim().min(2).max(80),
  // One price for every ticket, in cents (USD). Stripe's minimum charge is 50 cents.
  price: z.number().int().min(50).max(10_000_000),
  totalTickets: z.number().int().min(1).max(MAX_TICKETS_PER_EVENT),
  maxPerCustomer: z.number().int().min(1).max(MAX_PER_CUSTOMER_LIMIT),
  venueAreaM2: z.number().positive().max(5_000_000).nullable(),
  venueArrangement: z.enum(ARRANGEMENTS).nullable(),
  verifiedMaxOccupancy: z.number().int().positive().max(1_000_000).nullable(),
};

export const createEventSchema = z
  .object({
    ...fields,
    description: fields.description.default(""),
    category: fields.category.default("OTHER"),
    endsAt: fields.endsAt.optional(),
    venueAddress: fields.venueAddress.default(""),
    maxPerCustomer: fields.maxPerCustomer.default(4),
    venueAreaM2: fields.venueAreaM2.optional(),
    venueArrangement: fields.venueArrangement.optional(),
    verifiedMaxOccupancy: fields.verifiedMaxOccupancy.optional(),
  })
  .strict();

export const updateEventSchema = z
  .object(fields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Provide at least one field to update" });

export const capacityEstimateSchema = z
  .object({
    areaM2: z.number().positive().max(5_000_000),
    arrangement: z.enum(ARRANGEMENTS),
    spacePerPersonM2: z.number().positive().max(50).optional(),
    declaredMaxOccupancy: z.number().int().positive().max(1_000_000).optional(),
  })
  .strict();

// Rules that involve more than one field, checked on the merged (existing + changes) event.
// `requireFutureStart` is true when creating, publishing, or changing the start time.
export function checkInvariants(e, { requireFutureStart }) {
  const issues = [];
  if (requireFutureStart && e.startsAt <= new Date()) {
    issues.push({ field: "startsAt", message: "Start time must be in the future" });
  }
  if (e.endsAt && e.endsAt <= e.startsAt) {
    issues.push({ field: "endsAt", message: "End time must be after the start time" });
  }
  if (e.maxPerCustomer > e.totalTickets) {
    issues.push({ field: "maxPerCustomer", message: "Cannot be more than the total number of tickets" });
  }
  if (e.verifiedMaxOccupancy && e.totalTickets > e.verifiedMaxOccupancy) {
    issues.push({
      field: "totalTickets",
      message: `Cannot exceed the venue occupancy limit you declared (${e.verifiedMaxOccupancy})`,
    });
  }
  return issues;
}
