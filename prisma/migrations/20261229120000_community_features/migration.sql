-- Additive migration for Tillsamanas community roadmap:
-- Event Group Chat, Waitlist, Bookmarks, Host Follows, Check-in, Swish/Map metadata,
-- Push Subscriptions, Onboarding, and Google OAuth linkage.

ALTER TYPE "AttendeeStatus" ADD VALUE IF NOT EXISTS 'WAITLISTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EVENT_WAITLIST_PROMOTED';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'HOST_NEW_EVENT';

ALTER TABLE "User"
  ADD COLUMN "googleId" TEXT,
  ADD COLUMN "onboardingCompletedAt" TIMESTAMP(3);

CREATE UNIQUE INDEX "User_googleId_key" ON "User"("googleId");

ALTER TABLE "Event"
  ADD COLUMN "swishNumber" TEXT,
  ADD COLUMN "swishRecipient" TEXT,
  ADD COLUMN "latitude" DOUBLE PRECISION,
  ADD COLUMN "longitude" DOUBLE PRECISION;

ALTER TABLE "EventAttendee"
  ADD COLUMN "checkedInAt" TIMESTAMP(3),
  ADD COLUMN "checkedInBy" TEXT;

CREATE TABLE "EventChatMessage" (
  "id" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "senderId" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "clientMessageId" TEXT,
  "hiddenAt" TIMESTAMP(3),
  "hiddenReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "EventChatMessage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EventChatMessage_eventId_senderId_clientMessageId_key"
  ON "EventChatMessage"("eventId", "senderId", "clientMessageId");
CREATE INDEX "EventChatMessage_eventId_createdAt_idx"
  ON "EventChatMessage"("eventId", "createdAt");
CREATE INDEX "EventChatMessage_senderId_createdAt_idx"
  ON "EventChatMessage"("senderId", "createdAt");

ALTER TABLE "EventChatMessage"
  ADD CONSTRAINT "EventChatMessage_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EventChatMessage"
  ADD CONSTRAINT "EventChatMessage_senderId_fkey"
  FOREIGN KEY ("senderId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "EventBookmark" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "EventBookmark_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EventBookmark_userId_eventId_key"
  ON "EventBookmark"("userId", "eventId");
CREATE INDEX "EventBookmark_userId_createdAt_idx"
  ON "EventBookmark"("userId", "createdAt");
CREATE INDEX "EventBookmark_eventId_idx"
  ON "EventBookmark"("eventId");

ALTER TABLE "EventBookmark"
  ADD CONSTRAINT "EventBookmark_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "EventBookmark"
  ADD CONSTRAINT "EventBookmark_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "HostFollow" (
  "id" TEXT NOT NULL,
  "followerId" TEXT NOT NULL,
  "hostId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "HostFollow_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "HostFollow_followerId_hostId_key"
  ON "HostFollow"("followerId", "hostId");
CREATE INDEX "HostFollow_hostId_idx"
  ON "HostFollow"("hostId");
CREATE INDEX "HostFollow_followerId_createdAt_idx"
  ON "HostFollow"("followerId", "createdAt");

ALTER TABLE "HostFollow"
  ADD CONSTRAINT "HostFollow_followerId_fkey"
  FOREIGN KEY ("followerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "HostFollow"
  ADD CONSTRAINT "HostFollow_hostId_fkey"
  FOREIGN KEY ("hostId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PushSubscription" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "platform" TEXT NOT NULL DEFAULT 'web',
  "endpoint" TEXT NOT NULL,
  "p256dh" TEXT,
  "auth" TEXT,
  "fcmToken" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "PushSubscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "PushSubscription_endpoint_key"
  ON "PushSubscription"("endpoint");
CREATE INDEX "PushSubscription_userId_idx"
  ON "PushSubscription"("userId");

ALTER TABLE "PushSubscription"
  ADD CONSTRAINT "PushSubscription_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
