-- destructive: approved Remove unused MFA and WebAuthn tables and columns per product decision

DROP TABLE IF EXISTS "MemberMfaChallenge";
DROP TABLE IF EXISTS "WebAuthnCredential";
DROP TABLE IF EXISTS "MemberMfa";
DROP TABLE IF EXISTS "ModeratorMfaChallenge";

ALTER TABLE "Moderator"
  DROP COLUMN IF EXISTS "mfaEnabled",
  DROP COLUMN IF EXISTS "totpSecretEnc",
  DROP COLUMN IF EXISTS "recoveryCodeHashes",
  DROP COLUMN IF EXISTS "lastTotpStep",
  DROP COLUMN IF EXISTS "mfaEnrolledAt";

DROP TYPE IF EXISTS "MfaChallengePurpose";
