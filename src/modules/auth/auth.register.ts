import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../db/prisma';
import { serializeUser } from '../../utils/serializeUser';
import { config } from '../../config';
import { createSession } from '../../services/sessions';
import { touchKnownDevice } from '../../services/devices';
import { COMMUNITY_GUIDELINES_VERSION as GUIDELINES_VERSION } from '../../services/guidelines';
import { findCity } from '../../data/cities';
import type { AuthenticatedRequest } from '../../middlewares/auth';
import { refreshCapability, setRefreshCookie } from '../../services/refreshCookie';
import {
  SALT_ROUNDS,
  issueAccessToken,
  languageOf,
  registerSchema,
  sendVerification,
} from './auth.shared';

export const registerHandlers = {
  /**
   * The single runtime source of truth for the refresh transport. The website
   * reads this before deciding whether credentials live in a cookie or in the
   * response body; it never needs a paired build-time flag.
   */
  capabilities(req: Request, res: Response) {
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: refreshCapability(req.get('origin')) });
  },

  async register(req: Request, res: Response, next: NextFunction) {
    try {
      const {
        email,
        password,
        name,
        age,
        city,
        bio,
        interests,
        languages,
        avatarUrl,
        lang,
        guidelinesVersion,
      } = registerSchema.parse(req.body);

      const selectedCity = city ? findCity(city) : null;
      if (city && !selectedCity) {
        return res.status(400).json({
          success: false,
          message: 'Choose a city from the list',
        });
      }
      if (guidelinesVersion !== undefined && guidelinesVersion !== GUIDELINES_VERSION) {
        return res.status(409).json({
          success: false,
          code: 'GUIDELINES_OUTDATED',
          message: 'The community guidelines changed. Reload and read the current version.',
          currentVersion: GUIDELINES_VERSION,
        });
      }

      // Case-insensitive so rows created before normalization are recognised
      // rather than duplicated.
      const existing = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists',
        });
      }

      const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
      const interestsStr = Array.isArray(interests) ? interests.join(',') : interests || '';
      const languagesStr = Array.isArray(languages) ? languages.join(',') : languages || 'FA,SV,EN';
      // A local, neutral placeholder. Never another person's face.
      const finalAvatar = avatarUrl || '/assets/images/avatar-placeholder.png';

      const user = await prisma.user
        .create({
          data: {
            email,
            password: passwordHash,
            name: name ?? '',
            age: age ?? null,
            // Unknown is honest: never place a new member in Stockholm by
            // default just because the schema used to have that default.
            city: selectedCity?.name ?? '',
            latitude: selectedCity?.latitude ?? null,
            longitude: selectedCity?.longitude ?? null,
            locale: languageOf(lang),
            guidelinesVersion: GUIDELINES_VERSION,
            guidelinesAcceptedAt: new Date(),
            avatarUrl: finalAvatar,
            photos: JSON.stringify([finalAvatar]),
            // Empty is honest: the member fills these in on their profile.
            bio: bio || '',
            interests: interestsStr,
            languages: languagesStr,
          },
        })
        .catch((err: any) => {
          if (err?.code === 'P2002') return null;
          throw err;
        });

      if (!user) {
        return res.status(409).json({
          success: false,
          message: 'An account with this email already exists',
        });
      }

      const session = await createSession(user.id, req.get('user-agent') ?? undefined);
      const accessToken = await issueAccessToken(user, session.sessionId);
      setRefreshCookie(res, session.refreshToken, session.expiresAt);
      // Seed the registration device without a "new device" alert: the person
      // who just created the account is already at the keyboard.
      try {
        await touchKnownDevice(user, req, { alertOnNew: false });
      } catch (err) {
        console.error('[security] registration device could not be recorded:', (err as Error).message);
      }
      // Enqueue before responding. Provider delivery stays asynchronous and
      // retried by the outbox, but the durable row must exist before the
      // registration response can be lost with the process.
      const verificationSent = await sendVerification(user, languageOf(lang));

      return res.status(201).json({
        success: true,
        message: 'Account created successfully',
        data: {
          token: accessToken,
          // Cookie mode never returns the long-lived credential in JSON.
          ...(config.authRefreshCookie ? {} : { refreshToken: session.refreshToken }),
          refreshExpiresAt: session.expiresAt.toISOString(),
          isNewUser: true,
          emailVerificationSent: verificationSent,
          user: serializeUser(user),
        },
      });
    } catch (err) {
      next(err);
    }
  },

  /** Records a fresh acceptance when the public guidelines version changes. */
  async acceptGuidelines(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const { version } = z.object({ version: z.string().trim().min(1) }).parse(req.body);
      if (version !== GUIDELINES_VERSION) {
        return res.status(409).json({
          success: false,
          code: 'GUIDELINES_OUTDATED',
          message: 'The community guidelines changed. Reload and read the current version.',
          currentVersion: GUIDELINES_VERSION,
        });
      }

      const user = await prisma.user.update({
        where: { id: req.user!.id },
        data: {
          guidelinesVersion: GUIDELINES_VERSION,
          guidelinesAcceptedAt: new Date(),
        },
      });

      return res.status(200).json({
        success: true,
        message: 'Guidelines accepted',
        data: serializeUser(user),
      });
    } catch (err) {
      next(err);
    }
  },
};
