-- A bounce needs an event log for the 24-hour rate: a second bounce from the
-- same address counts again, while a provider retry that carries the same
-- event id must not. Suppression stays in `EmailSuppression` as address state.
-- Mirrors `EmailComplaint`; both tables are append-only for their rate window.

CREATE TABLE "EmailBounce" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "reason" TEXT,
    "providerEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailBounce_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EmailBounce_providerEventId_key" ON "EmailBounce"("providerEventId");

CREATE INDEX "EmailBounce_createdAt_idx" ON "EmailBounce"("createdAt");

-- Inherit the bounces this deployment already knows about, so a fresh deploy
-- is not blind to addresses suppressed in the previous 24 hours. As with the
-- complaint backfill, suppression state has one row per address, so historical
-- repeated bounces cannot be reconstructed and this is a conservative floor.
INSERT INTO "EmailBounce" ("id", "email", "reason", "createdAt")
SELECT gen_random_uuid()::text, "email", "reason", "createdAt"
FROM "EmailSuppression"
WHERE "type" = 'bounce';
