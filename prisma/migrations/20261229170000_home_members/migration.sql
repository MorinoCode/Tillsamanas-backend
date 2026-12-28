-- Additive: editorial member cards of the home page, managed from the admin
-- panel and independent of User rows.
ALTER TYPE "ModerationTargetType" ADD VALUE IF NOT EXISTS 'HOME_MEMBER';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_MEMBER_CREATED';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_MEMBER_UPDATED';
ALTER TYPE "ModerationActionType" ADD VALUE IF NOT EXISTS 'HOME_MEMBER_DELETED';

CREATE TABLE "HomeMember" (
  "id" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "imageUrl" TEXT NOT NULL,
  "age" INTEGER,
  "content" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "HomeMember_pkey" PRIMARY KEY ("id")
);
