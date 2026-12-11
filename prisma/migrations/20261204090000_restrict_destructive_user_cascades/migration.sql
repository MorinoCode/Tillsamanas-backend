-- A hard delete of a member must not erase events they hosted or the other
-- participant's conversation and messages. Erasure is a soft delete; these
-- foreign keys now reject a destructive hard delete until application/test
-- cleanup has explicitly removed the member's own content.
ALTER TABLE "Event" DROP CONSTRAINT "Event_hostId_fkey";
ALTER TABLE "Event" ADD CONSTRAINT "Event_hostId_fkey"
  FOREIGN KEY ("hostId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ChatConversation" DROP CONSTRAINT "ChatConversation_user1Id_fkey";
ALTER TABLE "ChatConversation" ADD CONSTRAINT "ChatConversation_user1Id_fkey"
  FOREIGN KEY ("user1Id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ChatConversation" DROP CONSTRAINT "ChatConversation_user2Id_fkey";
ALTER TABLE "ChatConversation" ADD CONSTRAINT "ChatConversation_user2Id_fkey"
  FOREIGN KEY ("user2Id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
