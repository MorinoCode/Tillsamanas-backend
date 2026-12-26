import { z } from 'zod';
import { findCity } from '../../data/cities';

const citySchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((value) => findCity(value) !== null, {
    message: 'Choose a city from the list',
  })
  .transform((value) => findCity(value)!.name);

const imageSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((value) => (value.startsWith('/') && !value.startsWith('//')) || /^https?:\/\//.test(value), {
    message: 'imageUrl must be an http(s) URL or a local path',
  });

// Update fields must not inherit the create-time defaults: a partial PATCH used
// to reset category, price and join policy because parsing supplied them.
// Stored codes are canonical uppercase, so `exclusive` cannot slip past the
// reserved-category guard or render as a blank category badge.
const categorySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((value) => value.toUpperCase());
const priceSchema = z.number().int().min(0).max(100000);
const joinPolicySchema = z.enum(['OPEN', 'APPROVAL', 'INVITE_ONLY']);

const swishNumberSchema = z
  .string()
  .trim()
  .max(20)
  .refine(
    (value) => {
      if (!value) return true;
      const digits = value.replace(/[\s-]/g, '');
      return /^(?:\+467\d{8}|07\d{8}|123\d{7})$/.test(digits);
    },
    { message: 'Enter a valid Swedish Swish number (07XXXXXXXX or 123XXXXXXX)' }
  )
  .nullable()
  .optional();

const eventBaseFields = {
  title: z.string().trim().min(3).max(180),
  persianTitle: z.string().trim().max(180).optional(),
  category: categorySchema,
  startsAt: z.coerce.date(),
  endsAt: z.preprocess(
    (value) => (value === null || value === '' ? undefined : value),
    z.coerce.date().optional()
  ),
  // Never default a gathering to Stockholm: the API's city must match the
  // poster's real choice, exactly like a member profile.
  city: citySchema,
  venue: z.string().trim().min(1).max(180),
  priceSEK: priceSchema,
  imageUrl: imageSchema,
  spotsLeft: z.number().int().min(1).max(10000).nullable().optional(),
  description: z.string().trim().min(1).max(5000),
  // The public label / neighbourhood. `venue` is kept as the legacy display
  // column, while the exact meeting point lives in `privateVenue`.
  publicArea: z.string().trim().max(180).optional(),
  // The web form sends null when a host clears an optional private field.
  // Rejecting null made an ordinary event without a private address fail 400.
  privateVenue: z.string().trim().max(180).nullable().optional(),
  privateDetails: z.string().trim().max(2000).nullable().optional(),
  swishNumber: swishNumberSchema,
  swishRecipient: z.string().trim().max(100).nullable().optional(),
  latitude: z.number().min(55).max(70).nullable().optional(),
  longitude: z.number().min(10).max(25).nullable().optional(),
  joinPolicy: joinPolicySchema,
};

const eventFields = {
  ...eventBaseFields,
  category: eventBaseFields.category.default('CULTURE'),
  priceSEK: eventBaseFields.priceSEK.default(0),
  joinPolicy: eventBaseFields.joinPolicy.default('OPEN'),
};

export const createEventSchema = z.object(eventFields).refine(
  (value) => value.startsAt.getTime() > Date.now() + 60_000,
  { message: 'startsAt must be in the future', path: ['startsAt'] }
).refine(
  (value) => !value.endsAt || value.endsAt.getTime() > value.startsAt.getTime(),
  { message: 'endsAt must be after startsAt', path: ['endsAt'] }
);

export const updateEventSchema = z.object({
  ...eventBaseFields,
  title: eventFields.title.optional(),
  category: categorySchema.optional(),
  startsAt: eventFields.startsAt.optional(),
  city: eventFields.city.optional(),
  venue: eventFields.venue.optional(),
  joinPolicy: joinPolicySchema.optional(),
  publicArea: eventFields.publicArea,
  privateVenue: eventFields.privateVenue,
  privateDetails: eventFields.privateDetails,
  swishNumber: swishNumberSchema,
  swishRecipient: eventFields.swishRecipient,
  latitude: eventFields.latitude,
  longitude: eventFields.longitude,
  priceSEK: priceSchema.optional(),
  imageUrl: eventFields.imageUrl.optional(),
  description: eventFields.description.optional(),
});

export const DEFAULT_EVENT_LIMIT = 50;
export const MAX_EVENT_LIMIT = 100;
export const MAX_DECISION_REASON = 500;
export const SHARED_EVENT_CONTEXT_LIMIT = 5;

export const attendeeDecisionSchema = z.object({
  // Optional: a host can decide quickly, but when they explain why the guest
  // receives that explanation in the notification. It is not a public field.
  reason: z.string().trim().max(MAX_DECISION_REASON).optional(),
});
