-- CreateEnum
CREATE TYPE "AppealStatus" AS ENUM ('PENDING', 'ACCEPTED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ModeratorAuthEventType" AS ENUM ('LOGIN_SUCCEEDED', 'LOGIN_FAILED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ModerationActionType" ADD VALUE 'EVIDENCE_VIEWED';
ALTER TYPE "ModerationActionType" ADD VALUE 'APPEAL_ACCEPTED';
ALTER TYPE "ModerationActionType" ADD VALUE 'APPEAL_REJECTED';

-- AlterEnum
ALTER TYPE "ModerationTargetType" ADD VALUE 'APPEAL';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'REPORT_RESOLVED';
ALTER TYPE "NotificationType" ADD VALUE 'REPORT_DISMISSED';
ALTER TYPE "NotificationType" ADD VALUE 'HOST_REVIEW_APPROVED';
ALTER TYPE "NotificationType" ADD VALUE 'HOST_REVIEW_REJECTED';

-- CreateTable
CREATE TABLE "ModerationAppeal" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "suspensionReason" TEXT NOT NULL,
    "suspendedUntil" TIMESTAMP(3),
    "message" TEXT NOT NULL,
    "status" "AppealStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "decisionNote" TEXT,

    CONSTRAINT "ModerationAppeal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ModeratorAuthEvent" (
    "id" TEXT NOT NULL,
    "moderatorId" TEXT,
    "email" TEXT NOT NULL,
    "event" "ModeratorAuthEventType" NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModeratorAuthEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ModerationAppeal_status_createdAt_idx" ON "ModerationAppeal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "ModerationAppeal_userId_createdAt_idx" ON "ModerationAppeal"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "ModeratorAuthEvent_createdAt_idx" ON "ModeratorAuthEvent"("createdAt");

-- CreateIndex
CREATE INDEX "ModeratorAuthEvent_email_createdAt_idx" ON "ModeratorAuthEvent"("email", "createdAt");

-- CreateIndex
CREATE INDEX "Report_status_readAt_createdAt_idx" ON "Report"("status", "readAt", "createdAt");

-- AddForeignKey
ALTER TABLE "ModerationAppeal" ADD CONSTRAINT "ModerationAppeal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ModeratorAuthEvent" ADD CONSTRAINT "ModeratorAuthEvent_moderatorId_fkey" FOREIGN KEY ("moderatorId") REFERENCES "Moderator"("id") ON DELETE SET NULL ON UPDATE CASCADE;

