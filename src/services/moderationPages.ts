import type { Language } from './lang';

/**
 * The only public moderation page. It is reached from a suspension email with
 * a signed capability token, because the member has no session: suspension
 * revokes every one. It renders no data beyond the member's own name, the
 * restriction reason and the pending appeal they filed with this capability.
 */
const COPY: Record<
  Language,
  {
    title: string;
    intro: (name: string) => string;
    label: string;
    submit: string;
    submitted: string;
    pendingTitle: string;
    duplicate: string;
    reasonLabel: string;
    untilLabel: string;
    untilReview: string;
    submittedAtLabel: string;
    yourMessage: string;
    validation: string;
    invalid: string;
    notSuspended: string;
    rateLimited: string;
    error: string;
  }
> = {
  fa: {
    title: 'درخواست بازبینی محدودیت حساب',
    intro: (name) =>
      `${name ? `${name} عزیز، ` : ''}می‌توانید دلیل و توضیح خود را دربارهٔ محدودیت حساب بنویسید. تیم ایمنی آن را بررسی می‌کند.`,
    label: 'توضیح شما',
    submit: 'ثبت درخواست',
    submitted: 'درخواست شما ثبت شد و در انتظار بررسی تیم ایمنی است.',
    pendingTitle: 'درخواست شما در انتظار بررسی است',
    duplicate: 'شما همین حالا یک درخواست در انتظار بررسی دارید؛ درخواست تازه ثبت نشد.',
    reasonLabel: 'دلیل محدودیت',
    untilLabel: 'پایان محدودیت',
    untilReview: 'تا پایان بررسی',
    submittedAtLabel: 'زمان ثبت',
    yourMessage: 'متن درخواست شما',
    validation: 'توضیح شما باید بین ۱۰ تا ۲۰۰۰ کاراکتر باشد.',
    invalid: 'این لینک معتبر نیست یا منقضی شده است.',
    notSuspended: 'این لینک فقط برای حسابی است که در حال حاضر محدود شده است.',
    rateLimited:
      'در بازهٔ اخیر چند درخواست ثبت شده است. پیش از ثبت درخواست تازه، پاسخ بررسی را در ایمیل حساب ببینید.',
    error: 'درخواست ثبت نشد. لطفاً دوباره تلاش کنید.',
  },
  sv: {
    title: 'Begär omprövning av kontobegränsning',
    intro: (name) =>
      `${name ? `${name}, ` : ''}du kan beskriva varför du anser att begränsningen är fel. Säkerhetsteamet granskar din begäran.`,
    label: 'Din beskrivning',
    submit: 'Skicka begäran',
    submitted: 'Din begäran har tagits emot och väntar på att säkerhetsteamet granskar den.',
    pendingTitle: 'Din begäran väntar på granskning',
    duplicate: 'Du har redan en begäran som väntar på granskning. Ingen ny begäran skickades.',
    reasonLabel: 'Orsak till begränsningen',
    untilLabel: 'Begränsningen gäller till',
    untilReview: 'Till dess att den omprövas',
    submittedAtLabel: 'Skickad',
    yourMessage: 'Din beskrivning',
    validation: 'Din beskrivning måste vara mellan 10 och 2000 tecken.',
    invalid: 'Länken är ogiltig eller har gått ut.',
    notSuspended: 'Länken gäller bara ett konto som är begränsat just nu.',
    rateLimited:
      'Du har redan skickat flera begäranden den senaste tiden. Vänta på svaret i din e-post innan du skickar en ny.',
    error: 'Begäran kunde inte skickas. Försök igen.',
  },
  en: {
    title: 'Request a review of an account restriction',
    intro: (name) =>
      `${name ? `${name}, ` : ''}you can explain why you believe the restriction is wrong. The safety team will review it.`,
    label: 'Your explanation',
    submit: 'Submit request',
    submitted: 'Your request was received and is waiting for the safety team to review it.',
    pendingTitle: 'Your request is waiting for review',
    duplicate: 'You already have a request waiting for review. A new request was not sent.',
    reasonLabel: 'Restriction reason',
    untilLabel: 'Restriction ends',
    untilReview: 'Until review',
    submittedAtLabel: 'Submitted',
    yourMessage: 'Your request',
    validation: 'Your explanation must be between 10 and 2000 characters.',
    invalid: 'This link is not valid or has expired.',
    notSuspended: 'This link only applies to an account that is currently restricted.',
    rateLimited:
      'You have already sent several requests recently. Check your account email for the outcome before sending another.',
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
<html lang="${lang}" dir="${lang === 'fa' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}
body{font:16px/1.55 system-ui,sans-serif;max-width:36rem;margin:5vh auto;padding:0 1rem;color:#1c1b19}
main{border:1px solid #e2ded4;border-radius:12px;padding:1.25rem}
h1{font-size:1.25rem;line-height:1.4;margin:0 0 .75rem}
h2{font-size:1rem;margin:1rem 0 .5rem}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
textarea{width:100%;min-height:9rem;padding:.6rem;border:1px solid #cfc9bc;border-radius:8px;font:inherit}
textarea:focus-visible,button:focus-visible,[tabindex="-1"]:focus-visible{outline:3px solid #2f6b4f;outline-offset:2px}
button{min-height:44px;margin-top:.75rem;padding:.55rem 1rem;border:1px solid #1c1b19;background:#1c1b19;color:#fff;border-radius:8px;font:inherit;cursor:pointer}
.notice{border-radius:8px;padding:.75rem;background:#edf6f0;border:1px solid #9ec7ae}
.notice.alert{background:#fdf1f3;border-color:#d9a8b1;color:#7a1d2c}
.error{background:#fdf1f3;border:1px solid #d9a8b1;color:#7a1d2c;border-radius:8px;padding:.6rem}
.meta{margin:.35rem 0;overflow-wrap:anywhere}
.answer{margin:1rem 0 0;padding:.75rem;border-left:3px solid #9ec7ae;background:#f7f6f2;white-space:pre-wrap;overflow-wrap:anywhere}
[dir="rtl"] .answer{border-left:0;border-right:3px solid #9ec7ae}
@media(max-width:480px){body{margin:1rem auto;padding:0 .75rem}main{padding:1rem}}
</style>
</head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

function formatDate(date: Date, lang: Language): string {
  const locale = lang === 'fa' ? 'fa-IR' : lang === 'sv' ? 'sv-SE' : 'en-GB';
  return `${new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(date)} UTC`;
}

function contextBlock(
  copy: (typeof COPY)[Language],
  lang: Language,
  reason?: string | null,
  until?: Date | null
): string {
  const rows = [
    reason
      ? `<p class="meta"><strong>${escapeHtml(copy.reasonLabel)}:</strong> ${escapeHtml(reason)}</p>`
      : '',
    `<p class="meta"><strong>${escapeHtml(copy.untilLabel)}:</strong> ${
      until
        ? `<time datetime="${until.toISOString()}">${escapeHtml(formatDate(until, lang))}</time>`
        : escapeHtml(copy.untilReview)
    }</p>`,
  ];
  return rows.join('');
}

export function appealPage(input: {
  lang: Language;
  token: string;
  state: 'form' | 'pending' | 'invalid' | 'not_suspended' | 'rate_limited' | 'error';
  name?: string;
  reason?: string | null;
  until?: Date | null;
  message?: string;
  submittedAt?: Date;
  formError?: boolean;
  duplicate?: boolean;
}): string {
  const copy = COPY[input.lang];
  const terminal = (text: string) =>
    `<p class="error" role="alert" tabindex="-1" autofocus>${escapeHtml(text)}</p>`;
  if (input.state === 'invalid') {
    return shell(input.lang, copy.title, terminal(copy.invalid));
  }
  if (input.state === 'not_suspended') {
    return shell(input.lang, copy.title, terminal(copy.notSuspended));
  }
  if (input.state === 'rate_limited') {
    return shell(input.lang, copy.title, terminal(copy.rateLimited));
  }
  if (input.state === 'error') {
    return shell(input.lang, copy.title, terminal(copy.error));
  }
  if (input.state === 'pending') {
    const message = input.message || '';
    const submittedAt = input.submittedAt;
    return shell(
      input.lang,
      copy.title,
      `<div class="notice${input.duplicate ? ' alert' : ''}" role="${
        input.duplicate ? 'alert' : 'status'
      }" tabindex="-1" autofocus>
<h2>${escapeHtml(copy.pendingTitle)}</h2>
<p>${escapeHtml(input.duplicate ? copy.duplicate : copy.submitted)}</p>
${contextBlock(copy, input.lang, input.reason, input.until)}
${
  submittedAt
    ? `<p class="meta"><strong>${escapeHtml(copy.submittedAtLabel)}:</strong> <time datetime="${submittedAt.toISOString()}">${escapeHtml(
        formatDate(submittedAt, input.lang)
      )}</time></p>`
    : ''
}
<h2>${escapeHtml(copy.yourMessage)}</h2>
<blockquote class="answer">${escapeHtml(message)}</blockquote>
</div>`
    );
  }
  return shell(
    input.lang,
    copy.title,
    `<p>${escapeHtml(copy.intro(input.name || ''))}</p>
${contextBlock(copy, input.lang, input.reason, input.until)}
${
  input.formError
    ? `<p class="error" id="message-error" role="alert">${escapeHtml(copy.validation)}</p>`
    : ''
}
<form method="post" action="/api/v1/appeals?token=${encodeURIComponent(input.token)}&amp;lang=${input.lang}">
<input type="hidden" name="token" value="${escapeHtml(input.token)}">
<input type="hidden" name="lang" value="${input.lang}">
<label for="message">${escapeHtml(copy.label)}</label>
<textarea id="message" name="message" minlength="10" maxlength="2000" required${
      input.formError
        ? ' aria-invalid="true" aria-describedby="message-error" autofocus'
        : ''
    }>${escapeHtml(input.message || '')}</textarea>
<button type="submit">${escapeHtml(copy.submit)}</button>
</form>`
  );
}
