import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boundary = vi.hoisted(() => ({
  sendMail: vi.fn(),
  captureBackgroundError: vi.fn(),
}));

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));
vi.mock('../../src/services/mailer', () => ({ sendMail: boundary.sendMail }));
vi.mock('../../src/services/errorTracking', () => ({
  captureBackgroundError: boundary.captureBackgroundError,
}));

import { resetServiceDb, serviceDb } from './support/db';
import { config } from '../../src/config';
import {
  alertOps,
  clearPendingEventMail,
  clearPendingEventReminders,
  clearPendingMemberMail,
  createDueEventReminders,
  enqueueEmail,
  processEmailOutbox,
  startEmailWorker,
} from '../../src/services/emailOutbox';

const originalWorker = config.emailWorker;
const originalWebhook = config.opsAlertWebhookUrl;
const originalFetch = globalThis.fetch;

function outboxRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'out-1',
    to: 'member@example.test',
    subject: 'Event tomorrow',
    text: 'See you there.',
    kind: 'event_reminder',
    userId: 'u1',
    locale: 'sv',
    dedupeKey: 'event-reminder:e1:u1:1',
    attempts: 0,
    status: 'PENDING',
    nextAttemptAt: new Date(),
    createdAt: new Date(),
    ...overrides,
  };
}

function dueEvent(attendees: unknown[]) {
  return {
    id: 'e1',
    title: 'Fika',
    startsAt: new Date('2026-12-07T14:00:00Z'),
    hostId: 'host-1',
    venue: 'Kafé Kaka',
    privateVenue: false,
    privateVenueHistory: [],
    city: 'Stockholm',
    attendees,
  };
}

beforeEach(() => {
  resetServiceDb();
  config.emailWorker = true;
  config.opsAlertWebhookUrl = '';
  boundary.sendMail.mockResolvedValue(undefined);
  serviceDb.emailOutbox.createMany.mockResolvedValue({ count: 1 });
  serviceDb.emailOutbox.findMany.mockResolvedValue([]);
  serviceDb.emailOutbox.updateMany.mockResolvedValue({ count: 1 });
  serviceDb.emailOutbox.count.mockResolvedValue(1);
  serviceDb.emailOutbox.deleteMany.mockResolvedValue({ count: 3 });
  serviceDb.event.findMany.mockResolvedValue([]);
  serviceDb.block.findMany.mockResolvedValue([]);
});

afterEach(() => {
  config.emailWorker = originalWorker;
  config.opsAlertWebhookUrl = originalWebhook;
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('enqueueEmail', () => {
  it('writes through a transaction client and leaves the immediate drain to the caller', async () => {
    const client = {
      emailOutbox: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };

    await expect(
      enqueueEmail(
        {
          to: 'member@example.test',
          subject: 'Subject',
          text: 'Body',
          kind: 'security_email_change_old',
          dedupeKey: 'email-change-old:req-1',
        },
        { client: client as any }
      )
    ).resolves.toBe(true);

    expect(client.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true })
    );
    expect(serviceDb.emailOutbox.createMany).not.toHaveBeenCalled();
    expect(serviceDb.emailOutbox.findMany).not.toHaveBeenCalled();
  });

  it('normalises the locale and queues with a dedupe key', async () => {
    const nextAttemptAt = new Date('2026-12-06T12:00:00Z');
    await expect(
      enqueueEmail({
        to: 'member@example.test',
        subject: 'Subject',
        text: 'Body',
        kind: 'email_verification',
        dedupeKey: 'verify:1',
        userId: 'u1',
        locale: 'de',
        nextAttemptAt,
      })
    ).resolves.toBe(true);

    expect(serviceDb.emailOutbox.createMany).toHaveBeenCalledWith({
      data: [
        {
          to: 'member@example.test',
          subject: 'Subject',
          text: 'Body',
          kind: 'email_verification',
          userId: 'u1',
          locale: null,
          dedupeKey: 'verify:1',
          nextAttemptAt,
        },
      ],
      skipDuplicates: true,
    });
    await vi.waitFor(() =>
      expect(serviceDb.emailOutbox.findMany).toHaveBeenCalled()
    );
  });

  it('keeps a supported locale and uses the current time by default', async () => {
    await enqueueEmail({
      to: 'member@example.test',
      subject: 'Subject',
      text: 'Body',
      kind: 'event_reminder',
      dedupeKey: 'reminder:1',
      locale: 'fa',
    });
    const row = serviceDb.emailOutbox.createMany.mock.calls[0][0].data[0];
    expect(row.locale).toBe('fa');
    expect(row.nextAttemptAt).toBeInstanceOf(Date);
  });

  it('reports a duplicate without kicking the worker', async () => {
    serviceDb.emailOutbox.createMany.mockResolvedValue({ count: 0 });
    await expect(
      enqueueEmail({
        to: 'member@example.test',
        subject: 'Subject',
        text: 'Body',
        kind: 'event_reminder',
        dedupeKey: 'reminder:1',
      })
    ).resolves.toBe(false);
    expect(serviceDb.emailOutbox.findMany).not.toHaveBeenCalled();
  });

  it('logs and continues when the immediate kick fails', async () => {
    serviceDb.emailOutbox.updateMany.mockRejectedValue(new Error('db down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      enqueueEmail({
        to: 'member@example.test',
        subject: 'Subject',
        text: 'Body',
        kind: 'event_reminder',
        dedupeKey: 'reminder:1',
      })
    ).resolves.toBe(true);
    await vi.waitFor(() => expect(boundary.captureBackgroundError).toHaveBeenCalled());
    expect(boundary.captureBackgroundError).toHaveBeenCalledWith(
      expect.any(Error),
      'email-outbox:kick'
    );
    expect(error).toHaveBeenCalledWith(
      '[mail] immediate outbox kick failed:',
      'db down'
    );
  });

  it('drains a backlog beyond one immediate batch', async () => {
    const rows = Array.from({ length: 21 }, (_, index) =>
      outboxRow({ id: `out-${index}` })
    );
    serviceDb.emailOutbox.findMany
      .mockResolvedValueOnce(rows.slice(0, 20))
      .mockResolvedValueOnce(rows.slice(20));

    await enqueueEmail({
      to: 'backlog@example.test',
      subject: 'Backlog',
      text: 'Body',
      kind: 'email_verification',
      dedupeKey: 'backlog',
    });

    await vi.waitFor(() => expect(boundary.sendMail).toHaveBeenCalledTimes(21));
    expect(serviceDb.emailOutbox.findMany).toHaveBeenCalledTimes(2);
  });

  it('delivers two rapid enqueues without overlapping drains or an interval tick', async () => {
    interface OutboxRow {
      id: string;
      to: string;
      subject: string;
      text: string;
      kind: string;
      status: string;
      attempts: number;
      nextAttemptAt: Date;
      createdAt: Date;
      [key: string]: unknown;
    }
    const rows: OutboxRow[] = [];
    let releaseReads = () => {};
    const readsGate = new Promise<void>((resolve) => {
      releaseReads = resolve;
    });
    let readsInFlight = 0;
    let maxReadsInFlight = 0;

    serviceDb.emailOutbox.createMany.mockImplementation(async ({ data }: any) => {
      rows.push({
        id: `out-${rows.length + 1}`,
        ...data[0],
        status: 'PENDING',
        attempts: 0,
        createdAt: new Date(),
      });
      return { count: 1 };
    });
    serviceDb.emailOutbox.findMany.mockImplementation(async ({ take }: any) => {
      readsInFlight += 1;
      maxReadsInFlight = Math.max(maxReadsInFlight, readsInFlight);
      await readsGate;
      readsInFlight -= 1;
      return rows.filter((row) => row.status === 'PENDING').slice(0, take);
    });
    serviceDb.emailOutbox.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!where.id) return { count: 0 };
      const row = rows.find((candidate) => candidate.id === where.id);
      if (!row || (where.status && row.status !== where.status)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    await enqueueEmail({
      to: 'first@example.test',
      subject: 'First',
      text: 'One',
      kind: 'security_email_change_old',
      dedupeKey: 'first',
    });
    await enqueueEmail({
      to: 'second@example.test',
      subject: 'Second',
      text: 'Two',
      kind: 'security_email_change_new',
      dedupeKey: 'second',
    });

    // Wait until the serialized drain is reading, then release it. The
    // immediate batch must be larger than one, so the old single-row kick has
    // no way to pass this assertion even if the second kick starts later.
    await vi.waitFor(() => expect(serviceDb.emailOutbox.findMany).toHaveBeenCalled());
    releaseReads();

    await vi.waitFor(() => expect(boundary.sendMail).toHaveBeenCalledTimes(2));
    expect(serviceDb.emailOutbox.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 20 })
    );
    expect(maxReadsInFlight).toBe(1);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(boundary.sendMail.mock.calls.map((call) => call[0].to)).toEqual([
      'first@example.test',
      'second@example.test',
    ]);
  });
});

describe('alertOps', () => {
  it('always logs the alert and skips the webhook when unconfigured', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await alertOps('Subject', 'Body');
    expect(error).toHaveBeenCalledWith('[ops][ALERT] Subject\nBody');
  });

  it('posts to the configured webhook', async () => {
    config.opsAlertWebhookUrl = 'https://ops.example.test/hook';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    globalThis.fetch = fetchMock as any;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await alertOps('Subject', 'Body');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://ops.example.test/hook',
      expect.objectContaining({
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subject: 'Subject', text: 'Body' }),
      })
    );
  });

  it('reports a webhook failure without throwing', async () => {
    config.opsAlertWebhookUrl = 'https://ops.example.test/hook';
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network')) as any;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(alertOps('Subject', 'Body')).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith('[ops] alert webhook failed:', 'network');
  });
});

describe('processEmailOutbox', () => {
  it('reclaims expired leases and sends a member mail with unsubscribe headers', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow()]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });

    await expect(processEmailOutbox(5)).resolves.toBe(1);

    expect(serviceDb.emailOutbox.updateMany.mock.calls[0][0]).toMatchObject({
      where: { status: 'SENDING' },
      data: { status: 'PENDING' },
    });
    expect(serviceDb.emailOutbox.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 5,
        where: expect.objectContaining({ status: 'PENDING' }),
      })
    );
    expect(boundary.sendMail).toHaveBeenCalledWith({
      to: 'member@example.test',
      subject: 'Event tomorrow',
      text: expect.stringContaining('See you there.\n\n'),
      headers: {
        'List-Unsubscribe': expect.stringMatching(/^<https?:/),
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
    expect(serviceDb.emailOutbox.updateMany.mock.calls[2][0]).toMatchObject({
      where: { id: 'out-1', status: 'SENDING' },
      data: { status: 'SENT', lastError: null },
    });
  });

  it('sends transactional mail without a subscription footer', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([
      outboxRow({ kind: 'email_verification', userId: 'u1' }),
    ]);
    await processEmailOutbox();
    expect(boundary.sendMail).toHaveBeenCalledWith({
      to: 'member@example.test',
      subject: 'Event tomorrow',
      text: 'See you there.',
    });
  });

  it('uses the English footer for member mail with an unsupported locale', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow({ locale: 'de' })]);

    await expect(processEmailOutbox()).resolves.toBe(1);

    const sent = boundary.sendMail.mock.calls[0][0];
    expect(sent.text).toContain('Email preferences:');
    expect(sent.text).toContain('Unsubscribe from member emails:');
    expect(sent.headers['List-Unsubscribe']).toMatch(/^<https?:/);
  });

  it('skips a claimed row that vanished before the provider call', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow()]);
    serviceDb.emailOutbox.count.mockResolvedValue(0);
    await expect(processEmailOutbox()).resolves.toBe(0);
    expect(boundary.sendMail).not.toHaveBeenCalled();
  });

  it('skips a row another replica already claimed', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow()]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 0 });
    await expect(processEmailOutbox()).resolves.toBe(0);
    expect(boundary.sendMail).not.toHaveBeenCalled();
  });

  it('does not count a send that lost its claim before being marked sent', async () => {
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow()]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    await expect(processEmailOutbox()).resolves.toBe(0);
  });

  it('backs off a transient send failure', async () => {
    boundary.sendMail.mockRejectedValue(new Error('provider unavailable'));
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow({ attempts: 0 })]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(processEmailOutbox()).resolves.toBe(0);

    const failure = serviceDb.emailOutbox.updateMany.mock.calls[2][0];
    expect(failure.data).toMatchObject({
      status: 'PENDING',
      attempts: 1,
      lastError: 'provider unavailable',
    });
    expect(failure.data.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(boundary.captureBackgroundError).toHaveBeenCalledWith(
      expect.any(Error),
      'email-outbox:send'
    );
    expect(error).toHaveBeenCalledWith(
      '[mail] outbox out-1 failed (attempt 1):',
      'provider unavailable'
    );
  });

  it('marks the fifth failure permanent and pages operations', async () => {
    config.opsAlertWebhookUrl = 'https://ops.example.test/hook';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    globalThis.fetch = fetchMock as any;
    boundary.sendMail.mockRejectedValue(new Error('hard bounce'));
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow({ attempts: 4 })]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(processEmailOutbox()).resolves.toBe(0);

    expect(serviceDb.emailOutbox.updateMany.mock.calls[2][0].data).toMatchObject({
      status: 'FAILED',
      attempts: 5,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://ops.example.test/hook',
      expect.objectContaining({
        body: expect.stringContaining('Email outbox permanently failed'),
      })
    );
  });

  it('does not page when the permanent-failure row was already marked', async () => {
    config.opsAlertWebhookUrl = 'https://ops.example.test/hook';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    globalThis.fetch = fetchMock as any;
    boundary.sendMail.mockRejectedValue(new Error('hard bounce'));
    serviceDb.emailOutbox.findMany.mockResolvedValue([outboxRow({ attempts: 4 })]);
    serviceDb.emailOutbox.updateMany
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(processEmailOutbox()).resolves.toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('event reminders', () => {
  it('queues only eligible attendees and skips every opt-out', async () => {
    const eligible = {
      user: {
        id: 'u1',
        email: 'member@example.test',
        locale: 'fa',
        emailNotifications: true,
        eventReminders: true,
        deletedAt: null,
      },
    };
    serviceDb.event.findMany.mockResolvedValue([
      dueEvent([
        eligible,
        {
          user: {
            id: 'u2',
            email: 'deleted@example.test',
            locale: 'en',
            emailNotifications: true,
            eventReminders: true,
            deletedAt: new Date(),
          },
        },
        {
          user: {
            id: 'u3',
            email: '',
            locale: 'en',
            emailNotifications: true,
            eventReminders: true,
            deletedAt: null,
          },
        },
        {
          user: {
            id: 'u4',
            email: 'off@example.test',
            locale: 'en',
            emailNotifications: false,
            eventReminders: true,
            deletedAt: null,
          },
        },
        {
          user: {
            id: 'u5',
            email: 'noreminders@example.test',
            locale: 'sv',
            emailNotifications: true,
            eventReminders: false,
            deletedAt: null,
          },
        },
      ]),
    ]);
    const now = new Date('2026-12-06T14:00:00Z');

    await expect(createDueEventReminders(now)).resolves.toBe(1);

    const create = serviceDb.emailOutbox.createMany.mock.calls[0][0].data[0];
    expect(create).toMatchObject({
      to: 'member@example.test',
      kind: 'event_reminder',
      userId: 'u1',
      locale: 'fa',
      dedupeKey: `event-reminder:e1:u1:${new Date('2026-12-07T14:00:00Z').getTime()}`,
    });
    expect(create.text).toContain('/events/e1/calendar.ics');
    expect(serviceDb.event.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          cancelledAt: null,
          hiddenAt: null,
          startsAt: {
            gte: new Date(now.getTime() + 23 * 60 * 60 * 1000),
            lte: new Date(now.getTime() + 25 * 60 * 60 * 1000),
          },
        },
      })
    );
  });

  it('falls back to Persian for an attendee with an unsupported locale', async () => {
    serviceDb.event.findMany.mockResolvedValue([
      dueEvent([
        {
          user: {
            id: 'u6',
            email: 'member6@example.test',
            locale: 'de',
            emailNotifications: true,
            eventReminders: true,
            deletedAt: null,
          },
        },
      ]),
    ]);

    await expect(
      createDueEventReminders(new Date('2026-12-06T14:00:00Z'))
    ).resolves.toBe(1);

    expect(serviceDb.emailOutbox.createMany.mock.calls[0][0].data[0]).toMatchObject({
      to: 'member6@example.test',
      userId: 'u6',
      locale: 'fa',
      dedupeKey: `event-reminder:e1:u6:${new Date('2026-12-07T14:00:00Z').getTime()}`,
    });
  });

  it('clears reminders for one event and both opt-out scopes', async () => {
    await expect(clearPendingEventReminders('e1')).resolves.toBe(3);
    expect(serviceDb.emailOutbox.deleteMany.mock.calls[0][0].where).toEqual({
      status: { in: ['PENDING', 'SENDING'] },
      OR: [
        { kind: 'event_reminder', dedupeKey: { startsWith: 'event-reminder:e1:' } },
        { kind: 'weekly_digest', text: { contains: 'e1' } },
      ],
    });

    await expect(clearPendingMemberMail('Member@Example.test', true)).resolves.toBe(3);
    expect(serviceDb.emailOutbox.deleteMany.mock.calls[1][0].where).toMatchObject({
      to: { equals: 'Member@Example.test', mode: 'insensitive' },
      kind: 'event_reminder',
    });

    await expect(clearPendingMemberMail('member@example.test', false)).resolves.toBe(3);
    expect(serviceDb.emailOutbox.deleteMany.mock.calls[2][0].where.kind).toEqual({
      in: [
        'event_reminder',
        'event_updated',
        'event_cancelled',
        'event_rsvp',
        'weekly_digest',
        'invite_received',
        'invite_accepted',
      ],
    });
  });

  it('skips reminder recipients blocked with the host in either direction', async () => {
    serviceDb.event.findMany.mockResolvedValueOnce([]);
    await expect(
      createDueEventReminders(new Date('2026-12-06T14:00:00Z'))
    ).resolves.toBe(0);
    expect(serviceDb.block.findMany).not.toHaveBeenCalled();

    const attendee = (id: string) => ({
      user: {
        id,
        email: `${id}@example.test`,
        locale: 'en',
        emailNotifications: true,
        eventReminders: true,
        deletedAt: null,
      },
    });
    serviceDb.event.findMany.mockResolvedValueOnce([
      dueEvent([attendee('u1'), attendee('u2'), attendee('u3')]),
    ]);
    serviceDb.block.findMany.mockResolvedValueOnce([
      { blockerId: 'host-1', blockedId: 'u1' },
      { blockerId: 'u2', blockedId: 'host-1' },
    ]);

    await expect(
      createDueEventReminders(new Date('2026-12-06T14:00:00Z'))
    ).resolves.toBe(1);
    expect(serviceDb.block.findMany).toHaveBeenCalledWith({
      where: {
        OR: [{ blockerId: { in: ['host-1'] } }, { blockedId: { in: ['host-1'] } }],
      },
      select: { blockerId: true, blockedId: true },
    });
    expect(serviceDb.emailOutbox.createMany).toHaveBeenCalledTimes(1);
    expect(serviceDb.emailOutbox.createMany.mock.calls[0][0].data[0]).toMatchObject({
      to: 'u3@example.test',
      userId: 'u3',
    });
  });

  it('clears unsent event mail by owner and optional case-insensitive address', async () => {
    await expect(clearPendingEventMail('u2', 'Mixed@Example.test')).resolves.toBe(3);
    expect(serviceDb.emailOutbox.deleteMany.mock.calls[0][0].where).toEqual({
      status: { in: ['PENDING', 'SENDING'] },
      kind: { in: ['event_reminder', 'event_updated', 'event_cancelled', 'event_rsvp', 'weekly_digest'] },
      OR: [
        { userId: 'u2' },
        { to: { equals: 'Mixed@Example.test', mode: 'insensitive' } },
      ],
    });

    await expect(clearPendingEventMail('u2', null)).resolves.toBe(3);
    expect(serviceDb.emailOutbox.deleteMany.mock.calls[1][0].where.OR).toEqual([
      { userId: 'u2' },
    ]);
  });
});

describe('email worker', () => {
  it('returns a no-op when the worker is disabled', () => {
    config.emailWorker = false;
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const stop = startEmailWorker();
    stop();
    expect(info).toHaveBeenCalledWith('[mail] worker disabled (EMAIL_WORKER=off)');
    expect(serviceDb.emailOutbox.findMany).not.toHaveBeenCalled();
  });

  it('runs both jobs and stops its timer', async () => {
    const stop = startEmailWorker();
    await vi.waitFor(() => expect(serviceDb.event.findMany).toHaveBeenCalled());
    expect(serviceDb.emailOutbox.findMany).toHaveBeenCalled();
    stop();
  });

  it('ignores a queued tick and tolerates a second stop', async () => {
    const callbacks: Array<() => Promise<void>> = [];
    const setIntervalSpy = vi
      .spyOn(globalThis, 'setInterval')
      .mockImplementation(((callback: () => Promise<void>) => {
        callbacks.push(callback);
        return { unref: vi.fn() };
      }) as any);
    const clearIntervalSpy = vi
      .spyOn(globalThis, 'clearInterval')
      .mockImplementation(() => {});
    try {
      const stop = startEmailWorker();
      await vi.waitFor(() => expect(serviceDb.event.findMany).toHaveBeenCalled());
      const processed = serviceDb.emailOutbox.findMany.mock.calls.length;

      stop();
      expect(() => stop()).not.toThrow();
      expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
      expect(callbacks).toHaveLength(1);

      await callbacks[0]();
      expect(serviceDb.emailOutbox.findMany).toHaveBeenCalledTimes(processed);
    } finally {
      setIntervalSpy.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it('logs a failed tick and keeps the process alive', async () => {
    serviceDb.emailOutbox.updateMany.mockRejectedValue(new Error('db offline'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stop = startEmailWorker();
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith('[mail] worker tick failed:', 'db offline')
    );
    stop();
  });
});

describe('weekly emails in the queue', () => {
  it('sends them only when no other mail waits', async () => {
    const digest = outboxRow({ id: 'digest', kind: 'weekly_digest' });
    serviceDb.emailOutbox.findMany.mockImplementation(async ({ where }: any) =>
      where.kind.equals === 'weekly_digest' ? [digest] : [outboxRow({ id: 'reset' })]
    );
    await processEmailOutbox();
    const claimed = () =>
      serviceDb.emailOutbox.updateMany.mock.calls.map((call: any) => call[0].where.id);
    expect(claimed()).toContain('reset');
    expect(claimed()).not.toContain('digest');

    serviceDb.emailOutbox.findMany.mockImplementation(async ({ where }: any) =>
      where.kind.equals === 'weekly_digest' ? [digest] : []
    );
    await processEmailOutbox();
    expect(claimed()).toContain('digest');
  });
});
