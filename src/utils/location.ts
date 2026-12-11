import type { Language } from '../services/lang';

const UNKNOWN_LOCATION: Record<Language, string> = {
  fa: 'مکان نامشخص',
  sv: 'Plats ej angiven',
  en: 'Location not specified',
};

/**
 * The one place that composes a venue and a city. Missing data must become an
 * explicit unknown, never a trailing comma, a double space or a city default.
 */
export function formatLocation(
  venue: string | null | undefined,
  city: string | null | undefined,
  lang: Language = 'en'
): string {
  const cleanVenue = venue?.trim() || '';
  const cleanCity = city?.trim() || '';
  const normalizedVenue = cleanVenue.toLowerCase();
  const normalizedCity = cleanCity.toLowerCase();
  const venueAlreadyNamesCity =
    normalizedVenue === normalizedCity ||
    normalizedVenue
      .split(',')
      .some((part) => part.trim() === normalizedCity);
  if (cleanVenue && cleanCity && !venueAlreadyNamesCity) {
    return `${cleanVenue}, ${cleanCity}`;
  }
  return cleanVenue || cleanCity || UNKNOWN_LOCATION[lang];
}

