-- Additive only: existing sessions keep working. They start at generation 0
-- with a random token and move to the deterministic format on their next
-- rotation.
ALTER TABLE "Session"
  ADD COLUMN "tokenGeneration" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "previousTokenHash" TEXT,
  ADD COLUMN "replayTokenUntil" TIMESTAMP(3);

CREATE INDEX "Session_previousTokenHash_idx" ON "Session"("previousTokenHash");
