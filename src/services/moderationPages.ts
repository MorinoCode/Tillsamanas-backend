import type { Language } from './lang';

/**
 * The only public moderation page. It is reached from a suspension email with
 * a signed capability token, because the member has no session: suspension
 * revokes every one. It renders no data beyond the member's own name and the
 * form, and the token is escaped into a hidden field.
 */
const COPY: Record<
  Language,
  {
    title: string;
    intro: (name: string) => string;
    label: string;
    submit: string;
    submitted: string;
    invalid: string;
    notSuspended: string;
    rateLimited: string;
    error: string;
  }
> = {
  fa: {
    title: 'درخواست بازبینی محدودیت حساب',
    intro: (name) =>
      `${name} عزیز، می‌توانید دلیل و توضیح خود را دربارهٔ محدودیت حساب بنویسید. تیم ایمنی آن را بررسی می‌کند.`,
    label: 'توضیح شما',
    submit: 'ثبت درخواست',
    submitted: 'درخواست شما ثبت شد. تیم ایمنی آن را بررسی می‌کند و نتیجه را برایتان ایمیل می‌کند.',
    invalid: 'این لینک معتبر نیست یا منقضی شده است.',
    notSuspended: 'این لینک فقط برای حسابی است که در حال حاضر محدود شده است.',
    rateLimited: 'در ۲۴ ساعت گذشته یک درخواست ثبت کرده‌اید. لطفاً پیش از ثبت درخواست تازه پاسخ را بررسی کنید.',
    error: 'درخواست ثبت نشد. لطفاً دوباره تلاش کنید.',
  },
  sv: {
    title: 'Begär omprövning av kontobegränsning',
    intro: (name) =>
      `${name}, du kan beskriva varför du anser att begränsningen är fel. Säkerhetsteamet granskar din begäran.`,
    label: 'Din beskrivning',
    submit: 'Skicka begäran',
    submitted: 'Din begäran har tagits emot. Säkerhetsteamet granskar den och mejlar dig resultatet.',
    invalid: 'Länken är ogiltig eller har gått ut.',
    notSuspended: 'Länken gäller bara ett konto som är begränsat just nu.',
    rateLimited: 'Du har redan skickat en begäran under de senaste 24 timmarna. Vänta på svaret innan du skickar en ny.',
    error: 'Begäran kunde inte skickas. Försök igen.',
  },
  en: {
    title: 'Request a review of an account restriction',
    intro: (name) =>
      `${name}, you can explain why you believe the restriction is wrong. The safety team will review it.`,
    label: 'Your explanation',
    submit: 'Submit request',
    submitted: 'Your request was received. The safety team will review it and email you the outcome.',
    invalid: 'This link is not valid or has expired.',
    notSuspended: 'This link only applies to an account that is currently restricted.',
    rateLimited: 'You already submitted a request in the last 24 hours. Wait for the reply before sending another.',
    error: 'The request could not be submitted. Please try again.',
  },
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shell(lang: Language, title: string, body: string): string {
  return `<!doctype html>
<html lang="${lang}"${lang === 'fa' ? ' dir="rtl"' : ''}><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.55 system-ui,sans-serif;max-width:36rem;margin:6vh auto;padding:0 1rem;color:#1c1b19}main{border:1px solid #e2ded4;border-radius:12px;padding:1.25rem}h1{font-size:1.25rem;margin:0 0 .75rem}label{display:block;font-weight:600;margin:.75rem 0 .25rem}textarea{width:100%;min-height:9rem;padding:.6rem;border:1px solid #cfc9bc;border-radius:8px;font:inherit} button{margin-top:.75rem;padding:.55rem 1rem;border:1px solid #1c1b19;background:#1c1b19;color:#fff;border-radius:8px;font:inherit;cursor:pointer}</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

export function appealPage(input: {
  lang: Language;
  token: string;
  state: 'form' | 'submitted' | 'invalid' | 'not_suspended' | 'rate_limited' | 'error';
  name?: string;
}): string {
  const copy = COPY[input.lang];
  if (input.state === 'submitted') {
    return shell(input.lang, copy.title, `<p>${escapeHtml(copy.submitted)}</p>`);
  }
  if (input.state === 'invalid') {
    return shell(input.lang, copy.title, `<p>${escapeHtml(copy.invalid)}</p>`);
  }
  if (input.state === 'not_suspended') {
    return shell(input.lang, copy.title, `<p>${escapeHtml(copy.notSuspended)}</p>`);
  }
  if (input.state === 'rate_limited') {
    return shell(input.lang, copy.title, `<p>${escapeHtml(copy.rateLimited)}</p>`);
  }
  if (input.state === 'error') {
    return shell(input.lang, copy.title, `<p>${escapeHtml(copy.error)}</p>`);
  }
  return shell(
    input.lang,
    copy.title,
    `<p>${escapeHtml(copy.intro(input.name || ''))}</p>
<form method="post" action="/api/v1/appeals">
<input type="hidden" name="token" value="${escapeHtml(input.token)}">
<label for="message">${escapeHtml(copy.label)}</label>
<textarea id="message" name="message" minlength="10" maxlength="2000" required></textarea>
<button type="submit">${escapeHtml(copy.submit)}</button>
</form>`
  );
}
