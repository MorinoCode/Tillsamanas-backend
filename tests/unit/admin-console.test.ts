import { beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMocks = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  notificationCreate: vi.fn(),
}));
const outbox = vi.hoisted(() => ({ enqueueEmail: vi.fn(), alertOps: vi.fn() }));
const frames = vi.hoisted(() => ({ emitNotificationFrame: vi.fn() }));
const socket = vi.hoisted(() => ({ getSocketIO: vi.fn() }));
const templates = vi.hoisted(() => ({
  reportOutcomeEmail: vi.fn(),
  hostReviewOutcomeEmail: vi.fn(),
  moderatorSecurityEmail: vi.fn(),
}));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    user: { findUnique: prismaMocks.userFindUnique },
    notification: { create: prismaMocks.notificationCreate },
  },
}));
vi.mock('../../src/services/emailOutbox', () => ({
  enqueueEmail: outbox.enqueueEmail,
  alertOps: outbox.alertOps,
}));
vi.mock('../../src/services/notificationFrames', () => ({
  emitNotificationFrame: frames.emitNotificationFrame,
}));
vi.mock('../../src/modules/chat/chat.gateway', () => ({ getSocketIO: socket.getSocketIO }));
vi.mock('../../src/services/emailTemplates', () => ({
  reportOutcomeEmail: templates.reportOutcomeEmail,
  hostReviewOutcomeEmail: templates.hostReviewOutcomeEmail,
  moderatorSecurityEmail: templates.moderatorSecurityEmail,
}));

import {
  CONSOLE_COPY,
  CONSOLE_CSS,
  CONSOLE_HTML,
  CONSOLE_JS,
  renderConsoleHtml,
  resolveConsoleLocale,
} from '../../src/services/moderationConsole';
import { alertModeratorSecurity } from '../../src/services/moderatorAlerts';
import {
  notifyHostReviewOutcome,
  notifyReportOutcome,
} from '../../src/services/moderationNotices';
import { appealPage, escapeHtml } from '../../src/services/moderationPages';

describe('admin console shell', () => {
  it('is a static noindex shell with no embedded data or credentials', () => {
    expect(CONSOLE_HTML).toContain('<meta name="robots" content="noindex,nofollow">');
    expect(CONSOLE_HTML).toContain('<title>{{title}}</title>');
    expect(CONSOLE_HTML).toContain('<html lang="{{lang}}" dir="{{dir}}">');
    expect(CONSOLE_HTML).toContain('{{readOnlyNote}}');
    expect(CONSOLE_HTML).toContain(
      '<input id="password" type="password" autocomplete="current-password" required>'
    );
    expect(CONSOLE_HTML).not.toContain('mfa-code');
    expect(CONSOLE_HTML).toContain("data-copy='{{copyJson}}'");
    expect(CONSOLE_HTML).toContain('>{{retry}}</button>');
    expect(CONSOLE_HTML).toContain('class="langs"');
    expect(CONSOLE_HTML).toContain('id="signout"');
    expect(CONSOLE_HTML).toContain('id="login"');
    expect(CONSOLE_HTML).toContain('id="app"');
    expect(CONSOLE_HTML).toContain('id="connection"');
    expect(CONSOLE_HTML).toContain('role="status" aria-live="polite"');
    expect(CONSOLE_HTML).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{20,}/);
  });

  it('links the same-origin stylesheet and script', () => {
    expect(CONSOLE_HTML).toContain('/api/v1/moderation/console.css');
    expect(CONSOLE_HTML).toContain('/api/v1/moderation/console.js');
    expect(CONSOLE_CSS).toContain(':root{color-scheme:light}');
    expect(CONSOLE_CSS).toContain('.tabs button[aria-current');
    expect(CONSOLE_CSS).toContain('#connection-retry{min-height:44px');
  });

  it('ships syntactically valid JavaScript with the documented API routes', () => {
    expect(() => new Function(CONSOLE_JS)).not.toThrow();
    for (const route of [
      '/auth/login',
      '/auth/sessions',
      '/reports?queue=',
      '/host-reviews',
      '/appeals?limit=50',
      '/auth-events?limit=50',
      '/stats',
      '/evidence',
    ]) {
      expect(CONSOLE_JS).toContain(route);
    }
    expect(CONSOLE_JS).not.toContain('sessionStorage');
    expect(CONSOLE_JS).not.toContain('TOKEN_KEY');
    expect(CONSOLE_JS).not.toContain('authorization');
    expect(CONSOLE_JS).toContain("credentials: 'same-origin'");
    expect(CONSOLE_JS).toContain("'x-requested-with': 'fetch'");
    expect(CONSOLE_JS).toContain("response.status === 401");
    expect(CONSOLE_JS).toContain("el('login-status').textContent = copy('loginChecking')");
    expect(CONSOLE_JS).toContain('showStatsUnavailable');
    expect(CONSOLE_JS).toContain("stats.textContent = copy('summaryUnavailable')");
    expect(CONSOLE_JS).toContain("showConnection('offline')");
    expect(CONSOLE_JS).toContain("showConnection('rate', url)");
    expect(CONSOLE_JS).toContain('if (url === rateUrl) clearConnection();');
    expect(CONSOLE_JS).toContain("copy(kind === 'rate' ? 'rate' : 'offline')");
    expect(CONSOLE_JS).toContain("copy('empty')");
    expect(CONSOLE_JS).toContain("api('/auth/logout'");
    expect(CONSOLE_JS).toContain("copy(enumKey('reason', value))");
    expect(CONSOLE_JS).not.toContain('No rows in this view.');
    expect(CONSOLE_JS).not.toContain('Wait a moment, then try again.');
    expect(CONSOLE_JS).not.toContain('The queue on screen may be out of date');
    expect(CONSOLE_JS).toContain("window.addEventListener('offline'");
  });

  it('is read-only: no write control, and only the sign-in calls may mutate', () => {
    for (const marker of ['<dialog', 'reauth', 'detail-note', 'detail-hide', 'confirm']) {
      expect(CONSOLE_HTML).not.toContain(marker);
    }
    expect(CONSOLE_HTML).toContain('id="readonly"');
    // Sign-in and sign-out are the only POSTs the shell may send.
    expect(Array.from(CONSOLE_JS.matchAll(/method: 'POST'/g))).toHaveLength(2);
    expect(CONSOLE_JS).toContain("API + '/auth/login'");
    expect(CONSOLE_JS).not.toContain('/auth/mfa');
    expect(CONSOLE_JS).toContain("api('/auth/logout', { method: 'POST' })");
    for (const route of [
      '/resolve',
      '/dismiss',
      '/read',
      '/approve',
      '/reject',
      '/accept',
      '/suspend',
      '/unsuspend',
      '/revoke',
      '/reauth',
    ]) {
      expect(CONSOLE_JS, `no ${route} call in the break-glass shell`).not.toContain(route);
    }
  });

  it('resolves the console locale from the query, then Accept-Language', () => {
    expect(resolveConsoleLocale('fa')).toBe('fa');
    expect(resolveConsoleLocale('SV')).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'de-DE', 'sv')).toBe('sv');
    expect(resolveConsoleLocale('en', 'sv-SE', 'de')).toBe('en');
    expect(resolveConsoleLocale(undefined, 'en-US', 'invalid')).toBe('en');
    expect(resolveConsoleLocale('de', 'sv-SE,en;q=0.8')).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'fa-IR,fa;q=0.9,en;q=0.8')).toBe('fa');
    expect(resolveConsoleLocale(['sv', 'fa'])).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'de-DE,fr;q=0.7')).toBe('en');
    expect(resolveConsoleLocale('de', undefined)).toBe('en');
    // q-values are authoritative, and q=0 means the language is refused.
    expect(resolveConsoleLocale(undefined, 'en;q=0, fa;q=1')).toBe('fa');
    expect(resolveConsoleLocale(undefined, 'sv;q=0.2, en;q=0.9')).toBe('en');
    expect(resolveConsoleLocale(undefined, 'en;q=0')).toBe('en');
    expect(resolveConsoleLocale('sv', 'fa-IR', 'de')).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'fa-IR', 'sv')).toBe('sv');
    expect(resolveConsoleLocale(undefined, ['sv', 'fa'])).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'sv;foo=1')).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'en;q=oops, sv;q=0.5')).toBe('sv');
    expect(resolveConsoleLocale(undefined, 'sv;q=0.5, en;q=0.5')).toBe('sv');
  });

  it('fails closed when the shell still has a copy token after rendering', () => {
    const original = CONSOLE_COPY.en.strings;
    const { retry: _retry, ...withoutRetry } = original;
    CONSOLE_COPY.en.strings = withoutRetry as typeof original;
    try {
      expect(() => renderConsoleHtml('en')).toThrow('unresolved copy token');
    } finally {
      CONSOLE_COPY.en.strings = original;
    }
  });

  it('renders the pending appeal date in English too', () => {
    const html = appealPage({
      lang: 'en',
      token: '',
      state: 'pending',
      message: 'Please review this.',
      submittedAt: new Date('2026-12-10T11:00:00.000Z'),
    });
    expect(html).toContain('UTC');
    expect(html).toContain('10 Dec 2026');

    const fa = appealPage({
      lang: 'fa',
      token: '',
      state: 'pending',
      message: 'لطفاً بررسی کنید.',
      submittedAt: new Date('2026-12-10T11:00:00.000Z'),
    });
    expect(fa).toContain('UTC');
    expect(fa).toContain('<html lang="fa" dir="rtl">');
  });

  it('renders every locale from the one copy map', () => {
    for (const locale of ['fa', 'sv', 'en'] as const) {
      const copy = CONSOLE_COPY[locale];
      const html = renderConsoleHtml(locale);
      expect(html).toContain(`<html lang="${locale}" dir="${copy.dir}">`);
      expect(html).toContain(`data-locale="${locale}" data-dir="${copy.dir}"`);
      expect(html).toContain(`>${copy.strings.retry}</button>`);
      expect(html).toContain(`>${copy.strings.tabsNewest}</button>`);
      expect(html).toContain(`>${copy.strings.readOnlyNote}</p>`);
      expect(html).not.toMatch(/\{\{[a-z][a-zA-Z]*\}\}/);

      const attribute = /data-copy='([^']*)'/.exec(html)?.[1];
      expect(attribute, `${locale} ships its copy JSON`).toBeTruthy();
      const decoded = attribute!
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      expect(JSON.parse(decoded)).toEqual(copy.strings);
    }
    expect(CONSOLE_COPY.en.strings.empty).toBe('No rows in this view.');
    expect(CONSOLE_COPY.fa.strings.retry).toBe('تلاش دوباره');
    expect(CONSOLE_COPY.sv.strings.rate).toContain('För många förfrågningar');
    expect(CONSOLE_COPY.en.strings.reasonSAFETY_RISK).toBe('Safety risk');
    expect(CONSOLE_COPY.sv.strings.valueREVIEWED).toBe('Granskad');
    expect(CONSOLE_COPY.fa.strings.signOut).toBe('خروج');
  });

  it('keeps every statically referenced copy key in all three maps', () => {
    const english = CONSOLE_COPY.en.strings as Record<string, string>;
    const used = new Set<string>();
    for (const pattern of [
      /copy\('([^']+)'\)/g,
      /format\('([^']+)'/g,
      /failure\('([^']+)'/g,
    ]) {
      for (const match of CONSOLE_JS.matchAll(pattern)) used.add(match[1]);
    }
    for (const key of used) expect(english, `JS key ${key}`).toHaveProperty(key);
    // The reverse: no retired action may keep its copy in the shipped shell.
    const rendered = new Set(used);
    for (const match of CONSOLE_HTML.matchAll(/\{\{([a-zA-Z-]+)\}\}/g)) {
      rendered.add(match[1]);
    }
    // The connection banner chooses its key at runtime.
    rendered.add('rate');
    for (const key of Object.keys(english)) {
      // Enum labels and the stat boxes are built at runtime from server values.
      if (/^(value|reason|target|stat)[A-Z]/.test(key)) continue;
      expect(rendered, `copy key ${key} is unused`).toContain(key);
    }
    for (const locale of ['fa', 'sv', 'en'] as const) {
      expect(Object.keys(CONSOLE_COPY[locale].strings)).toEqual(Object.keys(english));
    }
  });
});

describe('appealPage', () => {
  it('escapes every HTML-significant character', () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&#39;'
    );
  });

  it('renders a right-to-left Persian form with an escaped token', () => {
    const html = appealPage({
      lang: 'fa',
      token: 'a"b<c',
      state: 'form',
      name: 'Sara <Admin>',
    });
    expect(html).toContain('<html lang="fa" dir="rtl">');
    expect(html).toContain('name="token" value="a&quot;b&lt;c"');
    expect(html).toContain('Sara &lt;Admin&gt;');
    expect(html).toContain('<textarea id="message"');
    expect(html).toContain('maxlength="2000"');
    expect(html).toContain('name="lang" value="fa"');
    expect(html).toContain(
      'action="/api/v1/appeals?token=a%22b%3Cc&amp;lang=fa"'
    );
  });

  it('renders left-to-right Swedish and English forms', () => {
    expect(appealPage({ lang: 'sv', token: 't', state: 'form' })).toContain(
      '<html lang="sv" dir="ltr">'
    );
    expect(appealPage({ lang: 'en', token: 't', state: 'form' })).toContain(
      '<html lang="en" dir="ltr">'
    );
  });

  it('renders every terminal state without the form', () => {
    for (const state of [
      'pending',
      'invalid',
      'not_suspended',
      'rate_limited',
      'error',
    ] as const) {
      const html = appealPage({ lang: 'en', token: 't', state });
      expect(html).not.toContain('<form');
      expect(html).toContain('<p');
      expect(html).toContain('noindex,nofollow');
      if (state !== 'pending') {
        expect(html).toContain('role="alert"');
        expect(html).toContain('tabindex="-1"');
      }
    }
  });

  it('does not promise a 24-hour retry after the weekly cap', () => {
    const html = appealPage({ lang: 'en', token: 't', state: 'rate_limited' });
    expect(html).toContain('several requests recently');
    expect(html).not.toContain('last 24 hours');
  });

  it('shows the pending message, reason and time as one live status', () => {
    const createdAt = new Date('2026-12-12T10:30:00.000Z');
    const html = appealPage({
      lang: 'en',
      token: 't',
      state: 'pending',
      message: 'Please <review> this.',
      submittedAt: createdAt,
      reason: 'Repeated spam',
      until: new Date('2026-12-15T10:30:00.000Z'),
    });
    expect(html).toContain('role="status"');
    expect(html).toContain('tabindex="-1" autofocus');
    expect(html).toContain('Please &lt;review&gt; this.');
    expect(html).toContain('Repeated spam');
    expect(html).toContain('datetime="2026-12-12T10:30:00.000Z"');
    expect(html).toContain('datetime="2026-12-15T10:30:00.000Z"');
    expect(html).not.toContain('<form');
  });

  it('renders a duplicate pending submission as one alert with the stored request', () => {
    const html = appealPage({
      lang: 'sv',
      token: 't',
      state: 'pending',
      duplicate: true,
      message: 'Min första begäran.',
      submittedAt: new Date('2026-12-12T10:30:00.000Z'),
      reason: 'Spam',
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain('Min första begäran.');
    expect(html).toContain('Ingen ny begäran skickades.');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain('<form');
  });

  it('renders a validation failure with only the failed field described', () => {
    const html = appealPage({
      lang: 'fa',
      token: 't',
      state: 'form',
      formError: true,
      message: 'کوتاه <b>',
    });
    expect(html).toContain('id="message-error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="message-error"');
    expect(html).toContain('autofocus');
    expect(html).toContain('کوتاه &lt;b&gt;');
  });
});

describe('moderation notices', () => {
  beforeEach(() => {
    prismaMocks.userFindUnique.mockResolvedValue({
      id: 'u1',
      email: 'member@example.test',
      locale: 'en',
      deletedAt: null,
    });
    prismaMocks.notificationCreate.mockResolvedValue({
      id: 'n1',
      type: 'REPORT_RESOLVED',
      createdAt: new Date('2026-12-06T12:00:00Z'),
    });
    outbox.enqueueEmail.mockResolvedValue({ id: 'mail-1' });
    templates.reportOutcomeEmail.mockReturnValue({ subject: 'Report outcome', text: 'Body' });
    templates.hostReviewOutcomeEmail.mockReturnValue({ subject: 'Host outcome', text: 'Body' });
    socket.getSocketIO.mockReturnValue(null);
  });

  it('creates the reporter notice and queues generic email', async () => {
    await notifyReportOutcome({ reportId: 'r1', reporterId: 'u1', outcome: 'RESOLVED' });
    expect(prismaMocks.notificationCreate.mock.calls[0][0].data).toMatchObject({
      userId: 'u1',
      type: 'REPORT_RESOLVED',
      data: JSON.stringify({ reportId: 'r1' }),
    });
    expect(frames.emitNotificationFrame).toHaveBeenCalledWith(null, 'u1', 'notification', expect.any(Object));
    expect(templates.reportOutcomeEmail).toHaveBeenCalledWith('en', 'RESOLVED');
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'report_outcome',
        dedupeKey: 'report-outcome:r1',
        locale: 'en',
      })
    );
  });

  it('uses the dismissed type and defaults the locale to Persian', async () => {
    prismaMocks.userFindUnique.mockResolvedValue({
      id: 'u1',
      email: 'member@example.test',
      locale: 'de',
      deletedAt: null,
    });
    await notifyReportOutcome({ reportId: 'r2', reporterId: 'u1', outcome: 'DISMISSED' });
    expect(prismaMocks.notificationCreate.mock.calls[0][0].data.type).toBe('REPORT_DISMISSED');
    expect(templates.reportOutcomeEmail).toHaveBeenCalledWith('fa', 'DISMISSED');
  });

  it('sends the approved and rejected host-review outcomes', async () => {
    await notifyHostReviewOutcome({ requestId: 'h1', userId: 'u1', approved: true });
    expect(prismaMocks.notificationCreate.mock.calls[0][0].data).toMatchObject({
      type: 'HOST_REVIEW_APPROVED',
      data: JSON.stringify({ requestId: 'h1', approved: true }),
    });
    expect(outbox.enqueueEmail).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: 'host-review-outcome:h1', kind: 'host_review_outcome' })
    );

    await notifyHostReviewOutcome({ requestId: 'h2', userId: 'u1', approved: false });
    expect(prismaMocks.notificationCreate.mock.calls[1][0].data.type).toBe(
      'HOST_REVIEW_REJECTED'
    );
  });

  it('does nothing for a missing or deleted member', async () => {
    prismaMocks.userFindUnique.mockResolvedValueOnce(null);
    await notifyReportOutcome({ reportId: 'r1', reporterId: 'u1', outcome: 'RESOLVED' });
    prismaMocks.userFindUnique.mockResolvedValueOnce({ id: 'u1', deletedAt: new Date() });
    await notifyReportOutcome({ reportId: 'r1', reporterId: 'u1', outcome: 'RESOLVED' });
    expect(prismaMocks.notificationCreate).not.toHaveBeenCalled();
  });

  it('still creates the in-app notice when the member has no email', async () => {
    prismaMocks.userFindUnique.mockResolvedValue({
      id: 'u1',
      email: null,
      locale: null,
      deletedAt: null,
    });
    await notifyReportOutcome({ reportId: 'r1', reporterId: 'u1', outcome: 'RESOLVED' });
    expect(prismaMocks.notificationCreate).toHaveBeenCalled();
    expect(outbox.enqueueEmail).not.toHaveBeenCalled();
  });
});

describe('moderator security alerts', () => {
  beforeEach(() => {
    templates.moderatorSecurityEmail.mockReturnValue({
      subject: 'Security alert',
      text: 'Details',
    });
    outbox.enqueueEmail.mockResolvedValue({ id: 'mail-1' });
    outbox.alertOps.mockResolvedValue(undefined);
  });

  const base = {
    moderatorId: 'm1',
    email: 'mod@example.test',
    ip: '203.0.113.9',
    userAgent: 'Firefox',
  };

  it('emails and webhooks one security alert per cooldown window', async () => {
    await alertModeratorSecurity({ ...base, kind: 'failed_login' });
    await alertModeratorSecurity({ ...base, kind: 'failed_login' });
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(2);
    expect(outbox.alertOps).toHaveBeenCalledTimes(1);
    expect(outbox.enqueueEmail.mock.calls[0][0].dedupeKey).toContain(
      'moderator-security:failed_login:m1:default:'
    );
  });

  it('keeps different kinds and variants in different throttle buckets', async () => {
    await alertModeratorSecurity({ ...base, kind: 'new_ip', dedupeVariant: '1.2.3.4' });
    await alertModeratorSecurity({ ...base, kind: 'new_ip', dedupeVariant: '5.6.7.8' });
    await alertModeratorSecurity({ ...base, kind: 'session_drift' });
    expect(outbox.enqueueEmail).toHaveBeenCalledTimes(3);
    // The webhook is throttled per kind+moderator; variants only split the
    // human-facing email dedupe key.
    expect(outbox.alertOps).toHaveBeenCalledTimes(2);
    expect(outbox.enqueueEmail.mock.calls[0][0].dedupeKey).toContain('1.2.3.4');
  });

  it('never lets a failed alert channel break sign-in', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    outbox.enqueueEmail.mockRejectedValue(new Error('mail down'));
    outbox.alertOps.mockRejectedValue(new Error('webhook down'));
    await expect(
      alertModeratorSecurity({ ...base, moderatorId: 'm2', kind: 'failed_login' })
    ).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledTimes(2);
    consoleError.mockRestore();
  });
});
