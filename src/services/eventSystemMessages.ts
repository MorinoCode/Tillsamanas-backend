import type { Prisma } from '@prisma/client';
import { getSocketIO } from '../modules/chat/chat.gateway';

export type EventSystemType = 'GUEST_JOINED' | 'EVENT_CHANGED' | 'EVENT_CANCELLED';

/**
 * Append a server notice to the private event chat. Callers pass the
 * transaction of the change itself, so a rollback never leaves a notice for
 * something that did not happen. `senderId` is the member the notice is about
 * (the guest who joined, or the host): blocks and account erasure then apply
 * to it exactly as they do to that member's own messages.
 */
export async function postEventSystemMessage(
  tx: Prisma.TransactionClient,
  input: { eventId: string; senderId: string; type: EventSystemType; detail?: string }
): Promise<void> {
  if (input.type === 'GUEST_JOINED') {
    // Leaving and joining again must not fill the chat with join lines.
    await tx.eventChatMessage.deleteMany({
      where: { eventId: input.eventId, senderId: input.senderId, systemType: 'GUEST_JOINED' },
    });
  }
  await tx.eventChatMessage.create({
    data: {
      eventId: input.eventId,
      senderId: input.senderId,
      text: '',
      systemType: input.type,
      systemDetail: input.detail ?? null,
    },
  });
}

/** Tells open chats to re-read; carries no content, so it needs no block filter. */
export function emitEventChatChanged(eventId: string): void {
  getSocketIO()?.to(`event_chat_${eventId}`).emit('event_chat_changed', { eventId });
}
