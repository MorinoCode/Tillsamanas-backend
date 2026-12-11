-- Password checks issue a short-lived, single-use MFA challenge. The JWT only
-- names the row; expiry, attempt count and one-time use live in the database.

CREATE TABLE "ModeratorMfaChallenge" (
  "id" TEXT NOT NULL,
  "moderatorId" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ModeratorMfaChallenge_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ModeratorMfaChallenge_moderatorId_createdAt_idx"
  ON "ModeratorMfaChallenge"("moderatorId", "createdAt");
CREATE INDEX "ModeratorMfaChallenge_expiresAt_idx"
  ON "ModeratorMfaChallenge"("expiresAt");

ALTER TABLE "ModeratorMfaChallenge"
  ADD CONSTRAINT "ModeratorMfaChallenge_moderatorId_fkey"
  FOREIGN KEY ("moderatorId") REFERENCES "Moderator"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
