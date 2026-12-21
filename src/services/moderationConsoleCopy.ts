/**
 * Console copy and locale negotiation.
 *
 * The shell, queue labels, actions, confirmations and login messages live here
 * so the HTML/JS module holds behaviour only. English is the source shape; the
 * other locales must provide every key, and TypeScript rejects a missing one.
 */

export type ConsoleLocale = 'fa' | 'sv' | 'en';

export const CONSOLE_LOCALE_COOKIE = 'tills_console_lang';

const en = {
  title: 'Moderation console',
  skipToContent: 'Skip to content',
  language: 'Language',
  signOut: 'Sign out',
  signInTitle: 'Moderator sign-in',
  internalNote: 'Internal tool. Access is restricted by network allowlist.',
  readOnlyNote:
    'Read-only break-glass view. Decisions are made in the admin app.',
  email: 'Email',
  password: 'Password',
  continue: 'Continue',
  mfaLabel: 'Authenticator or recovery code',
  verifySignIn: 'Verify and sign in',
  tabsNewest: 'Newest',
  tabsUnread: 'Unread',
  tabsUrgent: 'Urgent',
  tabsOverdue: 'Overdue',
  tabsHost: 'Host reviews',
  tabsAppeals: 'Appeals',
  tabsAuth: 'Sign-ins',
  tabsSessions: 'Sessions',
  loadMore: 'Load more',
  retry: 'Try again',
  empty: 'No rows in this view.',
  offline:
    'You are offline. The queue on screen may be out of date. Reconnect, then try again.',
  rate: 'Too many requests. Wait a moment, then try again.',
  close: 'Close',
  loading: 'Loading…',
  loadFailed: 'Could not load (HTTP {status}).',
  rowCount: '{count} row(s)',
  summaryUnavailable: 'Summary unavailable.',
  sla: 'SLA: first response {first}h, urgent {urgent}h. Owner: {owner}{backup}. Escalation: {escalation}. Console: {console}.',
  slaBackup: ' (backup: {name})',
  unassigned: 'unassigned',
  notConfigured: 'not configured',
  statPending: 'Pending',
  statUnread: 'Unread',
  statUrgent: 'Urgent',
  statOverdue: 'Overdue',
  statAppeals: 'Appeals',
  statHost: 'Host reviews',
  colWhen: 'When',
  colReason: 'Reason',
  colTarget: 'Target',
  colRead: 'Read',
  colStatus: 'Status',
  colMember: 'Member',
  colNote: 'Note',
  colEmail: 'Email',
  colEvent: 'Event',
  colIp: 'IP',
  colDetail: 'Detail',
  colCreated: 'Created',
  colDevice: 'Device',
  colIdle: 'Idle expires',
  colAbsolute: 'Absolute expires',
  colCurrent: 'Current',
  valueYes: 'yes',
  valueNo: 'no',
  valueUnread: 'unread',
  valueReview: 'review',
  valueRevoked: 'revoked',
  valuePENDING: 'Pending',
  valueREVIEWED: 'Reviewed',
  valueDISMISSED: 'Dismissed',
  valueAPPROVED: 'Approved',
  valueREJECTED: 'Rejected',
  valueACCEPTED: 'Accepted',
  targetUSER: 'User',
  targetPROFILE: 'Profile',
  targetEVENT: 'Event',
  targetMESSAGE: 'Message',
  reasonHARASSMENT: 'Harassment',
  reasonSPAM: 'Spam',
  reasonFAKE_PROFILE: 'Fake profile',
  reasonINAPPROPRIATE_CONTENT: 'Inappropriate content',
  reasonSAFETY_RISK: 'Safety risk',
  reasonOTHER: 'Other',
  open: 'Open',
  viewEvidence: 'View evidence',
  reportTitle: 'Report {id}',
  appealTitle: 'Appeal {id}',
  metaCreated: 'Created',
  metaStatus: 'Status',
  metaReason: 'Reason',
  metaDetails: 'Details',
  metaTarget: 'Target',
  metaTargetUser: 'Target user',
  metaReporter: 'Reporter',
  metaReadAt: 'Read at',
  metaResolution: 'Resolution',
  metaFiled: 'Filed',
  metaMember: 'Member',
  metaSuspension: 'Suspension reason',
  metaSuspendedUntil: 'Suspended until',
  metaMessage: 'Message',
  metaDecision: 'Decision',
  evidenceRecorded: 'Evidence view recorded.',
  couldNotLoadEvidence: 'Could not load evidence (HTTP {status}).',
  couldNotSignOut: 'Could not sign out (HTTP {status}).',
  loginChecking: 'Checking…',
  mfaNotEnrolled: 'MFA is not enrolled for this account. Ask an operator to enroll it.',
  signInFailed: 'Sign-in failed.',
  enterCode: 'Enter the code from your authenticator app.',
  verifying: 'Verifying…',
  verificationFailed: 'Verification failed.',
  unreachable: 'Could not reach the server. Check the connection and try again.',
} as const;

export type ConsoleCopyKey = keyof typeof en;
type ConsoleStrings = Record<ConsoleCopyKey, string>;

const fa: ConsoleStrings = {
  title: 'کنسول مدیریت',
  skipToContent: 'پرش به محتوا',
  language: 'زبان',
  signOut: 'خروج',
  signInTitle: 'ورود مدیر',
  internalNote: 'ابزار داخلی. دسترسی با allowlist شبکه محدود شده است.',
  readOnlyNote:
    'نمای فقط‌خواندنی برای شرایط اضطراری. تصمیم‌ها در اپ مدیریت گرفته می‌شوند.',
  email: 'ایمیل',
  password: 'گذرواژه',
  continue: 'ادامه',
  mfaLabel: 'کد authenticator یا بازیابی',
  verifySignIn: 'تأیید و ورود',
  tabsNewest: 'جدیدترین',
  tabsUnread: 'نخوانده',
  tabsUrgent: 'فوری',
  tabsOverdue: 'دیرکرد',
  tabsHost: 'بررسی میزبان',
  tabsAppeals: 'اعتراض‌ها',
  tabsAuth: 'ورودها',
  tabsSessions: 'نشست‌ها',
  loadMore: 'بیشتر',
  retry: 'تلاش دوباره',
  empty: 'در این نما ردیفی وجود ندارد.',
  offline:
    'اتصال قطع شده است. صف روی صفحه ممکن است قدیمی باشد. دوباره وصل شوید و تلاش کنید.',
  rate: 'درخواست‌های زیادی فرستاده شد. کمی صبر کنید و دوباره تلاش کنید.',
  close: 'بستن',
  loading: 'در حال بارگذاری…',
  loadFailed: 'بارگذاری انجام نشد (HTTP {status}).',
  rowCount: '{count} ردیف',
  summaryUnavailable: 'خلاصه در دسترس نیست.',
  sla: 'SLA: پاسخ اول {first} ساعت، فوری {urgent} ساعت. مسئول: {owner}{backup}. ارجاع: {escalation}. کنسول: {console}.',
  slaBackup: ' (پشتیبان: {name})',
  unassigned: 'تعیین‌نشده',
  notConfigured: 'تنظیم‌نشده',
  statPending: 'در انتظار',
  statUnread: 'نخوانده',
  statUrgent: 'فوری',
  statOverdue: 'دیرکرد',
  statAppeals: 'اعتراض‌ها',
  statHost: 'بررسی میزبان',
  colWhen: 'زمان',
  colReason: 'دلیل',
  colTarget: 'هدف',
  colRead: 'خوانده‌شده',
  colStatus: 'وضعیت',
  colMember: 'عضو',
  colNote: 'یادداشت',
  colEmail: 'ایمیل',
  colEvent: 'رویداد',
  colIp: 'IP',
  colDetail: 'جزئیات',
  colCreated: 'ایجاد',
  colDevice: 'دستگاه',
  colIdle: 'انقضای بی‌کاری',
  colAbsolute: 'انقضای مطلق',
  colCurrent: 'فعلی',
  valueYes: 'بله',
  valueNo: 'خیر',
  valueUnread: 'نخوانده',
  valueReview: 'در بررسی',
  valueRevoked: 'لغوشده',
  valuePENDING: 'در انتظار',
  valueREVIEWED: 'بررسی‌شده',
  valueDISMISSED: 'ردشده',
  valueAPPROVED: 'تأییدشده',
  valueREJECTED: 'ردشده',
  valueACCEPTED: 'پذیرفته‌شده',
  targetUSER: 'کاربر',
  targetPROFILE: 'پروفایل',
  targetEVENT: 'رویداد',
  targetMESSAGE: 'پیام',
  reasonHARASSMENT: 'آزار و اذیت',
  reasonSPAM: 'هرزنامه',
  reasonFAKE_PROFILE: 'پروفایل جعلی',
  reasonINAPPROPRIATE_CONTENT: 'محتوای نامناسب',
  reasonSAFETY_RISK: 'خطر ایمنی',
  reasonOTHER: 'دیگر',
  open: 'بازکردن',
  viewEvidence: 'مشاهدهٔ شواهد',
  reportTitle: 'گزارش {id}',
  appealTitle: 'اعتراض {id}',
  metaCreated: 'ایجاد',
  metaStatus: 'وضعیت',
  metaReason: 'دلیل',
  metaDetails: 'جزئیات',
  metaTarget: 'هدف',
  metaTargetUser: 'کاربر هدف',
  metaReporter: 'گزارش‌دهنده',
  metaReadAt: 'زمان خواندن',
  metaResolution: 'نتیجه',
  metaFiled: 'ثبت',
  metaMember: 'عضو',
  metaSuspension: 'دلیل تعلیق',
  metaSuspendedUntil: 'تعلیق تا',
  metaMessage: 'پیام',
  metaDecision: 'تصمیم',
  evidenceRecorded: 'مشاهدهٔ شواهد ثبت شد.',
  couldNotLoadEvidence: 'شواهد بارگذاری نشد (HTTP {status}).',
  couldNotSignOut: 'خروج انجام نشد (HTTP {status}).',
  loginChecking: 'در حال بررسی…',
  mfaNotEnrolled: 'MFA برای این حساب ثبت نشده است. از اپراتور بخواهید آن را ثبت کند.',
  signInFailed: 'ورود ناموفق بود.',
  enterCode: 'کد را از برنامهٔ authenticator وارد کنید.',
  verifying: 'در حال تأیید…',
  verificationFailed: 'تأیید ناموفق بود.',
  unreachable: 'سرور در دسترس نیست. اتصال را بررسی کنید و دوباره تلاش کنید.',
};

const sv: ConsoleStrings = {
  title: 'Moderationskonsol',
  skipToContent: 'Hoppa till innehåll',
  language: 'Språk',
  signOut: 'Logga ut',
  signInTitle: 'Moderatorinloggning',
  internalNote: 'Internt verktyg. Åtkomst begränsas av nätverkets allowlist.',
  readOnlyNote:
    'Skrivskyddad nödvy. Beslut fattas i administrationsappen.',
  email: 'E-post',
  password: 'Lösenord',
  continue: 'Fortsätt',
  mfaLabel: 'Authenticator- eller återställningskod',
  verifySignIn: 'Verifiera och logga in',
  tabsNewest: 'Senaste',
  tabsUnread: 'Olästa',
  tabsUrgent: 'Brådskande',
  tabsOverdue: 'Försenade',
  tabsHost: 'Värdgranskningar',
  tabsAppeals: 'Överklaganden',
  tabsAuth: 'Inloggningar',
  tabsSessions: 'Sessioner',
  loadMore: 'Ladda fler',
  retry: 'Försök igen',
  empty: 'Det finns inga rader i den här vyn.',
  offline:
    'Du är offline. Kön på skärmen kan vara inaktuell. Anslut igen och försök på nytt.',
  rate: 'För många förfrågningar. Vänta en stund och försök igen.',
  close: 'Stäng',
  loading: 'Läser in…',
  loadFailed: 'Kunde inte läsa in (HTTP {status}).',
  rowCount: '{count} rad(er)',
  summaryUnavailable: 'Sammanfattningen är otillgänglig.',
  sla: 'SLA: första svar {first} tim, brådskande {urgent} tim. Ägare: {owner}{backup}. Eskalering: {escalation}. Konsol: {console}.',
  slaBackup: ' (reserv: {name})',
  unassigned: 'ej tilldelad',
  notConfigured: 'ej konfigurerad',
  statPending: 'Väntande',
  statUnread: 'Olästa',
  statUrgent: 'Brådskande',
  statOverdue: 'Försenade',
  statAppeals: 'Överklaganden',
  statHost: 'Värdgranskningar',
  colWhen: 'Tid',
  colReason: 'Orsak',
  colTarget: 'Mål',
  colRead: 'Läst',
  colStatus: 'Status',
  colMember: 'Medlem',
  colNote: 'Anteckning',
  colEmail: 'E-post',
  colEvent: 'Händelse',
  colIp: 'IP',
  colDetail: 'Detalj',
  colCreated: 'Skapad',
  colDevice: 'Enhet',
  colIdle: 'Inaktivitet upphör',
  colAbsolute: 'Absolut slut',
  colCurrent: 'Aktuell',
  valueYes: 'ja',
  valueNo: 'nej',
  valueUnread: 'oläst',
  valueReview: 'granskning',
  valueRevoked: 'återkallad',
  valuePENDING: 'Väntande',
  valueREVIEWED: 'Granskad',
  valueDISMISSED: 'Avvisad',
  valueAPPROVED: 'Godkänd',
  valueREJECTED: 'Avvisad',
  valueACCEPTED: 'Accepterad',
  targetUSER: 'Användare',
  targetPROFILE: 'Profil',
  targetEVENT: 'Händelse',
  targetMESSAGE: 'Meddelande',
  reasonHARASSMENT: 'Trakasserier',
  reasonSPAM: 'Skräppost',
  reasonFAKE_PROFILE: 'Falsk profil',
  reasonINAPPROPRIATE_CONTENT: 'Olämpat innehåll',
  reasonSAFETY_RISK: 'Säkerhetsrisk',
  reasonOTHER: 'Övrigt',
  open: 'Öppna',
  viewEvidence: 'Visa bevis',
  reportTitle: 'Rapport {id}',
  appealTitle: 'Överklagande {id}',
  metaCreated: 'Skapad',
  metaStatus: 'Status',
  metaReason: 'Orsak',
  metaDetails: 'Detaljer',
  metaTarget: 'Mål',
  metaTargetUser: 'Målanvändare',
  metaReporter: 'Rapportör',
  metaReadAt: 'Läst vid',
  metaResolution: 'Lösning',
  metaFiled: 'Inlämnad',
  metaMember: 'Medlem',
  metaSuspension: 'Orsak till avstängning',
  metaSuspendedUntil: 'Avstängd till',
  metaMessage: 'Meddelande',
  metaDecision: 'Beslut',
  evidenceRecorded: 'Bevisvisning registrerad.',
  couldNotLoadEvidence: 'Kunde inte läsa in bevis (HTTP {status}).',
  couldNotSignOut: 'Kunde inte logga ut (HTTP {status}).',
  loginChecking: 'Kontrollerar…',
  mfaNotEnrolled: 'MFA är inte registrerat för kontot. Be en operatör registrera det.',
  signInFailed: 'Inloggningen misslyckades.',
  enterCode: 'Ange koden från authenticatorappen.',
  verifying: 'Verifierar…',
  verificationFailed: 'Verifieringen misslyckades.',
  unreachable: 'Kunde inte nå servern. Kontrollera anslutningen och försök igen.',
};

export interface ConsoleCopy {
  dir: 'rtl' | 'ltr';
  strings: ConsoleStrings;
}

export const CONSOLE_COPY: Record<ConsoleLocale, ConsoleCopy> = {
  fa: { dir: 'rtl', strings: fa },
  sv: { dir: 'ltr', strings: sv },
  en: { dir: 'ltr', strings: en },
};

const CONSOLE_LOCALES = Object.keys(CONSOLE_COPY) as ConsoleLocale[];

export function consoleLocaleFrom(value: unknown): ConsoleLocale | null {
  if (typeof value !== 'string') return null;
  const base = value.trim().toLowerCase().split(/[-_]/)[0];
  return (CONSOLE_LOCALES as readonly string[]).includes(base)
    ? (base as ConsoleLocale)
    : null;
}

/**
 * `?lang=` wins, then the moderator's saved choice, the browser's
 * Accept-Language order (q-values respected, q=0 refused), then English.
 * Only an explicit query is saved by the controller.
 */
export function resolveConsoleLocale(
  queryValue: unknown,
  acceptLanguage?: string | string[],
  cookieValue?: unknown
): ConsoleLocale {
  const fromQuery = consoleLocaleFrom(Array.isArray(queryValue) ? queryValue[0] : queryValue);
  if (fromQuery) return fromQuery;
  const fromCookie = consoleLocaleFrom(cookieValue);
  if (fromCookie) return fromCookie;
  const header = Array.isArray(acceptLanguage) ? acceptLanguage.join(',') : acceptLanguage;
  const ranges = (header ?? '')
    .split(',')
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(';');
      let quality = 1;
      for (const param of params) {
        const [key, raw] = param.trim().split('=');
        if (key.toLowerCase() !== 'q') continue;
        const parsed = Number.parseFloat(raw);
        quality = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : 0;
      }
      return { tag, quality, index };
    })
    .filter((range) => range.tag && range.quality > 0)
    .sort((left, right) => right.quality - left.quality || left.index - right.index);
  for (const range of ranges) {
    const fromHeader = consoleLocaleFrom(range.tag);
    if (fromHeader) return fromHeader;
  }
  return 'en';
}
