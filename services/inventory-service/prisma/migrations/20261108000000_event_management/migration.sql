-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'PAUSED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "EventCategory" AS ENUM ('CONCERT', 'FESTIVAL', 'CLUB', 'HOUSE', 'SPORTS', 'OTHER');

-- CreateEnum
CREATE TYPE "VenueArrangement" AS ENUM ('STANDING', 'SEATED');

-- AlterTable
-- The temporary defaults only exist to backfill events created before organizers existed;
-- the ones the Prisma schema does not declare are dropped again below.
ALTER TABLE "Event" ADD COLUMN     "description" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "category" "EventCategory" NOT NULL DEFAULT 'OTHER',
ADD COLUMN     "status" "EventStatus" NOT NULL DEFAULT 'DRAFT',
ADD COLUMN     "organizerId" TEXT NOT NULL DEFAULT 'legacy',
ADD COLUMN     "startsAt" TIMESTAMP(3) NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '1 year'),
ADD COLUMN     "endsAt" TIMESTAMP(3),
ADD COLUMN     "venueName" TEXT NOT NULL DEFAULT 'TBA',
ADD COLUMN     "venueAddress" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "city" TEXT NOT NULL DEFAULT 'TBA',
ADD COLUMN     "totalTickets" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "maxPerCustomer" INTEGER NOT NULL DEFAULT 4,
ADD COLUMN     "venueAreaM2" DOUBLE PRECISION,
ADD COLUMN     "venueArrangement" "VenueArrangement",
ADD COLUMN     "verifiedMaxOccupancy" INTEGER,
ADD COLUMN     "publishedAt" TIMESTAMP(3),
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Events that already exist were selling before this migration, so they stay on sale
-- (organizerId 'legacy' means no organizer can edit them).
UPDATE "Event" e
SET "status" = 'PUBLISHED',
    "publishedAt" = e."createdAt",
    "totalTickets" = (SELECT COUNT(*) FROM "Ticket" t WHERE t."eventId" = e."id");

ALTER TABLE "Event" ALTER COLUMN "organizerId" DROP DEFAULT,
ALTER COLUMN "startsAt" DROP DEFAULT,
ALTER COLUMN "venueName" DROP DEFAULT,
ALTER COLUMN "city" DROP DEFAULT,
ALTER COLUMN "totalTickets" DROP DEFAULT,
ALTER COLUMN "updatedAt" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "Event_status_startsAt_idx" ON "Event"("status", "startsAt");

-- CreateIndex
CREATE INDEX "Event_organizerId_idx" ON "Event"("organizerId");
