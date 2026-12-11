-- Member session caps. Existing rows get conservative values from their own
-- timestamps: 7 idle days and 30 absolute days, never later than the refresh
-- expiry that was already enforced. The defaults make the NOT NULL add safe on
-- a populated table; they are removed after the backfill so the application
-- owns every future value.

ALTER TABLE "Session"
  ADD COLUMN "idleExpiresAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "absoluteExpiresAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "Session"
SET
  "absoluteExpiresAt" = LEAST("expiresAt", "createdAt" + INTERVAL '30 days'),
  "idleExpiresAt" = LEAST("expiresAt", "lastUsedAt" + INTERVAL '7 days');

UPDATE "Session"
SET "idleExpiresAt" = LEAST("idleExpiresAt", "absoluteExpiresAt");

ALTER TABLE "Session"
  ALTER COLUMN "idleExpiresAt" DROP DEFAULT,
  ALTER COLUMN "absoluteExpiresAt" DROP DEFAULT;

CREATE INDEX "Session_idleExpiresAt_idx" ON "Session"("idleExpiresAt");
CREATE INDEX "Session_absoluteExpiresAt_idx" ON "Session"("absoluteExpiresAt");
