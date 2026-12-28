import { EMAIL_FOOTER_COPY, EMAIL_PAGE_SECURITY, managePreferencesLabel } from './emailCopy';
import type { Language } from './lang';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

interface PageCopy {
  title: string;
  intro: (name: string) => string;
  notifications: string;
  reminders: string;
  digest: string;
  save: string;
  saved: string;
  invalidTitle: string;
  invalidBody: string;
  unsubReady: string;
  unsubButton: string;
  unsubDone: string;
  unsubAlready: string;
}

const COPY: Record<Language, PageCopy> = {
  fa: {
    title: 'تنظیمات ایمیل تیل‌ساماناس',
    intro: (name) => `${name}، انتخاب کن چه ایمیل‌هایی از تیل‌ساماناس دریافت کنی.`,
    notifications: 'ایونت‌ها، درخواست‌های حضور و دعوت‌نامه‌ها',
    reminders: 'یادآوری ۲۴ ساعت پیش از ایونت',
    digest: 'ایمیل هفتگی ایونت‌های شهر من',
    save: 'ذخیرهٔ تنظیمات',
    saved: 'تنظیماتت ذخیره شد.',
    invalidTitle: 'این لینک معتبر نیست',
    invalidBody:
      'این لینک نامعتبر است یا منقضی شده. آخرین ایمیلی را که از تیل‌ساماناس دریافت کرده‌ای دوباره باز کن.',
    unsubReady:
      'با تأیید، ایمیل‌های دعوت، درخواست حضور، تغییر ایونت، یادآوری و ایمیل هفتگی برای این آدرس ارسال نمی‌شوند. ایمیل‌های امنیتی مثل بازیابی رمز و تأیید ایمیل همچنان ارسال می‌شوند.',
    unsubButton: 'لغو اشتراک',
    unsubDone: 'اشتراک ایمیل‌های عضوی لغو شد.',
    unsubAlready: 'اشتراک ایمیل‌های عضوی این حساب از قبل لغو شده است.',
  },
  sv: {
    title: 'E-postinställningar – Tillsamanas',
    intro: (name) => `${name}, välj vilka mejl du vill få från Tillsamanas.`,
    notifications: 'Evenemang, förfrågningar om plats och inbjudningar',
    reminders: 'Påminnelse 24 timmar före evenemanget',
    digest: 'Veckomejl med evenemang i min stad',
    save: 'Spara inställningar',
    saved: 'Dina inställningar sparades.',
    invalidTitle: 'Länken är inte giltig',
    invalidBody:
      'Den här länken är ogiltig eller har gått ut. Öppna den senaste länken i ett mejl från oss.',
    unsubReady:
      'Om du bekräftar skickas inga inbjudningar, svar om plats, evenemangsändringar, påminnelser eller veckomejl till den här adressen. Säkerhetsmejl som lösenordsåterställning och e-postbekräftelse skickas fortfarande.',
    unsubButton: 'Avsluta prenumerationen',
    unsubDone: 'Prenumerationen på medlemsmejl är avslutad.',
    unsubAlready: 'Prenumerationen på medlemsmejl är redan avslutad för det här kontot.',
  },
  en: {
    title: 'Tillsamanas email preferences',
    intro: (name) => `${name}, choose which Tillsamanas emails you want.`,
    notifications: 'Event updates, join requests and invitations',
    reminders: '24-hour event reminders',
    digest: 'Weekly email with events in my city',
    save: 'Save preferences',
    saved: 'Your preferences were saved.',
    invalidTitle: 'This link is not valid',
    invalidBody:
      'This preferences link is invalid or has expired. Open the newest link in an email from Tillsamanas.',
    unsubReady:
      'Confirming stops invitation, join-request, event-change, reminder and weekly emails for this address. Security emails such as password reset and verification are still sent.',
    unsubButton: 'Unsubscribe',
    unsubDone: 'You are unsubscribed from member emails.',
    unsubAlready: 'Member emails are already unsubscribed for this account.',
  },
};

const STYLE = [
  'body{font:16px/1.5 system-ui,sans-serif;max-width:38rem;margin:3rem auto;padding:0 1rem;color:#1f2933}',
  'label{display:block;margin:1rem 0}',
  'button{padding:.6rem 1rem;border:0;border-radius:.5rem;background:#0f766e;color:#fff;font-weight:600;cursor:pointer}',
  'p[role=status]{background:#e6fffa;border:1px solid #0f766e;padding:.6rem .8rem;border-radius:.4rem}',
  'a{color:#0f766e}',
].join('');

/** A minimal, dependency-free shell. It reflects only escaped, server-owned copy. */
function shell(lang: Language, title: string, body: string): string {
  const dir = lang === 'fa' ? 'rtl' : 'ltr';
  return `<!doctype html>
<html lang="${lang}" dir="${dir}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body>
${body}
</body></html>`;
}

/** Preference page in the member's own language. */
export function preferencesPage(input: {
  token: string;
  name: string;
  emailNotifications: boolean;
  eventReminders: boolean;
  weeklyDigest: boolean;
  lang: Language;
  saved?: boolean;
}): string {
  const copy = COPY[input.lang];
  const message = input.saved ? `<p role="status">${escapeHtml(copy.saved)}</p>` : '';
  return shell(
    input.lang,
    copy.title,
    `<h1>${escapeHtml(EMAIL_FOOTER_COPY[input.lang].preferences)}</h1>
<p>${escapeHtml(copy.intro(input.name))}</p>${message}
<form method="post">
  <input type="hidden" name="token" value="${escapeHtml(input.token)}">
  <label><input type="checkbox" name="emailNotifications" value="on"${
    input.emailNotifications ? ' checked' : ''
  }> ${escapeHtml(copy.notifications)}</label>
  <label><input type="checkbox" name="eventReminders" value="on"${
    input.eventReminders ? ' checked' : ''
  }> ${escapeHtml(copy.reminders)}</label>
  <label><input type="checkbox" name="weeklyDigest" value="on"${
    input.weeklyDigest ? ' checked' : ''
  }> ${escapeHtml(copy.digest)}</label>
  <button type="submit">${escapeHtml(copy.save)}</button>
</form>
<p><small>${escapeHtml(EMAIL_PAGE_SECURITY[input.lang])}</small></p>`
  );
}

/**
 * One-click unsubscribe landing page. GET is deliberately read-only: mail
 * scanners and link prefetchers follow GET, and they must not change a
 * member's preferences. The state change happens on the POST that RFC 8058
 * mail clients send (or the form button a human presses).
 */
export function unsubscribePage(input: {
  token: string;
  /**
   * A real `prefs` link so the member can re-enable one kind later. Omitted
   * unless the caller already holds a prefs-scoped capability: the unsubscribe
   * page never mints a wider token from the one-click capability.
   */
  preferencesHref?: string;
  lang: Language;
  already: boolean;
  done?: boolean;
}): string {
  const copy = COPY[input.lang];
  const body = input.done
    ? `<p role="status">${escapeHtml(copy.unsubDone)}</p>`
    : input.already
      ? `<p role="status">${escapeHtml(copy.unsubAlready)}</p>`
      : `<p>${escapeHtml(copy.unsubReady)}</p>
<form method="post">
  <input type="hidden" name="token" value="${escapeHtml(input.token)}">
  <button type="submit">${escapeHtml(copy.unsubButton)}</button>
</form>`;
  const manage = input.preferencesHref
    ? `\n<p><a href="${escapeHtml(input.preferencesHref)}">${escapeHtml(managePreferencesLabel(input.lang))}</a></p>`
    : '';
  return shell(
    input.lang,
    copy.title,
    `<h1>${escapeHtml(EMAIL_FOOTER_COPY[input.lang].unsubscribe)}</h1>
${body}${manage}`
  );
}

/** Shown when a capability link is missing, expired or minted for another scope. */
export function invalidPage(lang: Language): string {
  const copy = COPY[lang];
  return shell(
    lang,
    copy.title,
    `<h1>${escapeHtml(copy.invalidTitle)}</h1><p>${escapeHtml(copy.invalidBody)}</p>`
  );
}
