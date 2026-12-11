export const LANGUAGES = ['fa', 'sv', 'en'] as const;

export type Language = (typeof LANGUAGES)[number];

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value);
}

/** Locale-aware path prefix: Persian is the default and stays unprefixed. */
export function webPath(lang: Language, path: string): string {
  return lang === 'fa' ? path : `/${lang}${path}`;
}
