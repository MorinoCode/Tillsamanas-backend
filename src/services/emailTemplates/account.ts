import type { Language } from '../lang';
import { EMAIL_FOOTER_COPY } from '../emailCopy';

interface Copy {
  resetSubject: string;
  resetBody: (link: string) => string;
  verifySubject: string;
  verifyBody: (link: string) => string;
  deletedSubject: string;
  deletedBody: string;
  ignore: string;
}

/**
 * Email copy lives in the same three languages as the site. The link carries
 * the language prefix, so the reset page opens in the language of the request
 * that asked for it (`/sv/auth/reset`, `/en/auth/reset`, `/auth/reset`).
 */
const COPY: Record<Language, Copy> = {
  fa: {
    resetSubject: 'بازیابی رمز عبور تیل‌ساماناس',
    resetBody: (link) =>
      `برای انتخاب رمز تازه، این لینک را باز کنید (۳۰ دقیقه معتبر است):\n${link}\n\nاگر این درخواست از شما نبود، این ایمیل را نادیده بگیرید.`,
    verifySubject: 'تأیید ایمیل تیل‌ساماناس',
    verifyBody: (link) =>
      `برای تأیید آدرس ایمیل و گرفتن نشان تأییدشده، این لینک را باز کنید:\n${link}\n\nلینک ۲۴ ساعت معتبر است.`,
    deletedSubject: 'حساب تیل‌ساماناس شما حذف شد',
    deletedBody:
      'حساب شما حذف و پروفایل شخصی‌تان ناشناس شد. ایونت‌های آینده‌ای که میزبانی می‌کردید لغو و به مهمان‌ها اطلاع داده شد. گفت‌وگوهای مشترک برای طرف مقابل باقی می‌مانند، اما پیام‌هایی که شما فرستاده بودید حذف شده‌اند.',
    ignore: 'اگر این ایمیل را نشناخته‌اید، نادیده بگیرید.',
  },
  sv: {
    resetSubject: 'Återställ ditt lösenord på Tillsamanas',
    resetBody: (link) =>
      `Öppna länken för att välja ett nytt lösenord (giltig i 30 minuter):\n${link}\n\nOm du inte begärde detta kan du ignorera mejlet.`,
    verifySubject: 'Bekräfta din e-post på Tillsamanas',
    verifyBody: (link) =>
      `Öppna länken för att bekräfta din e-postadress:\n${link}\n\nLänken är giltig i 24 timmar.`,
    deletedSubject: 'Ditt Tillsamanas-konto har raderats',
    deletedBody:
      'Ditt konto raderades och din profil anonymiserades. Kommande evenemang du var värd för avbokades och deltagarna meddelades. Delade samtal finns kvar för den andra personen, men meddelanden du skickade har tagits bort.',
    ignore: 'Om du inte känner igen detta mejl kan du ignorera det.',
  },
  en: {
    resetSubject: 'Reset your Tillsamanas password',
    resetBody: (link) =>
      `Open this link to choose a new password (valid for 30 minutes):\n${link}\n\nIf you did not ask for this, ignore this email.`,
    verifySubject: 'Confirm your Tillsamanas email',
    verifyBody: (link) =>
      `Open this link to confirm your email address:\n${link}\n\nThe link is valid for 24 hours.`,
    deletedSubject: 'Your Tillsamanas account was deleted',
    deletedBody:
      'Your account was deleted and your profile was anonymised. Upcoming events you hosted were cancelled and attendees were notified. Shared conversations remain for the other participant, but messages you sent were removed.',
    ignore: 'If you do not recognise this email, ignore it.',
  },
};

export function memberMailFooter(
  lang: Language,
  preferencesHref: string,
  unsubscribeHref: string
): string {
  const copy = EMAIL_FOOTER_COPY[lang];
  return [
    `${copy.preferences}: ${preferencesHref}`,
    `${copy.unsubscribe}: ${unsubscribeHref}`,
    '',
    copy.security,
  ].join('\n');
}

export function passwordResetEmail(lang: Language, link: string): { subject: string; text: string } {
  const copy = COPY[lang];
  return { subject: copy.resetSubject, text: `${copy.resetBody(link)}\n\n${copy.ignore}` };
}

export function emailVerificationEmail(
  lang: Language,
  link: string
): { subject: string; text: string } {
  const copy = COPY[lang];
  return { subject: copy.verifySubject, text: `${copy.verifyBody(link)}\n\n${copy.ignore}` };
}

export function accountDeletedEmail(lang: Language): { subject: string; text: string } {
  const copy = COPY[lang];
  return { subject: copy.deletedSubject, text: copy.deletedBody };
}

interface SecurityCopy {
  deviceSubject: string;
  deviceBody: (device: string, when: string) => string;
  changeOldSubject: string;
  changeOldBody: (link: string) => string;
  changeNewSubject: string;
  changeNewBody: (link: string) => string;
  changedSubject: string;
  changedBody: (email: string) => string;
}

const SECURITY_COPY: Record<Language, SecurityCopy> = {
  fa: {
    deviceSubject: 'ورود از دستگاه جدید به تیل‌ساماناس',
    deviceBody: (device, when) =>
      `از یک دستگاه یا مرورگر جدید وارد حساب شما شدیم.\n\nزمان (UTC): ${when}\nدستگاه: ${device}\n\nاگر این ورود از شما نبود، همین حالا رمز عبور را عوض کنید و نشست‌های دیگر را ببندید.`,
    changeOldSubject: 'تأیید تغییر ایمیل — آدرس قدیمی',
    changeOldBody: (link) =>
      `درخواست تغییر ایمیل حساب تیل‌ساماناس ثبت شده است. برای تأیید آدرس فعلی، این لینک را باز کنید (۱ ساعت معتبر است):\n${link}\n\nتا زمانی که هر دو آدرس تأیید نشوند، ایمیل حساب تغییر نمی‌کند.`,
    changeNewSubject: 'تأیید ایمیل جدید — تیل‌ساماناس',
    changeNewBody: (link) =>
      `برای تأیید این آدرس به‌عنوان ایمیل جدید حساب، این لینک را باز کنید (۱ ساعت معتبر است):\n${link}\n\nاگر شما این درخواست را نداده‌اید، این ایمیل را نادیده بگیرید.`,
    changedSubject: 'ایمیل حساب تیل‌ساماناس تغییر کرد',
    changedBody: (email) =>
      `ایمیل حساب شما به ${email} تغییر کرد و همهٔ نشست‌ها بسته شدند.\n\nاگر این تغییر از شما نبود، فوراً با تیم safety تماس بگیرید.`,
  },
  sv: {
    deviceSubject: 'Ny inloggning på Tillsamanas',
    deviceBody: (device, when) =>
      `En ny enhet eller webbläsare loggade in på ditt konto.\n\nTid (UTC): ${when}\nEnhet: ${device}\n\nOm det inte var du: byt lösenord och avsluta övriga sessioner nu.`,
    changeOldSubject: 'Bekräfta e-postbyte — nuvarande adress',
    changeOldBody: (link) =>
      `En begäran om att byta e-postadress för ditt Tillsamanas-konto har skapats. Öppna länken för att bekräfta din nuvarande adress (giltig i 1 timme):\n${link}\n\nE-postadressen ändras först när båda adresserna har bekräftats.`,
    changeNewSubject: 'Bekräfta din nya e-post — Tillsamanas',
    changeNewBody: (link) =>
      `Öppna länken för att bekräfta den här adressen som din nya e-post (giltig i 1 timme):\n${link}\n\nOm du inte begärde detta kan du ignorera mejlet.`,
    changedSubject: 'Din e-postadress på Tillsamanas har ändrats',
    changedBody: (email) =>
      `Din kontoadress ändrades till ${email} och alla sessioner avslutades.\n\nOm det inte var du, kontakta safety-teamet omedelbart.`,
  },
  en: {
    deviceSubject: 'New sign-in to Tillsamanas',
    deviceBody: (device, when) =>
      `A new device or browser signed in to your account.\n\nTime (UTC): ${when}\nDevice: ${device}\n\nIf this was not you, change your password and revoke the other sessions now.`,
    changeOldSubject: 'Confirm your email change — current address',
    changeOldBody: (link) =>
      `A request to change your Tillsamanas email was created. Open this link to confirm your current address (valid for 1 hour):\n${link}\n\nThe email is not changed until both addresses are confirmed.`,
    changeNewSubject: 'Confirm your new email — Tillsamanas',
    changeNewBody: (link) =>
      `Open this link to confirm this address as your new email (valid for 1 hour):\n${link}\n\nIf you did not request this, you can ignore this email.`,
    changedSubject: 'Your Tillsamanas email changed',
    changedBody: (email) =>
      `Your account email changed to ${email} and every session was signed out.\n\nIf this was not you, contact the safety team immediately.`,
  },
};

export function newDeviceEmail(
  lang: Language,
  device: string,
  when: string
): { subject: string; text: string } {
  const copy = SECURITY_COPY[lang];
  return { subject: copy.deviceSubject, text: copy.deviceBody(device, when) };
}

export function emailChangeConfirmEmail(
  lang: Language,
  side: 'old' | 'new',
  link: string
): { subject: string; text: string } {
  const copy = SECURITY_COPY[lang];
  return side === 'old'
    ? { subject: copy.changeOldSubject, text: copy.changeOldBody(link) }
    : { subject: copy.changeNewSubject, text: copy.changeNewBody(link) };
}

export function emailChangedEmail(
  lang: Language,
  newEmail: string
): { subject: string; text: string } {
  const copy = SECURITY_COPY[lang];
  return { subject: copy.changedSubject, text: copy.changedBody(newEmail) };
}
