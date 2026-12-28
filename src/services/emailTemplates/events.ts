import type { Language } from '../lang';

export type EventChange = 'time' | 'venue' | 'city' | 'capacity' | 'title' | 'price';

/** Join requests, the host's answer and a place from the waitlist. */
export type RsvpMailKind = 'requested' | 'approved' | 'rejected' | 'promoted';

interface RsvpMailInput {
  title: string;
  /** The member asking for a place; absent once their account is gone. */
  name?: string;
  when: string;
  reason?: string | null;
  url: string;
}

interface DigestInput {
  city: string;
  events: Array<{ title: string; when: string; url: string }>;
  allUrl: string;
}

interface RsvpCopy {
  someone: string;
  subject: Record<RsvpMailKind, (title: string, name: string) => string>;
  next: Record<RsvpMailKind, string>;
  when: (when: string) => string;
  reason: (reason: string) => string;
}

interface DigestCopy {
  subject: (city: string) => string;
  intro: string;
  all: string;
}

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

const RSVP_COPY: Record<Language, RsvpCopy> = {
  fa: {
    someone: 'یک عضو',
    subject: {
      requested: (title, name) => `${name} می‌خواهد به «${title}» بیاید`,
      approved: (title) => `جای تو در «${title}» تأیید شد`,
      rejected: (title) => `درخواستت برای «${title}» پذیرفته نشد`,
      promoted: (title) => `در «${title}» جا باز شد و جای تو قطعی است`,
    },
    next: {
      requested: 'درخواست را ببین و جواب بده:',
      approved: 'جزئیات ایونت:',
      rejected: 'ایونت‌های خودت را اینجا ببین:',
      promoted: 'از لیست انتظار به فهرست مهمان‌ها آمدی. اگر نمی‌توانی بیایی، از صفحهٔ ایونت خارج شو تا جا به نفر بعد برسد:',
    },
    when: (when) => `زمان: ${when}`,
    reason: (reason) => `پیام میزبان: ${reason}`,
  },
  sv: {
    someone: 'En medlem',
    subject: {
      requested: (title, name) => `${name} vill komma på «${title}»`,
      approved: (title) => `Du har fått plats på «${title}»`,
      rejected: (title) => `Din förfrågan till «${title}» godkändes inte`,
      promoted: (title) => `En plats blev ledig: du är med på «${title}»`,
    },
    next: {
      requested: 'Se förfrågan och svara:',
      approved: 'Mer om evenemanget:',
      rejected: 'Se dina evenemang här:',
      promoted: 'Du har flyttats från väntelistan till gästlistan. Om du inte kan komma, lämna evenemanget så att nästa person får platsen:',
    },
    when: (when) => `Tid: ${when}`,
    reason: (reason) => `Meddelande från värden: ${reason}`,
  },
  en: {
    someone: 'A member',
    subject: {
      requested: (title, name) => `${name} wants to join “${title}”`,
      approved: (title) => `You have a place at “${title}”`,
      rejected: (title) => `Your request to join “${title}” was declined`,
      promoted: (title) => `A place opened up: you are in for “${title}”`,
    },
    next: {
      requested: 'See the request and answer it:',
      approved: 'Event details:',
      rejected: 'See your events here:',
      promoted: 'You moved from the waitlist to the guest list. If you cannot come, leave the event so the next person gets the place:',
    },
    when: (when) => `Time: ${when}`,
    reason: (reason) => `Message from the host: ${reason}`,
  },
};

export function rsvpEmail(
  lang: Language,
  kind: RsvpMailKind,
  input: RsvpMailInput
): { subject: string; text: string } {
  const copy = RSVP_COPY[lang];
  const subject = copy.subject[kind](input.title, input.name || copy.someone);
  return {
    subject,
    text: [
      subject,
      copy.when(input.when),
      ...(input.reason ? [copy.reason(input.reason)] : []),
      `${copy.next[kind]}\n${input.url}`,
    ].join('\n\n'),
  };
}

const DIGEST_COPY: Record<Language, DigestCopy> = {
  fa: {
    subject: (city) => `ایونت‌های این هفته در ${city}`,
    intro: 'این ایونت‌ها در هفت روز آینده در شهر تو برگزار می‌شوند:',
    all: 'همهٔ ایونت‌های شهر تو:',
  },
  sv: {
    subject: (city) => `Veckans evenemang i ${city}`,
    intro: 'Det här händer i din stad de kommande sju dagarna:',
    all: 'Alla evenemang i din stad:',
  },
  en: {
    subject: (city) => `This week’s events in ${city}`,
    intro: 'This is happening in your city in the next seven days:',
    all: 'All events in your city:',
  },
};

export function weeklyDigestEmail(
  lang: Language,
  input: DigestInput
): { subject: string; text: string } {
  const copy = DIGEST_COPY[lang];
  return {
    subject: copy.subject(input.city),
    text: [
      copy.intro,
      ...input.events.map((event) => `${event.title}\n${event.when}\n${event.url}`),
      `${copy.all}\n${input.allUrl}`,
    ].join('\n\n'),
  };
}
