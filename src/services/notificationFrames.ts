import type { Server } from 'socket.io';
import { invalidateUnreadNotificationCache } from './publicContentCache';

/**
 * Realtime notifications are invalidation signals, not the source of truth.
 * The socket frame deliberately carries no `data` payload because it can be
 * emitted after a moderation check but delivered after a hide. The client must
 * re-fetch `/notifications` (and `/invites`) where the database serializer has
 * already removed hidden or private content.
 */
export function notificationFrame(notice: {
  id: string;
  type: string;
  createdAt: Date;
}): { id: string; type: string; createdAt: string } {
  return {
    id: notice.id,
    type: notice.type,
    createdAt: notice.createdAt.toISOString(),
  };
}

/** Emit a title-free invalidation signal after the write has committed. */
export function emitNotificationFrame(
  io: Server | null | undefined,
  userId: string,
  event: 'event_notification' | 'notification',
  notice: { id: string; type: string; createdAt: Date }
): void {
  void invalidateUnreadNotificationCache(userId);
  io?.to(userId).emit(event, notificationFrame(notice));
}