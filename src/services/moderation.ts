import { ModerationActionType, ModerationTargetType, Prisma } from '@prisma/client';
import { prisma } from '../db/prisma';
import { getSocketIO } from '../modules/chat/chat.gateway';
import { invalidatePublicCache } from '../middlewares/publicCache';
import { redactEventText } from './eventVisibility';
import { enqueueEmail } from './emailOutbox';
import { suspensionEmail } from './emailTemplates';
import { appealUrl } from './appealTokens';
import { isLanguage, type Language } from './lang';
import { revokedSessionData } from './sessions';
import { inviteGreeting, inviteLanguage } from './inviteCopy';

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

export async function hideMessageInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    moderatorId: string;
    messageId: string;
    reason?: string | null;
  }
): Promise<{ id: string; conversationId: string } | null> {
  const fresh = await tx.message.findUnique({
    where: { id: input.messageId },
    select: { id: true, hiddenAt: true, conversationId: true },
  });
  if (!fresh) return null;
  if (!fresh.hiddenAt) {
    await tx.message.update({
      where: { id: fresh.id },
      data: { hiddenAt: new Date(), hiddenReason: input.reason?.trim() || null },
    });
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

export function emitMessageHidden(message: { id: string; conversationId: string }): void {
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
    const fresh = await tx.message.findUnique({
      where: { id: input.messageId },
      select: { id: true, conversationId: true },
    });
    if (!fresh) return null;
    await tx.message.update({
      where: { id: fresh.id },
      data: { hiddenAt: null, hiddenReason: null },
    });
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
      },
    });
    if (!fresh) return null;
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
  return { id: event.id };
}

export type SuspendedUser = {
  id: string;
  email: string | null;
  locale: string | null;
  until: Date;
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
  await tx.user.update({
    where: { id: user.id },
    data: {
      suspendedAt: new Date(),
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
  return { id: user.id, email: user.email, locale: user.locale, until };
}

/**
 * Side effects that must wait until the suspension transaction commits:
 * revoking sessions, disconnecting sockets and the transactional notice with the
 * reason, end date and a signed appeal link that works without a session.
 */
export async function finishSuspension(user: SuspendedUser, reason: string): Promise<void> {
  // Sessions were revoked in the suspension transaction. Everything left is
  // best-effort: a socket adapter failure must not skip the appeal notice.
  try {
    getSocketIO()?.in(user.id).disconnectSockets(true);
  } catch (err) {
    console.error('[moderation] could not disconnect suspended sockets:', (err as Error).message);
  }

  if (!user.email) return;
  const lang = isLanguage(user.locale) ? user.locale : 'fa';
  const mail = suspensionEmail(lang, {
    reason: reason.trim(),
    until: user.until,
    appealUrl: appealUrl(user.id, user.until, lang),
  });
  try {
    await enqueueEmail({
      to: user.email,
      subject: mail.subject,
      text: mail.text,
      kind: 'account_suspended',
      userId: user.id,
      locale: lang,
      dedupeKey: `suspension:${user.id}:${user.until.getTime()}`,
    });
  } catch (err) {
    console.error('[moderation] suspension email could not be queued:', (err as Error).message);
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
  await finishSuspension(user, input.reason);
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
  return { id: user.id };
}