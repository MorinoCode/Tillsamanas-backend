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
  return {
    ...rest,
    photos: parsePhotos(rest.photos),
    languages: parseList(rest.languages),
    interests: parseList(rest.interests),
  };
}
