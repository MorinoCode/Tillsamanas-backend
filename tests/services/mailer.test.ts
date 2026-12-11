import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({ mkdir: vi.fn(), writeFile: vi.fn() }));

vi.mock('node:fs/promises', () => ({ mkdir: fs.mkdir, writeFile: fs.writeFile }));
vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('./support/db')).serviceDb,
}));

import { resetServiceDb, serviceDb } from './support/db';
import { config } from '../../src/config';
import { sendMail } from '../../src/services/mailer';

const originalMail = { ...config.mail };
const originalFetch = globalThis.fetch;

const message = {
  to: 'member@example.test',
  subject: 'Hello',
  text: 'Body text',
  html: '<p>Body text</p>',
  headers: { 'List-Unsubscribe': '<https://example.test/u>' },
};

beforeEach(() => {
  resetServiceDb();
  fs.mkdir.mockResolvedValue(undefined);
  fs.writeFile.mockResolvedValue(undefined);
  serviceDb.emailSuppression.findUnique.mockResolvedValue(null);
  config.mail.transport = 'log';
  config.mail.provider = 'resend';
  config.mail.dir = '/tmp/tillsamanas-mail-test';
  config.mail.apiUrl = 'https://mail.example.test/send';
  config.mail.apiKey = 'test-key';
  config.mail.from = 'Tillsamanas <no-reply@example.test>';
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  Object.assign(config.mail, originalMail);
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('mail transports', () => {
  it('logs in development without checking suppression', async () => {
    await sendMail(message);
    expect(serviceDb.emailSuppression.findUnique).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      '[mail:log] to=member@example.test subject="Hello"\nBody text'
    );
  });

  it('writes a sanitized .eml file and creates the directory', async () => {
    config.mail.transport = 'file';
    await sendMail({
      ...message,
      to: 'member@example.test\r\nBcc: evil@example.test',
      subject: 'Hello\nBcc: evil@example.test',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });

    expect(fs.mkdir).toHaveBeenCalledWith(config.mail.dir, { recursive: true });
    expect(fs.writeFile).toHaveBeenCalledTimes(1);
    const [file, body, encoding] = fs.writeFile.mock.calls[0];
    expect(file).toContain('.eml');
    expect(encoding).toBe('utf8');
    expect(body).toContain('To: member@example.test Bcc: evil@example.test');
    expect(body).toContain('Subject: Hello Bcc: evil@example.test');
    expect(body).toContain('List-Unsubscribe: <https://example.test/u>');
    expect(body).toContain('Content-Type: text/plain; charset=utf-8');
    expect(body).toContain('\nBody text\n');
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('.eml)'));
  });

  it('writes a file without optional headers', async () => {
    config.mail.transport = 'file';
    await sendMail({
      to: 'member@example.test',
      subject: 'Hello',
      text: 'Body text',
    });

    const body = fs.writeFile.mock.calls[0][1];
    expect(body).toContain('MIME-Version: 1.0');
    expect(body).not.toContain('List-Unsubscribe');
  });

  it('suppresses a hard-bounced address before any transport write', async () => {
    config.mail.transport = 'file';
    serviceDb.emailSuppression.findUnique.mockResolvedValue({
      email: 'member@example.test',
    });

    await sendMail(message);

    expect(serviceDb.emailSuppression.findUnique).toHaveBeenCalledWith({
      where: { email: 'member@example.test' },
      select: { email: true },
    });
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledWith(
      '[mail] suppressed member@example.test (Hello)'
    );
  });

  it('POSTs generic provider JSON with the bearer key', async () => {
    config.mail.transport = 'http';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    globalThis.fetch = fetchMock as any;

    await sendMail(message);

    expect(fetchMock).toHaveBeenCalledWith(
      'https://mail.example.test/send',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer test-key',
        },
      })
    );
    const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(sent).toEqual({
      from: 'Tillsamanas <no-reply@example.test>',
      to: ['member@example.test'],
      subject: 'Hello',
      text: 'Body text',
      html: '<p>Body text</p>',
      headers: { 'List-Unsubscribe': '<https://example.test/u>' },
    });
  });

  it('maps a Postmark request and omits HTML when absent', async () => {
    config.mail.transport = 'http';
    config.mail.provider = 'postmark';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    globalThis.fetch = fetchMock as any;

    await sendMail({
      to: 'member@example.test',
      subject: 'Hello',
      text: 'Body',
      headers: { 'X-Test': 'one' },
    });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      'content-type': 'application/json',
      'x-postmark-server-token': 'test-key',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      From: 'Tillsamanas <no-reply@example.test>',
      To: 'member@example.test',
      Subject: 'Hello',
      TextBody: 'Body',
      MessageStream: 'outbound',
      Headers: [{ Name: 'X-Test', Value: 'one' }],
    });
  });

  it('includes Postmark HTML and omits an empty header map', async () => {
    config.mail.transport = 'http';
    config.mail.provider = 'postmark';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    globalThis.fetch = fetchMock as any;

    await sendMail({
      to: 'member@example.test',
      subject: 'Hello',
      text: 'Body',
      html: '<p>Body</p>',
    });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      From: 'Tillsamanas <no-reply@example.test>',
      To: 'member@example.test',
      Subject: 'Hello',
      TextBody: 'Body',
      HtmlBody: '<p>Body</p>',
      MessageStream: 'outbound',
    });
  });

  it('omits generic provider headers and html when absent', async () => {
    config.mail.transport = 'http';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    globalThis.fetch = fetchMock as any;

    await sendMail({ to: 'member@example.test', subject: 'Hello', text: 'Body' });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      from: 'Tillsamanas <no-reply@example.test>',
      to: ['member@example.test'],
      subject: 'Hello',
      text: 'Body',
    });
  });

  it('fails on a provider error with a bounded body', async () => {
    config.mail.transport = 'http';
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: vi.fn().mockResolvedValue('x'.repeat(500)),
    });
    globalThis.fetch = fetchMock as any;

    await expect(sendMail(message)).rejects.toThrow(
      `Mail provider responded 500: ${'x'.repeat(200)}`
    );
  });

  it('handles an unreadable provider error body', async () => {
    config.mail.transport = 'http';
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: vi.fn().mockRejectedValue(new Error('stream closed')),
    }) as any;

    await expect(sendMail(message)).rejects.toThrow(
      'Mail provider responded 503: '
    );
  });

  it('rejects CR/LF in a header name or value before sending', async () => {
    config.mail.transport = 'http';
    globalThis.fetch = vi.fn();
    await expect(
      sendMail({ ...message, headers: { 'Bad\nName': 'value' } })
    ).rejects.toThrow('Unsafe mail header: Bad\nName');
    expect(globalThis.fetch).not.toHaveBeenCalled();

    await expect(
      sendMail({ ...message, headers: { 'X-Test': 'value\r\nInjected: yes' } })
    ).rejects.toThrow('Unsafe mail header: X-Test');
  });
});
