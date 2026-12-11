-- Email launch gate: RFC 8058 one-click unsubscribe support.
--
-- 1) EmailOutbox.locale lets the footer and the preference page speak the same
--    language as the message body. NULL for rows queued before this migration
--    and for team alerts; the renderer falls back to English.
-- 2) EmailSuppression.type separates a hard bounce from a spam complaint so the
--    complaint rate is counted, not guessed from provider copy. Legacy rows
--    default to 'bounce' and the exact legacy 'complaint' reason is corrected.
-- 3) The 24-hour sent window in the ops monitor scans SENT rows by sentAt.

ALTER TABLE "EmailOutbox" ADD COLUMN "locale" TEXT;

ALTER TABLE "EmailSuppression" ADD COLUMN "type" TEXT NOT NULL DEFAULT 'bounce';

UPDATE "EmailSuppression"
SET "type" = 'complaint'
WHERE lower("reason") = 'complaint';

CREATE INDEX "EmailOutbox_sentAt_idx" ON "EmailOutbox"("sentAt");
