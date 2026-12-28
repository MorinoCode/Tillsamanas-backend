-- Additive: editorial cards of the home page carousel, managed from the admin
-- panel and independent of Event rows.
ALTER TYPE "ModerationTargetType" ADD VALUE IF NOT EXISTS 'HOME_CARD';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_CARD_CREATED';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_CARD_UPDATED';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_CARD_DELETED';

CREATE TABLE "HomeCard" (
  "id" TEXT NOT NULL,
  "position" INTEGER NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "imageUrl" TEXT NOT NULL,
  "linkUrl" TEXT NOT NULL,
  "content" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "HomeCard_pkey" PRIMARY KEY ("id")
);
