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
  CONSOLE_CSS,
  CONSOLE_HTML,
  CONSOLE_JS,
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
    expect(CONSOLE_HTML).toContain('Moderation console');
    expect(CONSOLE_HTML).toContain('id="login"');
    expect(CONSOLE_HTML).toContain('id="app"');
    expect(CONSOLE_HTML).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{20,}/);
  });

  it('links the same-origin stylesheet and script', () => {
    expect(CONSOLE_HTML).toContain('/api/v1/moderation/console.css');
    expect(CONSOLE_HTML).toContain('/api/v1/moderation/console.js');
    expect(CONSOLE_CSS).toContain(':root{color-scheme:light}');
    expect(CONSOLE_CSS).toContain('.tabs button[aria-current');
  });

  it('ships syntactically valid JavaScript with the documented API routes', () => {
    expect(() => new Function(CONSOLE_JS)).not.toThrow();
    for (const route of [
      '/auth/login',
      '/auth/mfa',
      '/auth/reauth',
      '/auth/sessions',
      '/reports?queue=',
      '/host-reviews',
      '/appeals?limit=50',
      '/auth-events?limit=50',
      '/stats',
    ]) {
      expect(CONSOLE_JS).toContain(route);
    }
    expect(CONSOLE_JS).not.toContain('sessionStorage');
    expect(CONSOLE_JS).not.toContain('TOKEN_KEY');
    expect(CONSOLE_JS).not.toContain('authorization');
    expect(CONSOLE_JS).toContain("credentials: 'same-origin'");
    expect(CONSOLE_JS).toContain("'x-requested-with': 'fetch'");
    expect(CONSOLE_JS).toContain("path.indexOf('/auth/reauth') !== 0");
    expect(CONSOLE_JS).toContain("response.status === 401");
    expect(CONSOLE_JS).toContain("el('login-status').textContent = 'Verifying…'");
    expect(CONSOLE_JS).toContain('showStatsUnavailable');
    expect(CONSOLE_JS).toContain("stats.textContent = 'Summary unavailable.'");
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
  });

  it('renders left-to-right Swedish and English forms', () => {
    expect(appealPage({ lang: 'sv', token: 't', state: 'form' })).toContain(
      '<html lang="sv">'
    );
    expect(appealPage({ lang: 'en', token: 't', state: 'form' })).toContain(
      '<html lang="en">'
    );
  });

  it('renders every terminal state without the form', () => {
    for (const state of [
      'submitted',
      'invalid',
      'not_suspended',
      'rate_limited',
      'error',
    ] as const) {
      const html = appealPage({ lang: 'en', token: 't', state });
      expect(html).not.toContain('<form');
      expect(html).toContain('<p>');
      expect(html).toContain('noindex,nofollow');
    }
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
    await alertModeratorSecurity({ ...base, kind: 'mfa_failed' });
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
      alertModeratorSecurity({ ...base, kind: 'recovery_code_used' })
    ).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledTimes(2);
    consoleError.mockRestore();
  });
});
