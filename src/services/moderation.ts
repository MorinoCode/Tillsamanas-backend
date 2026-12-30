import { ModerationActionType, ModerationTargetType, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { getSocketIO } from '../modules/chat/chat.gateway';
import { invalidatePublicCache } from '../middlewares/publicCache';
import { invalidateNearbyCache } from './nearbyCache';
import { invalidateUserSessionsCache } from './sessionCache';
import { emitEventChatChanged } from './eventSystemMessages';
import { redactEventText } from './eventVisibility';
import { enqueueEmail, kickEmailOutbox } from './emailOutbox';
import { suspensionEmail } from './emailTemplates';
import { appealUrl } from './appealTokens';
import { isLanguage, type Language } from './lang';
import { revokedSessionData } from './sessions';
import { inviteGreeting, inviteLanguage } from './inviteCopy';
import { eventPageUrls, pingIndexNow } from './indexNow';
import { lockLiveUser } from './userLocks';

export async function recordModerationAction(input: {
  moderatorId: string;
  action: ModerationActionType;
  targetType: ModerationTargetType;
  targetId: string;
  reason?: string | null;
  metadata?: Prisma.InputJsonValue;
}, tx?: Prisma.TransactionClient) {
  const db = tx ?? prisma;
  return db.moderationAction.create({
    data: {
      moderatorId: input.moderatorId,
      action: input.action,
      targetType: input.targetType,
      targetId: input.targetId,
      reason: input.reason?.trim() || null,
      metadata: input.metadata,
    },
    select: { id: true, action: true, targetType: true, targetId: true, createdAt: true },
  });
}

async function emitEventVisibility(eventId: string, kind: 'EVENT_HIDDEN' | 'EVENT_RESTORED') {
  const io = getSocketIO();
  if (!io) return;
  // Fan out to every authenticated member, not only attendees: an invite
  // recipient or an open profile summary can hold the title too. The payload
  // is deliberately just the id and kind; no title or private data is sent.
  io.to('members').emit('event_changed', { eventId, kind });
}

export type HiddenMessage = { id: string; conversationId?: string; eventId?: string };

export async function hideMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    moderatorId: string;
    messageId: string;
    reason?: string | null;
  }
): Promise<HiddenMessage | null> {
  const privateMessage = await tx.message.findUnique({
    where: { id: input.messageId },
    select: { id: true, hiddenAt: true, conversationId: true },
  });
  // A MESSAGE target is either a private message or an event chat message or
  // comment. Ids are UUIDs, so one id never matches both tables.
  const eventMessage = privateMessage
    ? null
    : await tx.eventChatMessage.findUnique({
        where: { id: input.messageId },
        select: { id: true, hiddenAt: true, eventId: true },
      });
  const fresh = privateMessage ?? eventMessage;
  if (!fresh) return null;
  if (!fresh.hiddenAt) {
    const hidden = {
      where: { id: fresh.id },
      data: { hiddenAt: new Date(), hiddenReason: input.reason?.trim() || null },
    };
    if (privateMessage) await tx.message.update(hidden);
    else await tx.eventChatMessage.update(hidden);
  }
  // The audit row is part of the same decision; a hide must never commit
  // without the moderator who made it.
  await recordModerationAction(
    {
      moderatorId: input.moderatorId,
      action: 'MESSAGE_HIDDEN',
      targetType: 'MESSAGE',
      targetId: fresh.id,
      reason: input.reason,
    },
    tx
  );
  return fresh;
}

export function emitMessageHidden(message: HiddenMessage): void {
  if (message.eventId) {
    emitEventChatChanged(message.eventId);
    return;
  }
  getSocketIO()?.to(`conv_${message.conversationId}`).emit('message_hidden', {
    messageId: message.id,
    conversationId: message.conversationId,
  });
}

export async function hideMessage(input: {
  moderatorId: string;
  messageId: string;
  reason?: string | null;
}) {
  const message = await prisma.$transaction((tx) => hideMessageInTransaction(tx, input));
  if (!message) return null;
  emitMessageHidden(message);
  return { id: message.id };
}

export async function restoreMessage(input: { moderatorId: string; messageId: string }) {
  const message = await prisma.$transaction(async (tx) => {
    const privateMessage = await tx.message.findUnique({
      where: { id: input.messageId },
      select: { id: true, conversationId: true },
    });
    const eventMessage = privateMessage
      ? null
      : await tx.eventChatMessage.findUnique({
          where: { id: input.messageId },
          select: { id: true, eventId: true },
        });
    const fresh: HiddenMessage | null = privateMessage ?? eventMessage;
    if (!fresh) return null;
    const restored = {
      where: { id: fresh.id },
      data: { hiddenAt: null, hiddenReason: null },
    };
    if (privateMessage) await tx.message.update(restored);
    else await tx.eventChatMessage.update(restored);
    await recordModerationAction(
      {
        moderatorId: input.moderatorId,
        action: 'MESSAGE_RESTORED',
        targetType: 'MESSAGE',
        targetId: fresh.id,
      },
      tx
    );
    return fresh;
  });
  if (!message) return null;
  if (message.eventId) {
    emitEventChatChanged(message.eventId);
    return { id: message.id };
  }
  getSocketIO()?.to(`conv_${message.conversationId}`).emit('message_restored', {
    messageId: message.id,
    conversationId: message.conversationId,
  });
  return { id: message.id };
}

export async function hideEventInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    moderatorId: string;
    eventId: string;
    reason?: string | null;
  }
): Promise<{ id: string } | null> {
  const event = await tx.event.findUnique({
    where: { id: input.eventId },
    select: { id: true, hiddenAt: true },
  });
  if (!event) return null;
  // Serialize hide with RSVP/accept/approve/edit: those transactions hold this
  // same per-event advisory lock. A hide therefore either wins before their
  // fresh check (they abort) or waits until their write commits and scrubs it.
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${event.id})::bigint)::text AS locked`;
  const fresh = await tx.event.findUnique({
    where: { id: event.id },
    select: {
      hiddenAt: true,
      invites: {
        select: {
          id: true,
          senderId: true,
          sender: { select: { locale: true } },
        },
      },
    },
  });
  if (!fresh) return null;
  if (!fresh.hiddenAt) {
    await tx.event.update({
      where: { id: event.id },
      data: { hiddenAt: new Date(), hiddenReason: input.reason?.trim() || null },
    });
  }
  // Scope the legacy greeting scrub to the participant who actually sent the
  // invitation. `clientMessageId` is user-controlled, so a bare id match
  // would let one participant rewrite another participant's message. The
  // replacement is grouped by the sender's locale, so a Swedish thread keeps
  // Swedish system copy instead of one hardcoded Persian string.
  const greetingFilters = new Map<
    Language,
    Array<{ clientMessageId: string; senderId: string; isSystem: boolean }>
  >();
  for (const invite of fresh.invites) {
    const language = inviteLanguage(invite.sender?.locale);
    const filters = greetingFilters.get(language) ?? [];
    filters.push({
      clientMessageId: `greeting:${invite.id}`,
      senderId: invite.senderId,
      isSystem: true,
    });
    greetingFilters.set(language, filters);
  }
  // A hidden event must not remain visible through an already queued in-app
  // notice or an unsent lifecycle email. SENT mail cannot be recalled, but
  // deleting pending rows prevents a retry or another replica from sending it.
  await tx.notification.deleteMany({ where: { data: { contains: event.id } } });
  await tx.chatConversation.updateMany({
    where: { invite: { eventId: event.id } },
    // The title is scrubbed, not translated: a word here would pick one
    // participant's language and show English (or Persian) in the other's
    // thread. The event emoji keeps the context line readable without words.
    data: { contextTitle: '🎉' },
  });
  // The auto-greeting is a system-derived copy, so hide removes it. Arbitrary
  // user-authored messages are not rewritten: they are private
  // content/evidence, and a substring match cannot reliably identify an
  // Event title. See README "Hidden-event visibility guarantee".
  for (const [language, filters] of greetingFilters) {
    await tx.message.updateMany({
      where: { OR: filters },
      data: {
        text: inviteGreeting(language, 'EVENT'),
        clientMessageId: null,
      },
    });
  }
  await tx.emailOutbox.deleteMany({
    where: {
      status: { in: ['PENDING', 'SENDING', 'FAILED'] },
      OR: [
        { dedupeKey: { startsWith: `event-reminder:${event.id}:` } },
        { dedupeKey: { startsWith: `event_updated:${event.id}:` } },
        { dedupeKey: { startsWith: `event_cancelled:${event.id}:` } },
        { dedupeKey: { startsWith: `event-rsvp:${event.id}:` } },
        { kind: 'weekly_digest', text: { contains: event.id } },
        { dedupeKey: { startsWith: `invite-received:${event.id}:` } },
        { dedupeKey: { startsWith: `invite-accepted:${event.id}:` } },
      ],
    },
  });
  // Keep the audit row in the same transaction as the visibility change: a
  // committed hide without its actor record is not an acceptable outcome.
  await recordModerationAction(
    {
      moderatorId: input.moderatorId,
      action: 'EVENT_HIDDEN',
      targetType: 'EVENT',
      targetId: event.id,
      reason: input.reason,
    },
    tx
  );
  return { id: event.id };
}

export async function finishEventHidden(eventId: string): Promise<void> {
  await emitEventVisibility(eventId, 'EVENT_HIDDEN');
  await invalidatePublicCache();
  // The public page now answers 404; tell IndexNow so it can drop the URL.
  void pingIndexNow(eventPageUrls(eventId));
}

export async function hideEvent(input: {
  moderatorId: string;
  eventId: string;
  reason?: string | null;
}) {
  const event = await prisma.$transaction((tx) => hideEventInTransaction(tx, input));
  if (!event) return null;
  await finishEventHidden(event.id);
  return event;
}

export async function restoreEvent(input: { moderatorId: string; eventId: string }) {
  const event = await prisma.$transaction(async (tx) => {
    // A restore is the inverse of hide and must serialize with it. Otherwise a
    // hide could commit after this read and leave a restored audit row for an
    // event whose final state is hidden.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${input.eventId})::bigint)::text AS locked`;
    const fresh = await tx.event.findUnique({
      where: { id: input.eventId },
      select: {
        id: true,
        title: true,
        privateVenue: true,
        privateVenueHistory: true,
        hiddenAt: true,
        host: { select: { deletedAt: true } },
      },
    });
    // Restoring an erased host's upcoming event would resurrect an account
    // that erasure already cancelled and tombstoned.
    if (!fresh || fresh.host.deletedAt) return null;
    await tx.event.update({
      where: { id: fresh.id },
      data: { hiddenAt: null, hiddenReason: null },
    });
    if (fresh.hiddenAt) {
      // Hide scrubbed the chat context to a generic label. Put the event title
      // back on restore, but keep a private address out of the chat list.
      await tx.chatConversation.updateMany({
        where: { invite: { eventId: fresh.id } },
        data: { contextTitle: redactEventText(fresh.title, fresh) },
      });
    }
    await recordModerationAction(
      {
        moderatorId: input.moderatorId,
        action: 'EVENT_RESTORED',
        targetType: 'EVENT',
        targetId: fresh.id,
      },
      tx
    );
    return fresh;
  });
  if (!event) return null;
  await emitEventVisibility(event.id, 'EVENT_RESTORED');
  await invalidatePublicCache();
  void pingIndexNow(eventPageUrls(event.id));
  return { id: event.id };
}

export type SuspendedUser = {
  id: string;
  email: string | null;
  locale: string | null;
  until: Date;
  suspendedAt: Date;
};

export async function suspendUserInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    moderatorId: string;
    userId: string;
    days: number;
    reason: string;
  }
): Promise<SuspendedUser | null> {
  const until = new Date(Date.now() + input.days * 24 * 60 * 60 * 1000);
  const suspendedAt = new Date();
  // Take the same per-user lock as erasure before reading or writing the row,
  // so a suspension cannot commit on a tombstoned account and an erasure that
  // runs after this transaction clears the suspension fields it set.
  if (!(await lockLiveUser(tx, input.userId, { forUpdate: true }))) return null;
  const user = await tx.user.findUnique({
    where: { id: input.userId },
    select: { id: true, email: true, locale: true, deletedAt: true },
  });
  if (!user || user.deletedAt) return null;

  // Revoke sessions in the same transaction as the suspension. If this fails,
  // the suspension rolls back instead of committing with live sessions.
  await tx.session.updateMany({
    where: { userId: user.id, revokedAt: null },
    data: revokedSessionData(),
  });
  await tx.pushSubscription.deleteMany({ where: { userId: user.id } });
  await tx.user.update({
    where: { id: user.id },
    data: {
      suspendedAt,
      suspendedUntil: until,
      suspensionReason: input.reason.trim(),
      suspendedBy: input.moderatorId,
    },
  });
  await recordModerationAction(
    {
      moderatorId: input.moderatorId,
      action: 'USER_SUSPENDED',
      targetType: 'USER',
      targetId: user.id,
      reason: input.reason,
      metadata: { until: until.toISOString() },
    },
    tx
  );
  // Queue the notice in the same transaction as the suspension. Erasure
  // clears queued mail under the same user locks, so neither ordering can
  // leave an account_suspended email for an erased account.
  const email = user.email;
  if (email) {
    const lang = isLanguage(user.locale) ? user.locale : 'fa';
    const mail = suspensionEmail(lang, {
      reason: input.reason.trim(),
      until,
      appealUrl: appealUrl({ ...user, email, until, suspendedAt }, lang),
    });
    await enqueueEmail(
      {
        to: email,
        subject: mail.subject,
        text: mail.text,
        kind: 'account_suspended',
        userId: user.id,
        locale: lang,
        dedupeKey: `suspension:${user.id}:${until.getTime()}`,
      },
      { client: tx }
    );
  }
  return { id: user.id, email: user.email, locale: user.locale, until, suspendedAt };
}

/**
 * Side effects that must wait until the suspension transaction commits:
 * disconnecting sockets and draining the notice queued in that transaction.
 */
export async function finishSuspension(user: SuspendedUser): Promise<void> {
  await invalidateNearbyCache();
  await invalidateUserSessionsCache(user.id);
  // Sessions were revoked and the notice queued in the transaction. A socket
  // adapter failure must not skip the outbox kick.
  kickEmailOutbox();
  try {
    getSocketIO()?.in(user.id).disconnectSockets(true);
  } catch (err) {
    console.error('[moderation] could not disconnect suspended sockets:', (err as Error).message);
  }
}

export async function suspendUser(input: {
  moderatorId: string;
  userId: string;
  days: number;
  reason: string;
}) {
  const user = await prisma.$transaction((tx) => suspendUserInTransaction(tx, input));
  if (!user) return null;
  await finishSuspension(user);
  return { id: user.id, suspendedUntil: user.until };
}

export async function unsuspendUser(input: { moderatorId: string; userId: string }) {
  const user = await prisma.user.findUnique({
    where: { id: input.userId },
    select: { id: true, deletedAt: true },
  });
  if (!user || user.deletedAt) return null;
  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: user.id },
      data: {
        suspendedAt: null,
        suspendedUntil: null,
        suspensionReason: null,
        suspendedBy: null,
      },
    });
    await recordModerationAction(
      {
        moderatorId: input.moderatorId,
        action: 'USER_UNSUSPENDED',
        targetType: 'USER',
        targetId: user.id,
      },
      tx
    );
  });
  await invalidateNearbyCache();
  await invalidateUserSessionsCache(user.id);
  return { id: user.id };
}