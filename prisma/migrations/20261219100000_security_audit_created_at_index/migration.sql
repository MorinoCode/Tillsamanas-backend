-- The 365-day security-audit prune filters on createdAt alone. The existing
-- composite indexes lead with userId/event, so without this index every
-- maintenance tick would scan the whole audit table.
CREATE INDEX "SecurityEvent_createdAt_idx" ON "SecurityEvent"("createdAt");
