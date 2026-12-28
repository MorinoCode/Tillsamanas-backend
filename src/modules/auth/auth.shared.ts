import { z } from 'zod';
import { generateToken } from '../../utils/jwt';
import { config } from '../../config';
import {
  hashAuthToken,
  issueAuthTokenWithCooldown,
} from '../../services/authTokens';
import { enqueueEmail } from '../../services/emailOutbox';
import { emailVerificationEmail, passwordResetEmail } from '../../services/emailTemplates';
import { isLanguage, webPath, type Language } from '../../services/lang';
import { disconnectSessionSockets, getSocketIO } from '../chat/chat.gateway';

export const SALT_ROUNDS = 12;

// Emails are stored and compared lowercased. Otherwise "Ali@Example.com" and
// "ali@example.com" became two accounts, and the second could not sign in with
// the exact address it registered with.
export const emailSchema = z
  .string()
  .trim()
  .max(254, 'Email address is too long')
  .email('Invalid email address')
  .transform((value) => value.toLowerCase());

export const languageSchema = z.enum(['fa', 'sv', 'en']).optional();

export const registerSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(200, 'Password must be at most 200 characters'),
  // Onboarding asks for both. Until they are stored, requireAuth keeps the
  // account out of every member route.
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(80).optional(),
  age: z.coerce.number().int().min(16, 'You must be at least 16').max(99).optional(),
  city: z.string().trim().min(1).max(80).optional(),
  acceptGuidelines: z.literal(true, {
    error: 'You must accept the community guidelines',
  }),
  // The version whose text the form showed. Clients that send it get a clear
  // 409 when the guidelines changed while the page was open.
  guidelinesVersion: z.string().trim().min(1).max(64).optional(),
  bio: z.string().max(1000).optional(),
  interests: z.union([z.string().max(500), z.array(z.string().max(50)).max(30)]).optional(),
  languages: z.union([z.string().max(100), z.array(z.string().max(10)).max(10)]).optional(),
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
  lang: languageSchema,
});

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required').max(200, 'Password must be at most 200 characters'),
  lang: languageSchema,
});

export const forgotSchema = z.object({
  email: emailSchema,
  lang: languageSchema,
});

export const resetSchema = z.object({
  token: z.string().trim().min(16).max(200),
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(200, 'Password must be at most 200 characters'),
});

export const tokenSchema = z.object({
  token: z.string().trim().min(16).max(200),
});

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required').max(200),
    newPassword: z.string().min(8, 'Password must be at least 8 characters').max(200),
  })
  .refine((value) => value.currentPassword !== value.newPassword, {
    path: ['newPassword'],
    message: 'New password must be different from the current password',
  });

// Cookie mode permits an empty body; the legacy schema keeps the exact
// validation and 400 response native clients already rely on.
export const cookieRefreshSchema = z.object({
  refreshToken: z.string().trim().min(16).max(500).optional(),
  lang: languageSchema,
});

export const bodyRefreshSchema = z.object({
  refreshToken: z.string().trim().min(16).max(500),
  lang: languageSchema,
});

export function languageOf(value: unknown): Language {
  return isLanguage(value) ? value : 'en';
}

export function authLink(lang: Language, path: string, token: string): string {
  return `${config.publicWebUrl}${webPath(lang, path)}?token=${encodeURIComponent(token)}`;
}

export async function issueAccessToken(
  user: { id: string; email: string | null },
  sessionId: string
) {
  return generateToken({ userId: user.id, email: user.email ?? undefined, sid: sessionId });
}

/** Closes live sockets for a member; a missing Socket.IO server is a no-op. */
export async function closeSessionSockets(
  userId: string,
  options: { onlySessionId?: string; keepSessionId?: string }
): Promise<void> {
  const io = getSocketIO();
  if (io) await disconnectSessionSockets(io, userId, options);
}

// One link per address per cooldown: repeating forgot-password or verification
// must not mail-bomb the inbox or invalidate the link the member already has.
const AUTH_EMAIL_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * Sends the verification link. A mail outage must not fail registration: the
 * account exists, and the user can request the link again from the profile.
 */
export async function sendVerification(
  user: { id: string; email: string | null },
  lang: Language
) {
  if (!user.email) return false;
  try {
    const issued = await issueAuthTokenWithCooldown(
      user.id,
      'EMAIL_VERIFY',
      AUTH_EMAIL_COOLDOWN_MS
    );
    if (!issued) return true;
    const { token } = issued;
    const template = emailVerificationEmail(lang, authLink(lang, '/auth/verify', token));
    await enqueueEmail({
      to: user.email,
      subject: template.subject,
      text: template.text,
      kind: 'auth_verify',
      dedupeKey: `auth-verify:${user.id}:${hashAuthToken(token)}`,
    });
    return true;
  } catch (err) {
    console.error('[auth] verification email could not be queued:', err);
    return false;
  }
}

export async function sendPasswordReset(
  user: { id: string; email: string | null },
  lang: Language
) {
  if (!user.email) return;
  const issued = await issueAuthTokenWithCooldown(
    user.id,
    'PASSWORD_RESET',
    AUTH_EMAIL_COOLDOWN_MS,
    { expectedEmail: user.email }
  );
  if (!issued) return;
  const { token } = issued;
  const template = passwordResetEmail(lang, authLink(lang, '/auth/reset', token));
  await enqueueEmail({
    to: user.email,
    subject: template.subject,
    text: template.text,
    kind: 'auth_reset',
    dedupeKey: `auth-reset:${user.id}:${hashAuthToken(token)}`,
  });
}
