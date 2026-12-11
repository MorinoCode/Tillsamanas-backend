import type { Language } from './lang';

/**
 * One owner for the labels shared by member mail and the preference pages:
 * the footer preference/unsubscribe labels, the security note and the page's
 * manage-preferences link. A wording change happens here, once.
 */
export interface EmailFooterCopy {
  preferences: string;
  unsubscribe: string;
  security: string;
  /** Page-only wording; falls back to `preferences` when absent. */
  preferencesLink?: string;
}

export const EMAIL_FOOTER_COPY: Record<Language, EmailFooterCopy> = {
  fa: {
    preferences: 'تنظیمات ایمیل',
    preferencesLink: 'مدیریت تنظیمات ایمیل',
    unsubscribe: 'لغو اشتراک ایمیل‌های عضوی',
    security: 'ایمیل‌های امنیتی مانند بازیابی رمز و تأیید ایمیل همیشه ارسال می‌شوند.',
  },
  sv: {
    preferences: 'E-postinställningar',
    unsubscribe: 'Avsluta prenumerationen på medlemsmejl',
    security: 'Säkerhetsmejl som lösenordsåterställning och e-postbekräftelse skickas alltid.',
  },
  en: {
    preferences: 'Email preferences',
    unsubscribe: 'Unsubscribe from member emails',
    security: 'Security emails (password reset and email verification) are always sent.',
  },
};

/** The page's link label; only Persian words it differently. */
export function managePreferencesLabel(lang: Language): string {
  const copy = EMAIL_FOOTER_COPY[lang];
  return copy.preferencesLink ?? copy.preferences;
}

/**
 * The page shell's security note. English words it slightly differently from
 * the mail footer ("such as" instead of parentheses), so both strings live
 * here verbatim rather than one silently replacing the other.
 */
export const EMAIL_PAGE_SECURITY: Record<Language, string> = {
  fa: EMAIL_FOOTER_COPY.fa.security,
  sv: EMAIL_FOOTER_COPY.sv.security,
  en: 'Security emails such as password reset and email verification are always sent.',
};
