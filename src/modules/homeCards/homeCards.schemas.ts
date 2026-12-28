import { z } from 'zod';

const textSchema = z.object({
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(120).default(''),
  description: z.string().trim().max(600).default(''),
  buttonLabel: z.string().trim().min(1).max(40),
  // The card layout has exactly four fact slots.
  stats: z
    .array(
      z.object({
        value: z.string().trim().min(1).max(24),
        label: z.string().trim().max(24).default(''),
      })
    )
    .max(4)
    .default([]),
});

/** A path on our own site or an https URL; never `//host`, `/\host` or `javascript:`. */
const urlSchema = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => /^\/(?![/\\])/.test(value) || /^https:\/\/[^/]/.test(value), {
    message: 'Must be an https URL or a local path',
  });

// Local development serves its own uploads over http.
export const homeImageSchema = urlSchema.or(
  z.string().trim().max(2000).regex(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//)
);

export const homeCardSchema = z.object({
  isActive: z.boolean(),
  imageUrl: homeImageSchema,
  linkUrl: urlSchema,
  content: z.object({ fa: textSchema, sv: textSchema, en: textSchema }),
});

export const homeCardOrderSchema = z.object({ ids: z.array(z.string().min(1).max(128)).max(200) });
