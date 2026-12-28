import { z } from 'zod';
import { homeImageSchema } from '../homeCards/homeCards.schemas';

const textSchema = z.object({
  name: z.string().trim().min(1).max(60),
  city: z.string().trim().min(1).max(60),
  bio: z.string().trim().max(300).default(''),
  // The card face shows at most three chips.
  interests: z.array(z.string().trim().min(1).max(30)).max(3).default([]),
});

export const homeMemberSchema = z.object({
  isActive: z.boolean(),
  imageUrl: homeImageSchema,
  age: z.number().int().min(18).max(120).nullable(),
  content: z.object({ fa: textSchema, sv: textSchema, en: textSchema }),
});
