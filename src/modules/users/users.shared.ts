import { z } from 'zod';

// Same bounds as registration: the update endpoint used to accept an empty
// name, age 0/999 and any string as an avatar URL.
export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  // An empty string explicitly clears the location; any other value must be in
  // the controlled city list below.
  city: z.string().trim().max(80).optional(),
  age: z.coerce.number().int().min(16).max(99).optional(),
  bio: z.string().max(1000).optional(),
  interests: z.union([z.string().max(500), z.array(z.string().max(50)).max(30)]).optional(),
  languages: z.union([z.string().max(100), z.array(z.string().max(10)).max(10)]).optional(),
  isPrivateMode: z.boolean().optional(),
  isHosting: z.boolean().optional(),
  emailNotifications: z.boolean().optional(),
  eventReminders: z.boolean().optional(),
  weeklyDigest: z.boolean().optional(),
  locale: z.enum(['fa', 'sv', 'en']).optional(),
  // Reject javascript:/data:/protocol-relative URLs while allowing local /assets and http(s) URLs.
  avatarUrl: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .refine(
      (value) => (value.startsWith('/') && !value.startsWith('//')) || /^https?:\/\//.test(value),
      { message: 'avatarUrl must be an http(s) URL or a local path' }
    )
    .optional(),
  onboardingCompleted: z.boolean().optional(),
});

export const hostReviewSchema = z.object({
  note: z.string().trim().max(1000).optional(),
});

export const DEFAULT_NEARBY_LIMIT = 60;
export const MAX_NEARBY_LIMIT = 200;
export const MAX_NEARBY_OFFSET = 10_000;
export const MAX_RANDOM_LIMIT = 20;
export const PREVIEW_LIMIT = 12;
export const PREVIEW_INTERESTS = 3;
export const PREVIEW_MIN_AGE = 18;
export const EARTH_RADIUS_KM = 6371;
export const KM_PER_DEGREE = 111.32;

export const PUBLIC_USER_FIELDS = {
  id: true,
  name: true,
  age: true,
  isVerified: true,
  avatarUrl: true,
  photos: true,
  city: true,
  languages: true,
  bio: true,
  interests: true,
  isHosting: true
} as const;

export function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function splitCsv(value: string | null | undefined): string[] {
  return (value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
