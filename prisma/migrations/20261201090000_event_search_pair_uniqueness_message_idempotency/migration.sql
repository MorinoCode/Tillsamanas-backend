-- Event search: ILIKE '%term%' on title/persianTitle/venue uses these GIN indexes.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Typed invite/status/context columns (previously free-form strings).
CREATE TYPE "InviteType" AS ENUM ('EVENT', 'PLAN');
CREATE TYPE "InviteStatus" AS ENUM ('PENDING', 'ACCEPTED', 'DECLINED');
CREATE TYPE "ConversationContext" AS ENUM ('EVENT', 'PLAN');

ALTER TABLE "Invite" ALTER COLUMN "type" TYPE "InviteType" USING "type"::"InviteType";
ALTER TABLE "Invite" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Invite" ALTER COLUMN "status" TYPE "InviteStatus" USING "status"::"InviteStatus";
ALTER TABLE "Invite" ALTER COLUMN "status" SET DEFAULT 'PENDING';

ALTER TABLE "ChatConversation"
  ALTER COLUMN "contextType" TYPE "ConversationContext" USING "contextType"::"ConversationContext";

-- One conversation per user pair. Backfill the canonical key first, then merge
-- existing duplicates (oldest conversation wins) so the unique index can be added.
ALTER TABLE "ChatConversation" ADD COLUMN "pairKey" TEXT;
UPDATE "ChatConversation"
SET "pairKey" = LEAST("user1Id", "user2Id") || ':' || GREATEST("user1Id", "user2Id");

WITH ranked AS (
  SELECT
    "id",
    row_number() OVER (PARTITION BY "pairKey" ORDER BY "createdAt" ASC, "id" ASC) AS rn,
    first_value("id") OVER (PARTITION BY "pairKey" ORDER BY "createdAt" ASC, "id" ASC) AS keeper
  FROM "ChatConversation"
)
UPDATE "Message" m
SET "conversationId" = r.keeper
FROM ranked r
WHERE m."conversationId" = r."id" AND r.rn > 1;

WITH ranked AS (
  SELECT
    "id",
    row_number() OVER (PARTITION BY "pairKey" ORDER BY "createdAt" ASC, "id" ASC) AS rn
  FROM "ChatConversation"
)
DELETE FROM "ChatConversation" c
USING ranked r
WHERE c."id" = r."id" AND r.rn > 1;

ALTER TABLE "ChatConversation" ALTER COLUMN "pairKey" SET NOT NULL;
CREATE UNIQUE INDEX "ChatConversation_pairKey_key" ON "ChatConversation"("pairKey");

-- Idempotent message sends. Postgres keeps NULLs distinct, so old rows are fine.
ALTER TABLE "Message" ADD COLUMN "clientMessageId" TEXT;
CREATE UNIQUE INDEX "Message_conversationId_clientMessageId_key"
  ON "Message"("conversationId", "clientMessageId");

CREATE INDEX "Event_title_idx" ON "Event" USING GIN ("title" gin_trgm_ops);
CREATE INDEX "Event_persianTitle_idx" ON "Event" USING GIN ("persianTitle" gin_trgm_ops);
CREATE INDEX "Event_venue_idx" ON "Event" USING GIN ("venue" gin_trgm_ops);
