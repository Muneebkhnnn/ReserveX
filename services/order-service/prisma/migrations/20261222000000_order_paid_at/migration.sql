-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "paidAt" TIMESTAMP(3);

-- Orders paid before this column existed: the payment confirmation arrives within minutes of the order being
-- created, so createdAt is a good enough stand-in for the sales charts.
UPDATE "Order" SET "paidAt" = "createdAt" WHERE status IN ('PAID', 'REFUND_PENDING', 'REFUNDED');

-- CreateIndex
CREATE INDEX "Order_eventId_paidAt_idx" ON "Order"("eventId", "paidAt");
