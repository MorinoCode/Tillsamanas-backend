-- Moderator MFA and server-side sessions.
-- A password-only login no longer yields an access token.

ALTER TABLE "Moderator"
  ADD COLUMN "mfaEnabled" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "totpSecretEnc" TEXT,
  ADD COLUMN "recoveryCodeHashes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "lastTotpStep" INTEGER,
  ADD COLUMN "mfaEnrolledAt" TIMESTAMP(3);

CREATE TABLE "ModeratorSession" (
  "id" TEXT NOT NULL,
  "moderatorId" TEXT NOT NULL,
  "ip" TEXT,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "idleExpiresAt" TIMESTAMP(3) NOT NULL,
  "absoluteExpiresAt" TIMESTAMP(3) NOT NULL,
  "reauthenticatedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "revokedReason" TEXT,
  CONSTRAINT "ModeratorSession_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ModeratorSession_moderatorId_createdAt_idx"
  ON "ModeratorSession"("moderatorId", "createdAt");
CREATE INDEX "ModeratorSession_idleExpiresAt_idx"
  ON "ModeratorSession"("idleExpiresAt");
CREATE INDEX "ModeratorSession_absoluteExpiresAt_idx"
  ON "ModeratorSession"("absoluteExpiresAt");

ALTER TABLE "ModeratorSession"
  ADD CONSTRAINT "ModeratorSession_moderatorId_fkey"
  FOREIGN KEY ("moderatorId") REFERENCES "Moderator"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ModeratorAuthEvent"
  ADD COLUMN "sessionId" TEXT,
  ADD COLUMN "metadata" JSONB,
  ADD COLUMN "expiresAt" TIMESTAMP(3);

CREATE INDEX "ModeratorAuthEvent_expiresAt_idx"
  ON "ModeratorAuthEvent"("expiresAt");

ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'MFA_CHALLENGE_ISSUED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'MFA_SUCCEEDED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'MFA_FAILED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'RECOVERY_CODE_USED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'REAUTH_SUCCEEDED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'REAUTH_FAILED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'SESSION_REVOKED';
ALTER TYPE "ModeratorAuthEventType" ADD VALUE IF NOT EXISTS 'NEW_IP';
