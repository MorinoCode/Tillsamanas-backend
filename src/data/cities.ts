/**
 * The only cities a member can choose. Keeping the list here (instead of free
 * text) is what makes "nearby" truthful: every city has a real centre point,
 * and the API can derive coordinates from the member's choice.
 *
 * The web app mirrors the same names in `website/lib/cities.ts` for its select
 * controls. Coordinates are city-centre approximations, deliberately coarse:
 * discovery is a 50 km radar, not a street address.
 */
export interface SwedishCity {
  name: string;
  latitude: number;
  longitude: number;
}

export const SWEDISH_CITIES: SwedishCity[] = [
  { name: 'Stockholm', latitude: 59.3293, longitude: 18.0686 },
  { name: 'Göteborg', latitude: 57.7089, longitude: 11.9746 },
  { name: 'Malmö', latitude: 55.605, longitude: 13.0038 },
  { name: 'Uppsala', latitude: 59.8586, longitude: 17.6389 },
  { name: 'Västerås', latitude: 59.6099, longitude: 16.5448 },
  { name: 'Örebro', latitude: 59.2741, longitude: 15.2066 },
  { name: 'Linköping', latitude: 58.4109, longitude: 15.6216 },
  { name: 'Helsingborg', latitude: 56.0465, longitude: 12.6945 },
  { name: 'Jönköping', latitude: 57.7826, longitude: 14.1618 },
  { name: 'Norrköping', latitude: 58.5877, longitude: 16.1924 },
  { name: 'Lund', latitude: 55.7047, longitude: 13.191 },
  { name: 'Umeå', latitude: 63.8258, longitude: 20.263 },
  { name: 'Gävle', latitude: 60.6749, longitude: 17.1413 },
  { name: 'Borås', latitude: 57.721, longitude: 12.9401 },
  { name: 'Södertälje', latitude: 59.1955, longitude: 17.6253 },
  { name: 'Eskilstuna', latitude: 59.3666, longitude: 16.5077 },
  { name: 'Halmstad', latitude: 56.6745, longitude: 12.8578 },
  { name: 'Växjö', latitude: 56.879, longitude: 14.8059 },
  { name: 'Karlstad', latitude: 59.3793, longitude: 13.5036 },
  { name: 'Sundsvall', latitude: 62.3908, longitude: 17.3069 },
  { name: 'Luleå', latitude: 65.5848, longitude: 22.1547 },
  { name: 'Trollhättan', latitude: 58.2837, longitude: 12.2886 },
  { name: 'Östersund', latitude: 63.1767, longitude: 14.6357 },
  { name: 'Borlänge', latitude: 60.4858, longitude: 15.4371 },
  { name: 'Falun', latitude: 60.6036, longitude: 15.6257 },
  { name: 'Kalmar', latitude: 56.6634, longitude: 16.3568 },
  { name: 'Kristianstad', latitude: 56.0294, longitude: 14.1567 },
  { name: 'Skellefteå', latitude: 64.7507, longitude: 20.9528 },
  { name: 'Karlskrona', latitude: 56.1612, longitude: 15.5869 },
  { name: 'Visby', latitude: 57.6348, longitude: 18.2948 },
];

const BY_LOWER_NAME = new Map(SWEDISH_CITIES.map((city) => [city.name.toLowerCase(), city]));

/** Case-insensitive lookup; returns null for anything outside the list. */
export function findCity(name: string | null | undefined): SwedishCity | null {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return null;
  return BY_LOWER_NAME.get(trimmed.toLowerCase()) ?? null;
}

export const CITY_NAMES = SWEDISH_CITIES.map((city) => city.name);
