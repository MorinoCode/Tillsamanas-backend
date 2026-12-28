import { Response, NextFunction } from 'express';
import { prisma } from '../../db/prisma';
import { AuthenticatedRequest } from '../../middlewares/auth';
import { invalidatePublicCache } from '../../middlewares/publicCache';
import { clearPendingEventReminders } from '../../services/emailOutbox';
import { cancelEventAndNotify } from '../../services/eventLifecycle';
import { emitEventChatChanged, postEventSystemMessage } from '../../services/eventSystemMessages';
import type { EventChange } from '../../services/emailTemplates';
import { notifyEventAttendees } from '../../services/notifications';
import {
  eventPageUrls,
  indexNowEventUrls,
  isPublicEvent,
  pingIndexNow,
} from '../../services/indexNow';
import { recordAuthUnauthorized } from '../../services/authMetrics';
import { lockLiveUser } from '../../services/userLocks';
import { createEventSchema, updateEventSchema } from './events.schemas';
import {
  EXCLUSIVE_CATEGORY_DENIED,
  EXCLUSIVE_EVENT_CATEGORY,
  EventCancelledError,
  EventCapacityError,
  EventHiddenError,
  EventMissingError,
  canHostExclusive,
  cardOf,
  isHostEligible,
  loadHost,
  publicCopyLeaks,
} from './events.shared';

/** Host-owned create, edit and cancellation handlers. */
export const writeHandlers = {
  async createEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const hostId = req.user!.id;
      const host = await loadHost(hostId);
      if (!host || host.deletedAt) {
        recordAuthUnauthorized();
        return res.status(401).json({ success: false, message: 'Account not available' });
      }
      if (!isHostEligible(host)) {
        return res.status(403).json({
          success: false,
          code: 'HOST_VERIFICATION_REQUIRED',
          message: 'Verify your email or ask for manual approval before hosting an event.',
        });
      }

      const body = createEventSchema.parse(req.body);
      if (body.category === EXCLUSIVE_EVENT_CATEGORY && !canHostExclusive(host)) {
        return res.status(403).json(EXCLUSIVE_CATEGORY_DENIED);
      }
      if (
        publicCopyLeaks(
          {
            venue: body.venue,
            publicArea: body.publicArea,
            title: body.title,
            persianTitle: body.persianTitle,
            description: body.description,
          },
          [body.privateVenue]
        )
      ) {
        return res.status(400).json({
          success: false,
          message: 'The exact meeting point must not appear in public event copy',
        });
      }
      const isFree = body.priceSEK === 0;

      // Erasure takes the same per-user advisory lock before cancelling hosted
      // events and tombstoning the account. A create that wins the lock first
      // is cancelled by erasure's post-commit rescan; one that loses finds the
      // tombstone here and writes nothing.
      const event = await prisma.$transaction(async (tx) => {
        if (!(await lockLiveUser(tx, hostId))) return null;
        return tx.event.create({
          data: {
            ...body,
            isFree,
            hostId,
            attendees: { create: { userId: hostId, status: 'APPROVED' } },
          },
        });
      });
      if (!event) {
        recordAuthUnauthorized();
        return res.status(401).json({ success: false, message: 'Account not available' });
      }
      // A newly created gathering must be visible to guests right away.
      await invalidatePublicCache();
      // Tell IndexNow (Bing, Yandex) about the new public page; best effort.
      void pingIndexNow(indexNowEventUrls(event));
      // Best-effort notify non-blocked followers of this host about new public/approval gatherings.
      if (
        !event.isDemo &&
        event.joinPolicy !== 'INVITE_ONLY' &&
        typeof prisma.hostFollow?.findMany === 'function'
      ) {
        void Promise.resolve(
          prisma.hostFollow.findMany({
            where: {
              hostId,
              follower: {
                deletedAt: null,
                blocksMade: { none: { blockedId: hostId } },
                blocksReceived: { none: { blockerId: hostId } },
              },
            },
            select: { followerId: true },
            take: 1000,
          })
        )
          .then(async (followers) => {
            if (!Array.isArray(followers) || followers.length === 0) return;
            const payload = JSON.stringify({ eventId: event.id, eventTitle: event.title });
            for (let offset = 0; offset < followers.length; offset += 500) {
              const chunk = followers.slice(offset, offset + 500);
              await prisma.notification.createMany({
                data: chunk.map((f) => ({
                  userId: f.followerId,
                  type: 'HOST_NEW_EVENT',
                  data: payload,
                })),
              });
            }
          })
          .catch(() => {});
      }

      return res.status(201).json({
        success: true,
        message: 'Event created successfully',
        data: {
          id: event.id,
          title: event.title,
          startsAt: event.startsAt.toISOString(),
          city: event.city,
          formattedPrice: event.isFree ? 'Free' : `${event.priceSEK} kr`,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  async updateEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const hostId = req.user!.id;
      const { id } = req.params;
      const existing = await prisma.event.findUnique({ where: { id } });
      if (!existing) return res.status(404).json({ success: false, message: 'Event not found' });
      if (existing.hostId !== hostId) {
        return res.status(403).json({ success: false, message: 'Only the host can edit this event' });
      }
      if (existing.cancelledAt) {
        return res.status(409).json({ success: false, message: 'This event was cancelled' });
      }
      if (existing.hiddenAt) {
        return res.status(409).json({ success: false, message: 'This event is under moderation' });
      }
      const ended = existing.endsAt
        ? existing.endsAt.getTime() <= Date.now()
        : existing.startsAt.getTime() <= Date.now();
      if (ended) {
        return res.status(409).json({ success: false, message: 'This event has already ended' });
      }

      // The web picker has minute precision. Comparing exact milliseconds made
      // an event created with seconds (e.g. 10:36:30) look "changed" when the
      // form resent 10:36:00: a future event moved by 30 seconds, and a live
      // event was rejected as a new past start. Treat the same minute as the
      // same instant and keep the stored seconds.
      const sameMinute = (a: Date, b: Date) =>
        Math.floor(a.getTime() / 60_000) === Math.floor(b.getTime() / 60_000);

      const body = updateEventSchema.parse(req.body);
      // Only official platform accounts may move an event into the exclusive
      // category. An event already there keeps it, so a later edit or an
      // allowlist change never locks the host out of saving other fields.
      if (
        body.category === EXCLUSIVE_EVENT_CATEGORY &&
        existing.category !== EXCLUSIVE_EVENT_CATEGORY
      ) {
        const host = await loadHost(hostId);
        if (!host || !canHostExclusive(host)) {
          return res.status(403).json(EXCLUSIVE_CATEGORY_DENIED);
        }
      }
      const nextPrivateVenue =
        body.privateVenue !== undefined ? body.privateVenue : existing.privateVenue;
      if (
        publicCopyLeaks(
          {
            venue: body.venue ?? existing.venue,
            publicArea: body.publicArea ?? existing.publicArea,
            title: body.title ?? existing.title,
            persianTitle: body.persianTitle ?? existing.persianTitle,
            description: body.description ?? existing.description,
          },
          [existing.privateVenue, ...(existing.privateVenueHistory ?? []), nextPrivateVenue]
        )
      ) {
        return res.status(400).json({
          success: false,
          message: 'The exact meeting point must not appear in public event copy',
        });
      }
      const hasEndsAt = Object.prototype.hasOwnProperty.call(req.body, 'endsAt');
      const clearEndsAt = hasEndsAt && (req.body.endsAt === null || req.body.endsAt === '');
      const suppliedStart = body.startsAt;
      const startUnchanged =
        suppliedStart !== undefined && sameMinute(suppliedStart, existing.startsAt);
      const startChanged = suppliedStart !== undefined && !startUnchanged;
      const startsAt = startChanged ? suppliedStart! : existing.startsAt;
      const suppliedEnd = body.endsAt;
      const endUnchanged =
        suppliedEnd !== undefined &&
        existing.endsAt !== null &&
        sameMinute(suppliedEnd, existing.endsAt);
      const endsAt = clearEndsAt
        ? null
        : suppliedEnd === undefined || endUnchanged
          ? existing.endsAt
          : suppliedEnd;
      // Only a start that actually moves must be in the future. The edit form
      // resends the current start with every save, so rejecting an unchanged
      // past instant made it impossible to correct the venue or capacity of an
      // event that has already begun.
      if (startChanged && suppliedStart!.getTime() <= Date.now() + 60_000) {
        return res.status(400).json({ success: false, message: 'startsAt must be in the future' });
      }
      if (endsAt && endsAt.getTime() <= startsAt.getTime()) {
        return res.status(400).json({ success: false, message: 'endsAt must be after startsAt' });
      }
      const materialChanges: EventChange[] = [];
      if (startChanged) {
        materialChanges.push('time');
      }
      if (hasEndsAt) {
        const previous = existing.endsAt?.getTime() ?? null;
        const next = endsAt?.getTime() ?? null;
        if (previous !== next) materialChanges.push('time');
      }
      if (body.venue && body.venue !== existing.venue) materialChanges.push('venue');
      if (
        body.privateVenue !== undefined &&
        (body.privateVenue || null) !== existing.privateVenue
      ) {
        materialChanges.push('venue');
      }
      if (
        body.privateDetails !== undefined &&
        (body.privateDetails || null) !== existing.privateDetails
      ) {
        materialChanges.push('venue');
      }
      if (body.city && body.city !== existing.city) materialChanges.push('city');
      if (body.spotsLeft !== undefined && body.spotsLeft !== existing.spotsLeft) {
        materialChanges.push('capacity');
      }
      if (body.title !== undefined && body.title !== existing.title) {
        materialChanges.push('title');
      }
      if (
        body.persianTitle !== undefined &&
        (body.persianTitle || null) !== existing.persianTitle
      ) {
        materialChanges.push('title');
      }
      if (body.publicArea !== undefined && body.publicArea !== existing.publicArea) {
        materialChanges.push('venue');
      }
      if (body.priceSEK !== undefined && body.priceSEK !== existing.priceSEK) {
        materialChanges.push('price');
      }

      // The chat announces only what moves people: when and where.
      const chatChange = [
        materialChanges.includes('time') ? 'time' : null,
        materialChanges.includes('venue') || materialChanges.includes('city') ? 'place' : null,
      ]
        .filter(Boolean)
        .join(',');

      const updated = await prisma
        .$transaction(async (tx) => {
          // The same per-event lock used by RSVP and cancellation makes
          // "lower capacity", "join the last place" and "cancel while editing"
          // serializable instead of racing.
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${id})::bigint)::text AS locked`;
          const fresh = await tx.event.findUnique({
            where: { id },
            select: {
              cancelledAt: true,
              hiddenAt: true,
              privateVenue: true,
              privateVenueHistory: true,
            },
          });
          if (!fresh) throw new EventMissingError();
          if (fresh.cancelledAt) throw new EventCancelledError();
          if (fresh.hiddenAt) throw new EventHiddenError();
          // Append inside the advisory lock. Computing history from the earlier
          // read lets two concurrent edits lose the other's previous venue.
          const nextVenue =
            body.privateVenue !== undefined
              ? body.privateVenue || null
              : fresh.privateVenue;
          const privateVenueHistory =
            body.privateVenue !== undefined &&
            nextVenue !== fresh.privateVenue &&
            fresh.privateVenue
              ? Array.from(
                  new Set([...(fresh.privateVenueHistory ?? []), fresh.privateVenue])
                )
              : undefined;
          if (body.spotsLeft !== undefined && body.spotsLeft !== null) {
            const attending = await tx.eventAttendee.count({
              where: { eventId: id, status: 'APPROVED' },
            });
            if (body.spotsLeft < attending) {
              throw new EventCapacityError(
                `Capacity cannot be lower than the ${attending} people already attending`
              );
            }
          }
          if (chatChange) {
            await postEventSystemMessage(tx, {
              eventId: id,
              senderId: hostId,
              type: 'EVENT_CHANGED',
              detail: chatChange,
            });
          }
          return tx.event.update({
            where: { id },
            data: {
              ...(body.title !== undefined ? { title: body.title } : {}),
              ...(body.persianTitle !== undefined ? { persianTitle: body.persianTitle } : {}),
              ...(body.category !== undefined ? { category: body.category } : {}),
              ...(startChanged ? { startsAt: suppliedStart! } : {}),
              ...(hasEndsAt ? { endsAt } : {}),
              ...(body.city !== undefined ? { city: body.city } : {}),
              ...(body.venue !== undefined ? { venue: body.venue } : {}),
              ...(body.priceSEK !== undefined
                ? { priceSEK: body.priceSEK, isFree: body.priceSEK === 0 }
                : {}),
              ...(body.imageUrl !== undefined ? { imageUrl: body.imageUrl } : {}),
              ...(body.spotsLeft !== undefined ? { spotsLeft: body.spotsLeft } : {}),
              ...(body.description !== undefined ? { description: body.description } : {}),
              ...(body.publicArea !== undefined ? { publicArea: body.publicArea } : {}),
              ...(body.privateVenue !== undefined ? { privateVenue: body.privateVenue || null } : {}),
              ...(privateVenueHistory ? { privateVenueHistory } : {}),
              ...(body.privateDetails !== undefined ? { privateDetails: body.privateDetails || null } : {}),
              ...(body.swishNumber !== undefined ? { swishNumber: body.swishNumber || null } : {}),
              ...(body.swishRecipient !== undefined ? { swishRecipient: body.swishRecipient || null } : {}),
              ...(body.latitude !== undefined ? { latitude: body.latitude } : {}),
              ...(body.longitude !== undefined ? { longitude: body.longitude } : {}),
              ...(body.joinPolicy !== undefined ? { joinPolicy: body.joinPolicy } : {}),
            },
            include: {
              host: { select: { name: true, avatarUrl: true, isVerified: true, deletedAt: true } },
            },
          });
        })
        .catch((error) => {
          if (error instanceof EventCapacityError) return null;
          // A DELETE can win the advisory lock between the controller's early
          // read and this transaction. Never let an edit land on a cancelled row.
          if (error instanceof EventCancelledError) return 'cancelled' as const;
          if (error instanceof EventHiddenError) return 'hidden' as const;
          if (error instanceof EventMissingError) return 'missing' as const;
          throw error;
        });
      if (updated === 'cancelled') {
        return res.status(409).json({ success: false, message: 'This event was cancelled' });
      }
      if (updated === 'hidden') {
        return res.status(409).json({ success: false, message: 'This event is under moderation' });
      }
      if (updated === 'missing') {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      if (!updated) {
        return res.status(400).json({
          success: false,
          message: 'Capacity cannot be lower than the people already attending',
        });
      }
      if (chatChange) emitEventChatChanged(id);
      // Title, venue, time and capacity all appear in the public feed.
      await invalidatePublicCache();
      // Edited pages are re-crawled sooner when IndexNow is configured.
      void pingIndexNow(indexNowEventUrls(updated));

      let notificationWarning = false;
      if (materialChanges.length > 0) {
        try {
          await clearPendingEventReminders(id);
        } catch (reminderError) {
          console.error('[events] could not clear stale reminders:', (reminderError as Error).message);
        }
        try {
          await notifyEventAttendees(updated, 'EVENT_UPDATED', [...new Set(materialChanges)]);
        } catch (noticeError) {
          notificationWarning = true;
          // The edit is already committed. Notification delivery is best effort
          // here; returning 500 would encourage a retry that cannot notify the
          // same change again.
          console.error('[events] update notice failed:', (noticeError as Error).message);
        }
      }

      return res.status(200).json({
        success: true,
        message: 'Event updated',
        notificationWarning,
        data: {
          ...cardOf(
            updated,
            await prisma.eventAttendee.count({ where: { eventId: id, status: 'APPROVED' } }),
            { isHost: true, approved: true }
          ),
          isGoing: true,
          rsvpStatus: 'APPROVED',
          isHost: true,
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /**
   * Cancellation is a soft state transition: the row and its attendee list stay
   * for history, while every surface stops offering Join.
   */
  async cancelEvent(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const hostId = req.user!.id;
      const { id } = req.params;
      const existing = await prisma.event.findUnique({ where: { id } });
      if (!existing) return res.status(404).json({ success: false, message: 'Event not found' });
      if (existing.hostId !== hostId) {
        return res.status(403).json({ success: false, message: 'Only the host can cancel this event' });
      }
      const ended = existing.endsAt
        ? existing.endsAt.getTime() <= Date.now()
        : existing.startsAt.getTime() <= Date.now();
      if (ended) {
        return res.status(409).json({ success: false, message: 'This event has already ended' });
      }

      if (existing.cancelledAt) {
        return res.status(200).json({
          success: true,
          alreadyCancelled: true,
          message: 'This event was already cancelled',
          data: {
            id: existing.id,
            cancelledAt: existing.cancelledAt.toISOString(),
            cancelledReason: existing.cancelledReason,
          },
        });
      }

      if (existing.hiddenAt) {
        return res.status(409).json({ success: false, message: 'This event is under moderation' });
      }

      const reason =
        typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : null;
      if (
        publicCopyLeaks(
          { cancelledReason: reason },
          [existing.privateVenue, ...(existing.privateVenueHistory ?? [])]
        )
      ) {
        return res.status(400).json({
          success: false,
          message: 'The cancellation reason must not contain the private meeting point',
        });
      }
      const result = await cancelEventAndNotify(id, reason);
      if (!result) {
        return res.status(404).json({ success: false, message: 'Event not found' });
      }
      if ('hidden' in result) {
        return res.status(409).json({ success: false, message: 'This event is under moderation' });
      }
      if (result.alreadyCancelled) {
        // A simultaneous DELETE won the claim. Do not notify the same guests
        // a second time; the state is already exactly what this request wants.
        return res.status(200).json({
          success: true,
          alreadyCancelled: true,
          message: 'This event was already cancelled',
          data: {
            id: result.event.id,
            cancelledAt: result.event.cancelledAt?.toISOString() ?? null,
            cancelledReason: result.event.cancelledReason,
          },
        });
      }
      // The page stays online in its cancelled state; ask for a fresh crawl.
      if (isPublicEvent(result.event)) {
        void pingIndexNow(eventPageUrls(result.event.id));
      }

      return res.status(200).json({
        success: true,
        message: result.notificationWarning
          ? 'Event cancelled, but some attendee notices or reminder cleanup could not be completed.'
          : 'Event cancelled. Attendees were notified.',
        notificationWarning: result.notificationWarning,
        data: {
          id: result.event.id,
          cancelledAt: result.event.cancelledAt?.toISOString() ?? null,
          cancelledReason: result.event.cancelledReason,
        },
      });
    } catch (err) {
      next(err);
    }
  },
};
