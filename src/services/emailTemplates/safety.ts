import type { Language } from '../lang';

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
  kind: 'failed_login' | 'new_ip' | 'session_drift';
  email: string;
  ip: string | null;
  userAgent: string | null;
  at: Date;
}): { subject: string; text: string } {
  const title: Record<typeof input.kind, string> = {
    failed_login: 'Failed moderator sign-in',
    new_ip: 'Moderator sign-in from a new IP',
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
      'If this was not you, disable the moderator account, revoke its sessions, and rotate its password immediately.',
      'Never share your moderator password or session credentials.',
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
