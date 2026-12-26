import { isOfficialHostEmail } from './officialHost';
import { getMissingProfileFields } from '../services/profileCompleteness';

function parseList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parsePhotos(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string' && value) {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The only user object the API returns. Password hashes never leave the server,
 * and the comma/JSON storage columns are normalised once instead of in every
 * controller.
 */
export function serializeUser(user: Record<string, any>) {
  // MFA relations and any accidental secret column stay server-side even when
  // a handler loads them for verification.
  const hasPassword = typeof user.password === 'string' && user.password.length > 0;
  const {
    password: _password,
    totpSecretEnc: _totpSecretEnc,
    recoveryCodeHashes: _recoveryCodeHashes,
    lastTotpStep: _lastTotpStep,
    mfa: _mfa,
    mfaChallenges: _mfaChallenges,
    passkeys: _passkeys,
    webauthnCredentials: _webauthnCredentials,
    ...rest
  } = user;
  const photos = parsePhotos(rest.photos);
  const languages = parseList(rest.languages);
  const interests = parseList(rest.interests);
  const missingProfileFields = getMissingProfileFields({
    name: rest.name,
    age: rest.age,
    city: rest.city,
    interests,
  });

  return {
    ...rest,
    hasPassword,
    // Derived from the account email so clients never decide for themselves
    // who may publish in the reserved Tillsamanas-exclusive category.
    canHostExclusive: isOfficialHostEmail(rest.email),
    photos,
    languages,
    interests,
    missingProfileFields,
    profileComplete: missingProfileFields.length === 0,
  };
}
