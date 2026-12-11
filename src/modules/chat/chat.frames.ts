/**
 * A text-free invalidation signal. `receive_message` is the only chat frame
 * that carries user-authored message text; this frame is delivered to the
 * recipient's personal room and must never do so.
 */
export interface MessageNotificationFrame {
  conversationId: string;
  senderId: string;
  messageId: string;
}

export function messageNotificationFrame(
  conversationId: string,
  senderId: string,
  messageId: string
): MessageNotificationFrame {
  return { conversationId, senderId, messageId };
}
