-- Retention prunes by age across every user, not by user. Without these
-- indexes each daily run scans the full Session/AuthToken/Notification/
-- EmailOutbox tables. The predicates are documented in docs/DATA_RETENTION.md.
-- Prisma runs migrations in a transaction, so CONCURRENTLY is not available;
-- these tables are small today and a large deployment must plan the build.

CREATE INDEX "Session_revokedAt_idx" ON "Session"("revokedAt");
CREATE INDEX "AuthToken_usedAt_idx" ON "AuthToken"("usedAt");
CREATE INDEX "Notification_createdAt_idx" ON "Notification"("createdAt");
CREATE INDEX "Notification_readAt_createdAt_idx" ON "Notification"("readAt", "createdAt");
CREATE INDEX "EmailOutbox_status_createdAt_idx" ON "EmailOutbox"("status", "createdAt");
