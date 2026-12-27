-- AlterEnum
ALTER TYPE "OrderStatus" ADD VALUE 'REFUND_PENDING';
ALTER TYPE "OrderStatus" ADD VALUE 'REFUNDED';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "lastRefundAttemptAt" TIMESTAMP(3),
ADD COLUMN     "refundAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "refundError" TEXT,
ADD COLUMN     "refundRequestedAt" TIMESTAMP(3),
ADD COLUMN     "refundedAt" TIMESTAMP(3),
ADD COLUMN     "stripeRefundId" TEXT;

-- AlterTable
ALTER TABLE "OutboxEvent" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "CancelledEvent" (
    "eventId" TEXT NOT NULL,
    "eventName" TEXT,
    "cancelledAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CancelledEvent_pkey" PRIMARY KEY ("eventId")
);

-- The reconciler looks up orders by event and status.
DROP INDEX "Order_eventId_idx";
CREATE INDEX "Order_eventId_status_idx" ON "Order"("eventId", "status");

-- DropIndex / CreateIndex
DROP INDEX "OutboxEvent_publishedAt_idx";
CREATE INDEX "OutboxEvent_publishedAt_nextAttemptAt_idx" ON "OutboxEvent"("publishedAt", "nextAttemptAt");
