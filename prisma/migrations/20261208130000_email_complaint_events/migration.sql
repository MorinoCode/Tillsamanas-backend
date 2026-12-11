-- The suppression list is state (one row per address). A complaint RATE needs
-- events: a member who complains twice must count twice, while a provider
-- webhook retry of the same event must not. `providerEventId` is unique when
-- the provider supplies one; NULLs are allowed (generic webhooks) and Postgres
-- permits many NULLs in a unique index.

CREATE TABLE "EmailComplaint" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "reason" TEXT,
    "providerEventId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailComplaint_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EmailComplaint_providerEventId_key" ON "EmailComplaint"("providerEventId");

CREATE INDEX "EmailComplaint_createdAt_idx" ON "EmailComplaint"("createdAt");

-- Backfill the complaints this deployment already knows about, so the 24h rate
-- is not blind to the suppression rows it inherited.
INSERT INTO "EmailComplaint" ("id", "email", "reason", "createdAt")
SELECT gen_random_uuid()::text, "email", "reason", "createdAt"
FROM "EmailSuppression"
WHERE "type" = 'complaint';
