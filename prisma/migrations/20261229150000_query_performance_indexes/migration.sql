-- Additive query-performance & foreign-key indexing migration.
-- Covers hot feed, RSVP/waitlist, chat unread, notification, report quota,
-- email outbox canary/retention, attendance history, and admin search queries.
-- Note: Prisma executes migration files inside a transaction, so CONCURRENTLY
-- cannot be used here. On very large production tables, operators may pre-create
-- these indexes CONCURRENTLY outside a transaction before running migrate deploy
-- (IF NOT EXISTS makes deploy idempotent).

-- Ensure pg_trgm is available (already enabled in 20261201090000).
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- User: analytics signup buckets, cursor pagination, and admin ILIKE search
CREATE INDEX IF NOT EXISTS "User_createdAt_idx" ON "User"("createdAt");
CREATE INDEX IF NOT EXISTS "User_name_idx" ON "User" USING GIN ("name" gin_trgm_ops);
CREATE INDEX IF NOT EXISTS "User_email_idx" ON "User" USING GIN ("email" gin_trgm_ops);

-- Event: city-only feed ordering, endsAt active-event filtering, and 30d analytics
CREATE INDEX IF NOT EXISTS "Event_city_startsAt_idx" ON "Event"("city", "startsAt");
CREATE INDEX IF NOT EXISTS "Event_endsAt_idx" ON "Event"("endsAt");
CREATE INDEX IF NOT EXISTS "Event_createdAt_idx" ON "Event"("createdAt");

-- EventAttendee: approved counts, FIFO waitlist promotion, and user approved lookups
CREATE INDEX IF NOT EXISTS "EventAttendee_eventId_status_joinedAt_idx"
  ON "EventAttendee"("eventId", "status", "joinedAt");
CREATE INDEX IF NOT EXISTS "EventAttendee_userId_status_idx"
  ON "EventAttendee"("userId", "status");

-- AttendanceRecord: per-user cancellation history ordered by recency
CREATE INDEX IF NOT EXISTS "AttendanceRecord_userId_kind_createdAt_idx"
  ON "AttendanceRecord"("userId", "kind", "createdAt");

-- Invite: per-pair invite rate window
CREATE INDEX IF NOT EXISTS "Invite_senderId_recipientId_createdAt_idx"
  ON "Invite"("senderId", "recipientId", "createdAt");

-- Message: unread counts & mark-read updates without scanning read history
CREATE INDEX IF NOT EXISTS "Message_conversationId_isRead_idx"
  ON "Message"("conversationId", "isRead");

-- Report: daily reporter quota, 30d resolution SLA analytics, and FK targetUserId
CREATE INDEX IF NOT EXISTS "Report_reporterId_createdAt_idx"
  ON "Report"("reporterId", "createdAt");
CREATE INDEX IF NOT EXISTS "Report_status_resolvedAt_idx"
  ON "Report"("status", "resolvedAt");
CREATE INDEX IF NOT EXISTS "Report_targetUserId_idx"
  ON "Report"("targetUserId");

-- Notification: user inbox ORDER BY createdAt DESC and cooldown lookups by type
CREATE INDEX IF NOT EXISTS "Notification_userId_createdAt_idx"
  ON "Notification"("userId", "createdAt");
CREATE INDEX IF NOT EXISTS "Notification_type_createdAt_idx"
  ON "Notification"("type", "createdAt");

-- EmailOutbox: 24h sent rate / retention and ops canary queries
CREATE INDEX IF NOT EXISTS "EmailOutbox_status_sentAt_idx"
  ON "EmailOutbox"("status", "sentAt");
CREATE INDEX IF NOT EXISTS "EmailOutbox_kind_status_createdAt_idx"
  ON "EmailOutbox"("kind", "status", "createdAt");

-- ModeratorAuthEvent: unindexed FK on moderatorId
CREATE INDEX IF NOT EXISTS "ModeratorAuthEvent_moderatorId_idx"
  ON "ModeratorAuthEvent"("moderatorId");
