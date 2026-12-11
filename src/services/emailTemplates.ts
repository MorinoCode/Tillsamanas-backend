import type { Language } from './lang';
import { EMAIL_FOOTER_COPY } from './emailCopy';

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

export type EventChange = 'time' | 'venue' | 'city' | 'capacity' | 'title' | 'price';

interface EventCopy {
  inviteSubject: (sender: string) => string;
  inviteEventBody: (sender: string, title: string) => string;
  invitePlanBody: (sender: string, context: string) => string;
  acceptedSubject: string;
  acceptedBody: (name: string, context: string) => string;
  updatedSubject: (title: string) => string;
  updatedBody: (title: string, changes: string, when: string, venue: string) => string;
  cancelledSubject: (title: string) => string;
  cancelledBody: (title: string, when: string, reason?: string | null) => string;
  reminderSubject: (title: string) => string;
  reminderBody: (title: string, when: string, venue: string, icsUrl: string) => string;
  changeLabels: Record<EventChange, string>;
  manage: string;
}

const EVENT_COPY: Record<Language, EventCopy> = {
  fa: {
    inviteSubject: (sender) => `${sender} تو را به یک دورهمی دعوت کرد`,
    inviteEventBody: (sender, title) =>
      `${sender} تو را به ایونت «${title}» دعوت کرده است. برای دیدن دعوت، وارد تیل‌ساماناس شو.`,
    invitePlanBody: (sender, context) =>
      `${sender} یک برنامه پیشنهاد داده است: ${context}. برای دیدن جزئیات، وارد تیل‌ساماناس شو.`,
    acceptedSubject: 'دعوت تو پذیرفته شد',
    acceptedBody: (name, context) =>
      `${name} دعوت «${context}» را پذیرفت. گفت‌وگوی امن در تیل‌ساماناس باز شد.`,
    updatedSubject: (title) => `تغییر در ایونت «${title}»`,
    updatedBody: (title, changes, when, venue) =>
      `میزبان ایونت «${title}» این موارد را تغییر داد: ${changes}.\n\nزمان: ${when}\nمکان: ${venue}\n\nاگر دیگر نمی‌توانی شرکت کنی، از صفحهٔ ایونت خارج شو.`,
    cancelledSubject: (title) => `ایونت «${title}» لغو شد`,
    cancelledBody: (title, when, reason) =>
      `میزبان ایونت «${title}» (${when}) را لغو کرد. این ایونت برگزار نمی‌شود.${reason ? `\n\nدلیل: ${reason}` : ''}`,
    reminderSubject: (title) => `یادآوری: فردا «${title}»`,
    reminderBody: (title, when, venue, icsUrl) =>
      `ایونت «${title}» نزدیک است.\n\nزمان: ${when}\nمکان: ${venue}\n\nافزودن به تقویم: ${icsUrl}`,
    changeLabels: { time: 'زمان', venue: 'مکان', city: 'شهر', capacity: 'ظرفیت', title: 'عنوان', price: 'قیمت' },
    manage: 'مدیریت ایونت',
  },
  sv: {
    inviteSubject: (sender) => `${sender} bjöd in dig`,
    inviteEventBody: (sender, title) =>
      `${sender} har bjudit in dig till «${title}». Logga in på Tillsamanas för att se inbjudan.`,
    invitePlanBody: (sender, context) =>
      `${sender} föreslog en plan: ${context}. Logga in på Tillsamanas för att se detaljerna.`,
    acceptedSubject: 'Din inbjudan accepterades',
    acceptedBody: (name, context) =>
      `${name} accepterade «${context}». Den säkra chatten är nu öppen på Tillsamanas.`,
    updatedSubject: (title) => `Ändring i «${title}»`,
    updatedBody: (title, changes, when, venue) =>
      `Värden ändrade följande i «${title}»: ${changes}.\n\nTid: ${when}\nPlats: ${venue}\n\nOm du inte längre kan komma kan du lämna evenemanget.`,
    cancelledSubject: (title) => `«${title}» har ställts in`,
    cancelledBody: (title, when, reason) =>
      `Värden har ställt in «${title}» (${when}). Evenemanget äger inte rum.${reason ? `\n\nAnledning: ${reason}` : ''}`,
    reminderSubject: (title) => `Påminnelse: imorgon «${title}»`,
    reminderBody: (title, when, venue, icsUrl) =>
      `«${title}» närmar sig.\n\nTid: ${when}\nPlats: ${venue}\n\nLägg till i kalendern: ${icsUrl}`,
    changeLabels: { time: 'tid', venue: 'plats', city: 'stad', capacity: 'antal platser', title: 'titel', price: 'pris' },
    manage: 'Hantera evenemanget',
  },
  en: {
    inviteSubject: (sender) => `${sender} invited you`,
    inviteEventBody: (sender, title) =>
      `${sender} invited you to “${title}”. Sign in to Tillsamanas to see the invitation.`,
    invitePlanBody: (sender, context) =>
      `${sender} suggested a plan: ${context}. Sign in to Tillsamanas to see the details.`,
    acceptedSubject: 'Your invitation was accepted',
    acceptedBody: (name, context) =>
      `${name} accepted “${context}”. The gated chat is now open on Tillsamanas.`,
    updatedSubject: (title) => `Change to “${title}”`,
    updatedBody: (title, changes, when, venue) =>
      `The host changed the following in “${title}”: ${changes}.\n\nTime: ${when}\nVenue: ${venue}\n\nIf you can no longer attend, leave the event from its page.`,
    cancelledSubject: (title) => `“${title}” was cancelled`,
    cancelledBody: (title, when, reason) =>
      `The host cancelled “${title}” (${when}). The event will not take place.${reason ? `\n\nReason: ${reason}` : ''}`,
    reminderSubject: (title) => `Reminder: tomorrow “${title}”`,
    reminderBody: (title, when, venue, icsUrl) =>
      `“${title}” is coming up.\n\nTime: ${when}\nVenue: ${venue}\n\nAdd to calendar: ${icsUrl}`,
    changeLabels: { time: 'time', venue: 'venue', city: 'city', capacity: 'capacity', title: 'title', price: 'price' },
    manage: 'Manage event',
  },
};

export function inviteEmail(
  lang: Language,
  sender: string,
  kind: 'EVENT' | 'PLAN',
  context: string
): { subject: string; text: string } {
  const copy = EVENT_COPY[lang];
  return {
    subject: copy.inviteSubject(sender),
    text:
      kind === 'EVENT'
        ? copy.inviteEventBody(sender, context)
        : copy.invitePlanBody(sender, context),
  };
}

export function inviteAcceptedEmail(
  lang: Language,
  name: string,
  context: string
): { subject: string; text: string } {
  const copy = EVENT_COPY[lang];
  return { subject: copy.acceptedSubject, text: copy.acceptedBody(name, context) };
}

export function eventUpdatedEmail(
  lang: Language,
  title: string,
  changes: EventChange[],
  when: string,
  venue: string
): { subject: string; text: string } {
  const copy = EVENT_COPY[lang];
  const labels = changes.map((change) => copy.changeLabels[change]).join(', ');
  return {
    subject: copy.updatedSubject(title),
    text: copy.updatedBody(title, labels, when, venue),
  };
}

export function eventCancelledEmail(
  lang: Language,
  title: string,
  when: string,
  reason?: string | null
): { subject: string; text: string } {
  const copy = EVENT_COPY[lang];
  return { subject: copy.cancelledSubject(title), text: copy.cancelledBody(title, when, reason) };
}

export function eventReminderEmail(
  lang: Language,
  title: string,
  when: string,
  venue: string,
  icsUrl: string
): { subject: string; text: string } {
  const copy = EVENT_COPY[lang];
  return {
    subject: copy.reminderSubject(title),
    text: copy.reminderBody(title, when, venue, icsUrl),
  };
}

export function reportAlertEmail(input: {
  reporterId: string;
  reportId: string;
  targetType: string;
  targetId: string;
  targetUserId?: string | null;
  reason: string;
  details?: string | null;
  consoleUrl: string;
}): { subject: string; text: string } {
  return {
    subject: `[Tillsamanas safety] ${input.targetType} report: ${input.reason}`,
    text: [
      `Reporter: ${input.reporterId}`,
      `Target: ${input.targetType} ${input.targetId}`,
      input.targetUserId ? `Target user: ${input.targetUserId}` : '',
      `Reason: ${input.reason}`,
      input.details ? `Details:\n${input.details}` : '',
      `Queue id: ${input.reportId}`,
      `Open in console: ${input.consoleUrl}?report=${encodeURIComponent(input.reportId)}`,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/**
 * The reporter's outcome mail. It deliberately says nothing about what was
 * done to the reported member: a reporter must learn that their report was
 * handled, never receive another member's moderation outcome.
 */
export function reportOutcomeEmail(
  lang: Language,
  outcome: 'RESOLVED' | 'DISMISSED'
): { subject: string; text: string } {
  const copy = {
    fa: {
      subject: 'نتیجهٔ گزارش شما در تیل‌ساماناس',
      resolved:
        'گزارش شما بررسی شد و اقدام لازم انجام گرفت. از اینکه به امنیت جمع کمک کردید سپاسگزاریم. برای حفظ حریم خصوصی، جزئیات اقدام را با شما به اشتراک نمی‌گذاریم.',
      dismissed:
        'گزارش شما بررسی شد. در این مرحله اقدامی لازم نبود. از وقتی که گذاشتید سپاسگزاریم. برای حفظ حریم خصوصی، جزئیات بررسی را به اشتراک نمی‌گذاریم.',
    },
    sv: {
      subject: 'Resultat av din rapport på Tillsamanas',
      resolved:
        'Din rapport har granskats och åtgärder har vidtagits. Tack för att du hjälper till att hålla gemenskapen trygg. Av hänsyn till integriteten delar vi inte med oss av åtgärdens detaljer.',
      dismissed:
        'Din rapport har granskats. Just nu bedömdes ingen åtgärd vara nödvändig. Tack för att du tog dig tid. Av hänsyn till integriteten delar vi inte med oss av granskningens detaljer.',
    },
    en: {
      subject: 'Outcome of your Tillsamanas report',
      resolved:
        'Your report was reviewed and action was taken. Thank you for helping keep the community safe. To protect privacy, we do not share the details of the action.',
      dismissed:
        'Your report was reviewed. At this stage no action was needed. Thank you for taking the time. To protect privacy, we do not share the details of the review.',
    },
  }[lang];
  return {
    subject: copy.subject,
    text: outcome === 'RESOLVED' ? copy.resolved : copy.dismissed,
  };
}

/** A transactional suspension notice: reason, end date and an appeal link. */
export function suspensionEmail(
  lang: Language,
  input: { reason: string; until: Date | null; appealUrl: string }
): { subject: string; text: string } {
  const until = input.until ? input.until.toISOString().slice(0, 10) : null;
  const copy = {
    fa: {
      subject: 'دسترسی حساب تیل‌ساماناس شما موقتاً محدود شد',
      body: [
        'دسترسی حساب تیل‌ساماناس شما موقتاً محدود شده است.',
        `دلیل: ${input.reason}`,
        until ? `پایان محدودیت: ${until}` : 'این محدودیت تا بازبینی ادامه دارد.',
        '',
        'اگر فکر می‌کنید این تصمیم درست نیست، می‌توانید از این لینک درخواست بازبینی ثبت کنید (۳۰ روز معتبر است):',
        input.appealUrl,
        '',
        'این ایمیل امنیتی است و همیشه ارسال می‌شود.',
      ].join('\n'),
    },
    sv: {
      subject: 'Ditt Tillsamanas-konto är tillfälligt begränsat',
      body: [
        'Åtkomsten till ditt Tillsamanas-konto är tillfälligt begränsad.',
        `Orsak: ${input.reason}`,
        until ? `Begränsningen gäller till: ${until}` : 'Begränsningen gäller till dess att den omprövas.',
        '',
        'Om du anser att beslutet är fel kan du begära omprövning via den här länken (giltig i 30 dagar):',
        input.appealUrl,
        '',
        'Det här är ett säkerhetsmejl och skickas alltid.',
      ].join('\n'),
    },
    en: {
      subject: 'Your Tillsamanas account is temporarily restricted',
      body: [
        'Access to your Tillsamanas account has been temporarily restricted.',
        `Reason: ${input.reason}`,
        until ? `Restriction ends: ${until}` : 'The restriction continues until it is reviewed.',
        '',
        'If you believe this decision is wrong, you can request a review here (valid for 30 days):',
        input.appealUrl,
        '',
        'This is a security email and is always sent.',
      ].join('\n'),
    },
  }[lang];
  return { subject: copy.subject, text: copy.body };
}

export function appealOutcomeEmail(
  lang: Language,
  accepted: boolean
): { subject: string; text: string } {
  const copy = {
    fa: {
      subject: 'نتیجهٔ درخواست بازبینی محدودیت حساب',
      accepted: 'درخواست بازبینی شما پذیرفته شد و محدودیت حساب برداشته شد. می‌توانید دوباره وارد شوید.',
      rejected: 'درخواست بازبینی شما بررسی شد؛ محدودیت حساب به قوت خود باقی است.',
    },
    sv: {
      subject: 'Resultat av din begäran om omprövning',
      accepted: 'Din begäran om omprövning beviljades och begränsningen har hävts. Du kan logga in igen.',
      rejected: 'Din begäran om omprövning har granskats. Begränsningen kvarstår.',
    },
    en: {
      subject: 'Outcome of your restriction review request',
      accepted: 'Your review request was accepted and the restriction has been lifted. You can sign in again.',
      rejected: 'Your review request was reviewed. The restriction remains in place.',
    },
  }[lang];
  return { subject: copy.subject, text: accepted ? copy.accepted : copy.rejected };
}

export function hostReviewOutcomeEmail(
  lang: Language,
  approved: boolean
): { subject: string; text: string } {
  const copy = {
    fa: {
      subject: 'نتیجهٔ درخواست میزبانی در تیل‌ساماناس',
      approved: 'درخواست میزبانی شما تأیید شد. اکنون می‌توانید ایونت بسازید.',
      rejected:
        'درخواست میزبانی شما در این مرحله تأیید نشد. می‌توانید بعداً دوباره درخواست دهید.',
    },
    sv: {
      subject: 'Resultat av din förfrågan om värdskap',
      approved: 'Din förfrågan om värdskap har godkänts. Du kan nu skapa evenemang.',
      rejected:
        'Din förfrågan om värdskap godkändes inte den här gången. Du kan ansöka igen senare.',
    },
    en: {
      subject: 'Outcome of your hosting request',
      approved: 'Your hosting request was approved. You can now create events.',
      rejected: 'Your hosting request was not approved this time. You can ask again later.',
    },
  }[lang];
  return { subject: copy.subject, text: approved ? copy.approved : copy.rejected };
}

/** Internal moderator security alert. Never sent to a member. */
export function moderatorSecurityEmail(input: {
  kind: 'failed_login' | 'mfa_failed' | 'new_ip' | 'recovery_code_used' | 'session_drift';
  email: string;
  ip: string | null;
  userAgent: string | null;
  at: Date;
}): { subject: string; text: string } {
  const title: Record<typeof input.kind, string> = {
    failed_login: 'Failed moderator sign-in',
    mfa_failed: 'Failed moderator MFA check',
    new_ip: 'Moderator sign-in from a new IP',
    recovery_code_used: 'Moderator recovery code used',
    session_drift: 'Moderator session used from a different IP or device',
  };
  return {
    subject: `[Tillsamanas security] ${title[input.kind]}`,
    text: [
      title[input.kind],
      `Account: ${input.email}`,
      `When: ${input.at.toISOString()}`,
      `IP: ${input.ip || 'unknown'}`,
      `Device: ${input.userAgent || 'unknown'}`,
      '',
      'If this was not you, disable the moderator account and rotate its MFA enrollment immediately.',
      'Never share your password, authenticator code or recovery codes.',
    ].join('\n'),
  };
}

/** Internal alert for the moderation queue; never sent to a member. */
export function appealAlertEmail(input: {
  appealId: string;
  userId: string;
  userName: string;
  userEmail: string | null;
  reason: string;
  until: Date | null;
  message: string;
  consoleUrl: string;
}): { subject: string; text: string } {
  return {
    subject: '[Tillsamanas safety] New suspension appeal',
    text: [
      `User: ${input.userName} (${input.userEmail ?? 'no email'}) ${input.userId}`,
      `Suspension reason: ${input.reason}`,
      `Suspended until: ${input.until ? input.until.toISOString() : 'review'}`,
      '',
      'Appeal message:',
      input.message,
      '',
      `Queue id: ${input.appealId}`,
      `Open in console: ${input.consoleUrl}?appeal=${encodeURIComponent(input.appealId)}`,
    ].join('\n'),
  };
}
