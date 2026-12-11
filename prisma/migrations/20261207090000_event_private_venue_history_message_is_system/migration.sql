-- A replaced private venue remains a secret. Track every previous exact value
-- so serializers can redact it even after the host corrects the field.
ALTER TABLE "Event" ADD COLUMN "privateVenueHistory" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Event greetings are server-derived copy. User-authored messages must keep
-- their text when an event is hidden, even if a sender guesses a greeting key.
ALTER TABLE "Message" ADD COLUMN "isSystem" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Message" AS m
SET "isSystem" = true
FROM "Invite" AS i
WHERE i."type" = 'EVENT'
  AND m."senderId" = i."senderId"
  AND m."clientMessageId" = 'greeting:' || i."id"
  AND m."text" LIKE 'سلام! خوشحالم دعوتم رو قبول کردی.%';
