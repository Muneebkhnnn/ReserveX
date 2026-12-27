// When an event's sales become withdrawable: PAYOUT_DELAY_DAYS after it ends (an event without an end time
// "ends" when it starts). From that moment the event can no longer be cancelled, so money that may already have
// been paid to the organizer is never refunded to buyers afterwards.
import { prisma } from "./db.js";

const DAY_MS = 86_400_000;

export function payoutDelayDays() {
  const raw = process.env.PAYOUT_DELAY_DAYS;
  if (raw === undefined || raw === "") return 3;
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) throw new Error(`Invalid PAYOUT_DELAY_DAYS: ${raw}`);
  return days;
}

export const endOf = (event) => event.endsAt ?? event.startsAt;
const cutoff = () => new Date(Date.now() - payoutDelayDays() * DAY_MS);
export const payoutsOpen = (event) => endOf(event) <= cutoff();

// FOR SHARE waits for a cancel or date edit that is in flight on one of these events and then reads its result.
export async function payoutEvents(organizerId) {
  const rows = await prisma.$queryRaw`
    SELECT id, (COALESCE("endsAt", "startsAt") <= ${cutoff().toISOString()}::timestamp) AS payable
    FROM "Event" WHERE "organizerId" = ${organizerId} AND status IN ('PUBLISHED', 'PAUSED')
    FOR SHARE`;
  return {
    payableEventIds: rows.filter((r) => r.payable).map((r) => r.id),
    heldEventIds: rows.filter((r) => !r.payable).map((r) => r.id),
    payoutDelayDays: payoutDelayDays(),
  };
}
