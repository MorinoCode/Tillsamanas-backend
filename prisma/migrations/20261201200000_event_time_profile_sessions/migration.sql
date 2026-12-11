-- 1) Event time model.
--
-- Events used to store four display strings and no instant: the public feed
-- sorted by createdAt, so a past gathering could never be distinguished from an
-- upcoming one, and every locale rendered the server's English date. Add the
-- real instants, backfill them from the legacy strings, then drop the strings so
-- nothing can render an untranslated date again.

ALTER TABLE "Event" ADD COLUMN "startsAt" TIMESTAMP(3);
ALTER TABLE "Event" ADD COLUMN "endsAt" TIMESTAMP(3);

-- Legacy rows carry MONTH/DAY/TIME, no year. The year is taken from the current
-- date; operators review the result (GET /api/v1/events?scope=past) and fix any
-- row that should be upcoming. New events must send an explicit instant.
UPDATE "Event"
SET "startsAt" = make_timestamptz(
  EXTRACT(YEAR FROM CURRENT_TIMESTAMP)::int,
  EXTRACT(MONTH FROM to_date("dateBadgeMonth", 'Mon'))::int,
  ("dateBadgeDay")::int,
  -- The old web client wrote 24-hour times ("21:30"); an earlier draft parsed
  -- only "9:30 PM" and aborted the whole migration on those rows. Accept both
  -- shapes and never let one unexpected row block the deploy.
  CASE
    WHEN "timeString" ~ '^\s*\d{1,2}:\d{2}\s*$'
      THEN split_part(trim("timeString"), ':', 1)::int
    WHEN "timeString" ~* '\d{1,2}:\d{2}\s*(am|pm)'
      THEN EXTRACT(HOUR FROM to_timestamp(trim("timeString"), 'HH12:MI AM'))::int
    ELSE 19
  END,
  CASE
    WHEN "timeString" ~ '^\s*\d{1,2}:\d{2}\s*$'
      THEN split_part(trim("timeString"), ':', 2)::int
    WHEN "timeString" ~* '\d{1,2}:\d{2}\s*(am|pm)'
      THEN EXTRACT(MINUTE FROM to_timestamp(trim("timeString"), 'HH12:MI AM'))::int
    ELSE 0
  END,
  0,
  'Europe/Stockholm'
-- The column is a `timestamp` (no zone), and Prisma reads it as UTC. Letting
-- Postgres cast a timestamptz here would store the wall clock in whatever
-- session TimeZone the deploy uses (Berlin, UTC, ...), so the same legacy row
-- would land on a different instant per environment. Convert to UTC explicitly.
) AT TIME ZONE 'UTC'
WHERE "startsAt" IS NULL
  -- A malformed legacy badge must not abort the whole deploy; those rows fall
  -- through to the explicit fallback below.
  AND "dateBadgeMonth" ~ '^[A-Za-z]{3}$'
  AND "dateBadgeDay" ~ '^\d{1,2}$';

-- Any row still without an instant (unparseable legacy text) gets "now": not
-- the original date, but visible for review, and SET NOT NULL cannot block a
-- deploy on one unexpected row.
UPDATE "Event"
SET "startsAt" = CURRENT_TIMESTAMP AT TIME ZONE 'UTC'
WHERE "startsAt" IS NULL;

ALTER TABLE "Event" ALTER COLUMN "startsAt" SET NOT NULL;

DROP INDEX IF EXISTS "Event_city_category_createdAt_idx";
DROP INDEX IF EXISTS "Event_createdAt_idx";

ALTER TABLE "Event"
  DROP COLUMN "dateBadgeMonth",
  DROP COLUMN "dateBadgeDay",
  DROP COLUMN "fullDateString",
  DROP COLUMN "timeString";

CREATE INDEX "Event_city_category_startsAt_idx" ON "Event"("city", "category", "startsAt");
CREATE INDEX "Event_startsAt_idx" ON "Event"("startsAt");

-- 2) Real profiles.
--
-- Every account used to be created verified, with an invented age and a canned
-- bio, and carried a fake "Active now" presence. Verification now starts false
-- and demo hosts opt back in explicitly in the seed.

ALTER TABLE "User" ALTER COLUMN "age" DROP NOT NULL;
ALTER TABLE "User" ALTER COLUMN "isVerified" SET DEFAULT false;
UPDATE "User" SET "isVerified" = false;
ALTER TABLE "User" DROP COLUMN "activeStatus";

-- 3) Sessions and single-use auth tokens.

CREATE TYPE "AuthTokenType" AS ENUM ('PASSWORD_RESET', 'EMAIL_VERIFY');

CREATE TABLE "Session" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "userAgent" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "revokedAt" TIMESTAMP(3),

  CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

CREATE TABLE "AuthToken" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" "AuthTokenType" NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "AuthToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AuthToken_tokenHash_key" ON "AuthToken"("tokenHash");
CREATE INDEX "AuthToken_userId_type_idx" ON "AuthToken"("userId", "type");
CREATE INDEX "AuthToken_expiresAt_idx" ON "AuthToken"("expiresAt");

ALTER TABLE "Session"
  ADD CONSTRAINT "Session_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AuthToken"
  ADD CONSTRAINT "AuthToken_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
