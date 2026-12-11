import { Router } from 'express';
import { EventsController } from './events.controller';
import { requireAuth, optionalAuth } from '../../middlewares/auth';

const router = Router();

router.get('/', optionalAuth as any, EventsController.listEvents as any);
router.post('/', requireAuth as any, EventsController.createEvent as any);
router.get('/:id/calendar.ics', optionalAuth as any, EventsController.calendar as any);
router.get('/:id', optionalAuth as any, EventsController.getEventById as any);
router.patch('/:id', requireAuth as any, EventsController.updateEvent as any);
router.delete('/:id', requireAuth as any, EventsController.cancelEvent as any);
router.post('/:id/rsvp', requireAuth as any, EventsController.toggleRSVP as any);
router.post('/:id/attendees/:userId/approve', requireAuth as any, EventsController.approveAttendee as any);
router.post('/:id/attendees/:userId/decline', requireAuth as any, EventsController.declineAttendee as any);

export const eventRoutes = router;

