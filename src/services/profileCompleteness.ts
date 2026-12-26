export type MissingProfileField = 'name' | 'age' | 'city' | 'interests';

export interface ProfileCompletenessInput {
  name?: string | null;
  age?: number | null;
  city?: string | null;
  interests?: string | string[] | null;
}

/**
 * Single source of truth for whether a member has provided all required
 * profile fields. OAuth sign-ups (Google/Apple) and partial registrations
 * never bypass onboarding by closing the page or logging back in.
 */
export function getMissingProfileFields(user: ProfileCompletenessInput): MissingProfileField[] {
  const missing: MissingProfileField[] = [];

  if (typeof user.name !== 'string' || user.name.trim().length < 2) {
    missing.push('name');
  }

  if (
    typeof user.age !== 'number' ||
    !Number.isInteger(user.age) ||
    user.age < 16 ||
    user.age > 99
  ) {
    missing.push('age');
  }

  if (typeof user.city !== 'string' || user.city.trim().length === 0) {
    missing.push('city');
  }

  const interests = Array.isArray(user.interests)
    ? user.interests.filter((item) => typeof item === 'string' && item.trim().length > 0)
    : typeof user.interests === 'string'
      ? user.interests
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];

  if (interests.length === 0) {
    missing.push('interests');
  }

  return missing;
}

export function isProfileComplete(user: ProfileCompletenessInput): boolean {
  return getMissingProfileFields(user).length === 0;
}
