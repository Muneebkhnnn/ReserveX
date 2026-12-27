-- CreateEnum
CREATE TYPE "PayoutMethodType" AS ENUM ('PAYPAL', 'BANK', 'UPI');
CREATE TYPE "PayoutStatus" AS ENUM ('REQUESTED', 'IN_PROGRESS', 'PAID', 'REJECTED');

-- CreateTable
CREATE TABLE "PayoutMethod" (
    "id" TEXT NOT NULL,
    "organizerId" TEXT NOT NULL,
    "type" "PayoutMethodType" NOT NULL,
    "encrypted" TEXT NOT NULL,
    "hint" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PayoutMethod_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PayoutRequest" (
    "id" TEXT NOT NULL,
    "organizerId" TEXT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'REQUESTED',
    "grossCents" INTEGER NOT NULL,
    "feeCents" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "methodType" "PayoutMethodType" NOT NULL,
    "methodEncrypted" TEXT NOT NULL,
    "methodHint" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approvedAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "rejectReason" TEXT,
    "transactionRef" TEXT,
    "paidInrPaise" INTEGER,
    CONSTRAINT "PayoutRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "PayoutMethod_organizerId_key" ON "PayoutMethod"("organizerId");
CREATE INDEX "PayoutRequest_organizerId_createdAt_idx" ON "PayoutRequest"("organizerId", "createdAt");
CREATE INDEX "PayoutRequest_status_createdAt_idx" ON "PayoutRequest"("status", "createdAt");
