import { z } from 'zod';
import { httpError } from '../../utils/httpError';

export const sendInviteSchema = z
  .object({
    recipientId: z.string().min(1),
    type: z.enum(['EVENT', 'PLAN']),
    eventId: z.string().min(1).optional(),
    planType: z.string().max(80).optional(),
    planWhen: z.string().max(80).optional(),
    planLocation: z.string().max(160).optional(),
    planNote: z.string().max(1000).optional(),
  })
  .superRefine((value, ctx) => {
    // An EVENT invite without an event produced a dead invitation and a
    // nonsense chat title ("☕ undefined, Next week").
    if (value.type === 'EVENT' && !value.eventId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['eventId'],
        message: 'eventId is required for EVENT invitations',
      });
    }
    // A PLAN invitation has no event; accepting one with a hidden eventId
    // would attach the recipient to an event without host/attendee authority.
    if (value.type === 'PLAN' && value.eventId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['eventId'],
        message: 'eventId is only allowed for EVENT invitations',
      });
    }
  });

export const SAFE_SENDER_SELECT = {
  id: true,
  name: true,
  age: true,
  city: true,
  avatarUrl: true,
  isVerified: true,
} as const;

// A pending-invite rule stops inbox spam, but a pair could still churn
// decline/resend forever. Cap the whole pair, in either direction, per day.
export const PAIR_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_INVITES_PER_PAIR = 5;

export async function rejectCancelledEvent(): Promise<never> {
  throw httpError(409, 'The event for this invitation was cancelled');
}
