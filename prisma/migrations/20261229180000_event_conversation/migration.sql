-- Event conversation: replies, edit, soft delete, system notices, public
-- comments and per-event mute. Additive; existing rows become CHAT messages.

CREATE TYPE "EventMessageChannel" AS ENUM ('CHAT', 'PUBLIC');

ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_MESSAGE_REPLY';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_HOST_MESSAGE';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_COMMENT';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_GUEST_REMOVED';

ALTER TABLE "EventChatMessage"
  ADD COLUMN "channel" "EventMessageChannel" NOT NULL DEFAULT 'CHAT',
  ADD COLUMN "systemType" TEXT,
  ADD COLUMN "systemDetail" TEXT,
  ADD COLUMN "replyToId" TEXT,
  ADD COLUMN "editedAt" TIMESTAMP(3),
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "deletedById" TEXT;

ALTER TABLE "EventChatMessage"
  ADD CONSTRAINT "EventChatMessage_replyToId_fkey"
  FOREIGN KEY ("replyToId") REFERENCES "EventChatMessage"("id") ON DELETE SET NULL ON UPDATE CASCADE;

DROP INDEX "EventChatMessage_eventId_createdAt_idx";
CREATE INDEX "EventChatMessage_eventId_channel_createdAt_idx"
  ON "EventChatMessage"("eventId", "channel", "createdAt");
CREATE INDEX "EventChatMessage_replyToId_idx" ON "EventChatMessage"("replyToId");
CREATE INDEX "EventChatMessage_deletedAt_idx" ON "EventChatMessage"("deletedAt");

CREATE TABLE "EventMute" (
  "userId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "EventMute_pkey" PRIMARY KEY ("userId", "eventId")
);

CREATE INDEX "EventMute_eventId_idx" ON "EventMute"("eventId");

ALTER TABLE "EventMute"
  ADD CONSTRAINT "EventMute_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EventMute"
  ADD CONSTRAINT "EventMute_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
