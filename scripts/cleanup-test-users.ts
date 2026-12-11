import type { PrismaClient } from '@prisma/client';

/**
 * Deletes reserved test accounts and their own fixture content in FK order.
 *
 * `Event.host` and both `ChatConversation` participants are ON DELETE RESTRICT:
 * a bare hard delete must fail instead of erasing a host's events or another
 * member's thread. Test cleanup therefore has to delete its fixture content
 * explicitly before deleting the users.
 *
 * Only conversations whose BOTH participants are in the test set are removed.
 * If a test account is ever found sharing a thread with a real member, cleanup
 * fails loudly rather than deleting that member's history.
 */
export async function deleteTestUsers(
  prisma: PrismaClient,
  userIds: string[]
): Promise<number> {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (ids.length === 0) return 0;

  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { email: true },
  });
  const emails = users
    .map((user) => user.email?.toLowerCase())
    .filter((email): email is string => Boolean(email));

  const [conversations, hostedEvents] = await Promise.all([
    prisma.chatConversation.findMany({
      where: { user1Id: { in: ids }, user2Id: { in: ids } },
      select: { id: true },
    }),
    prisma.event.findMany({
      where: { hostId: { in: ids } },
      select: { id: true },
    }),
  ]);
  const conversationIds = conversations.map((conversation) => conversation.id);
  const eventIds = hostedEvents.map((event) => event.id);

  return prisma.$transaction(
    async (tx) => {
      if (conversationIds.length > 0) {
        await tx.message.deleteMany({ where: { conversationId: { in: conversationIds } } });
        await tx.chatConversation.deleteMany({ where: { id: { in: conversationIds } } });
      }
      // A test account may have sent a message into a conversation that was
      // not removed above; remove only that account's own messages.
      await tx.message.deleteMany({ where: { senderId: { in: ids } } });

      if (eventIds.length > 0) {
        await tx.eventAttendee.deleteMany({ where: { eventId: { in: eventIds } } });
      }
      await tx.eventAttendee.deleteMany({ where: { userId: { in: ids } } });

      await tx.invite.deleteMany({ where: { senderId: { in: ids } } });
      await tx.invite.deleteMany({ where: { recipientId: { in: ids } } });
      if (eventIds.length > 0) {
        await tx.invite.deleteMany({ where: { eventId: { in: eventIds } } });
      }

      await tx.notification.deleteMany({ where: { userId: { in: ids } } });
      await tx.session.deleteMany({ where: { userId: { in: ids } } });
      await tx.authToken.deleteMany({ where: { userId: { in: ids } } });
      await tx.block.deleteMany({
        where: { OR: [{ blockerId: { in: ids } }, { blockedId: { in: ids } }] },
      });
      await tx.hostReviewRequest.deleteMany({ where: { userId: { in: ids } } });
      await tx.report.deleteMany({ where: { reporterId: { in: ids } } });

      if (eventIds.length > 0) {
        await tx.event.deleteMany({ where: { id: { in: eventIds } } });
      }

      if (emails.length > 0) {
        await tx.emailOutbox.deleteMany({ where: { to: { in: emails } } });
        await tx.emailSuppression.deleteMany({ where: { email: { in: emails } } });
      }
      await tx.emailOutbox.deleteMany({
        where: {
          OR: [
            { to: { endsWith: '@example.test' } },
            { to: { endsWith: '@example.com' } },
          ],
        },
      });
      await tx.emailSuppression.deleteMany({
        where: {
          OR: [
            { email: { endsWith: '@example.test' } },
            { email: { endsWith: '@example.com' } },
          ],
        },
      });

      const deleted = await tx.user.deleteMany({ where: { id: { in: ids } } });
      return deleted.count;
    },
    { timeout: 30_000 }
  );
}
