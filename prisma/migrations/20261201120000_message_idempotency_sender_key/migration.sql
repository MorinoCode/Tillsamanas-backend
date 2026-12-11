-- Expand: the idempotency key now includes the sender, so the same client id
-- from a different user can never resolve to someone else's message. The old
-- two-column unique index is stricter, so creating the new one cannot fail on
-- existing data.
CREATE UNIQUE INDEX "Message_conversationId_senderId_clientMessageId_key"
  ON "Message"("conversationId", "senderId", "clientMessageId");

-- Contract: the superseded index. Old app instances keep working (Prisma emits
-- an explicit WHERE for this lookup, only without index assistance), and the
-- migrate job is separate from the app rollout.
DROP INDEX "Message_conversationId_clientMessageId_key";
