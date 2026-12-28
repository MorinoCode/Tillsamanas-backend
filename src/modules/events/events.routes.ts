import { Router } from 'express';
import { EventsController } from './events.controller';
import { requireAuth, optionalAuth } from '../../middlewares/auth';
import { eventLimiter, messageLimiter } from '../../middlewares/rateLimit';

const router = Router();

router.get('/', optionalAuth as any, EventsController.listEvents as any);
router.post('/', requireAuth as any, eventLimiter, EventsController.createEvent as any);
router.get('/bookmarks', requireAuth as any, EventsController.listBookmarks as any);
router.get('/mine', requireAuth as any, EventsController.listMyEvents as any);
router.get('/calendar.ics', EventsController.publicCalendarFeed as any);
router.get('/my-calendar/link', requireAuth as any, EventsController.personalCalendarLink as any);
router.get('/my-calendar.ics', EventsController.personalCalendarFeed as any);
router.get('/:id/calendar.ics', optionalAuth as any, EventsController.calendar as any);
router.get('/:id/chat', requireAuth as any, EventsController.listEventChat as any);
router.post('/:id/chat', requireAuth as any, messageLimiter, EventsController.sendEventChatMessage as any);
router.get('/:id/comments', requireAuth as any, EventsController.listEventComments as any);
router.post('/:id/comments', requireAuth as any, messageLimiter, EventsController.sendEventComment as any);
router.patch('/:id/messages/:messageId', requireAuth as any, messageLimiter, EventsController.editEventMessage as any);
router.delete('/:id/messages/:messageId', requireAuth as any, messageLimiter, EventsController.deleteEventMessage as any);
router.put('/:id/mute', requireAuth as any, messageLimiter, EventsController.muteEvent as any);
router.delete('/:id/mute', requireAuth as any, messageLimiter, EventsController.unmuteEvent as any);
router.post('/:id/waitlist', requireAuth as any, messageLimiter, EventsController.joinWaitlist as any);
router.delete('/:id/waitlist', requireAuth as any, messageLimiter, EventsController.leaveWaitlist as any);
router.post('/:id/bookmark', requireAuth as any, messageLimiter, EventsController.bookmarkEvent as any);
router.delete('/:id/bookmark', requireAuth as any, messageLimiter, EventsController.unbookmarkEvent as any);
router.get('/:id', optionalAuth as any, EventsController.getEventById as any);
router.patch('/:id', requireAuth as any, eventLimiter, EventsController.updateEvent as any);
router.delete('/:id', requireAuth as any, eventLimiter, EventsController.cancelEvent as any);
router.delete('/:id/permanent', requireAuth as any, eventLimiter, EventsController.deleteEventPermanently as any);
router.post('/:id/rsvp', requireAuth as any, messageLimiter, EventsController.toggleRSVP as any);
router.post('/:id/attendees/:userId/approve', requireAuth as any, messageLimiter, EventsController.approveAttendee as any);
router.post('/:id/attendees/:userId/decline', requireAuth as any, messageLimiter, EventsController.declineAttendee as any);
router.post('/:id/attendees/:userId/remove', requireAuth as any, messageLimiter, EventsController.removeAttendee as any);
router.post('/:id/attendees/:userId/checkin', requireAuth as any, messageLimiter, EventsController.checkInAttendee as any);

export const eventRoutes = router;

