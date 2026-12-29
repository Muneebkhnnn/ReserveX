-- AlterEnum
ALTER TYPE "OrderStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "closedReason" TEXT,
ADD COLUMN     "eventId" TEXT,
ADD COLUMN     "eventName" TEXT,
ADD COLUMN     "quantity" INTEGER NOT NULL DEFAULT 1,
ADD COLUMN     "reservedUntil" TIMESTAMP(3),
ADD COLUMN     "ticketIds" TEXT[],
ADD COLUMN     "unitPriceCents" INTEGER;

-- Orders created before this migration had exactly one ticket and no event reference.
UPDATE "Order" SET "ticketIds" = ARRAY["ticketId"], "unitPriceCents" = "amountCents";

ALTER TABLE "Order" DROP COLUMN "ticketId";
ALTER TABLE "Order" ALTER COLUMN "quantity" DROP DEFAULT;

-- CreateIndex
CREATE INDEX "Order_userId_createdAt_idx" ON "Order"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "Order_eventId_idx" ON "Order"("eventId");
