import type { Language } from './lang';

/**
 * The one owner of the automatic invitation copy. The greeting is written as
 * the inviter, so it follows the inviter's locale; the event fallback label
 * uses the same rule. Callers pass a stored locale that may be missing or
 * unknown, and fall back to Persian (the product default) in that case.
 */
const INVITE_GREETINGS: Record<Language, { EVENT: string; PLAN: string }> = {
  fa: {
    EVENT: 'سلام! خوشحالم دعوتم رو قبول کردی.',
    PLAN: 'سلام! خوشحالم برنامه فیکا رو قبول کردی.',
  },
  sv: {
    EVENT: 'Hej! Vad kul att du tackade ja till min inbjudan.',
    PLAN: 'Hej! Vad kul att du tackade ja till fikan.',
  },
  en: {
    EVENT: 'Hi! Glad you accepted my invitation.',
    PLAN: 'Hi! Glad you accepted the fika plan.',
  },
};

const EVENT_FALLBACK_TITLE: Record<Language, string> = {
  fa: 'رویداد',
  sv: 'Evenemang',
  en: 'Event',
};

export function inviteLanguage(locale: string | null | undefined): Language {
  return locale === 'sv' || locale === 'en' ? locale : 'fa';
}

export function inviteGreeting(
  locale: string | null | undefined,
  type: 'EVENT' | 'PLAN'
): string {
  return INVITE_GREETINGS[inviteLanguage(locale)][type];
}

export function eventFallbackTitle(locale: string | null | undefined): string {
  return EVENT_FALLBACK_TITLE[inviteLanguage(locale)];
}
