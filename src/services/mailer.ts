import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { prisma } from '../db/prisma';

/**
 * Transactional email.
 *
 * Three transports keep the same code honest in every environment:
 *  - `log`  development: the message is printed, nothing leaves the machine.
 *  - `file` development/test: an .eml file lands in MAIL_DIR, so the e2e suite
 *           can click the real link without a provider account.
 *  - `http` production: POSTs to a provider's JSON API (MAIL_API_URL), which is
 *           deliberately provider-agnostic; SPF/DKIM belong to the sending
 *           domain and are configured at the provider/DNS, not here.
 *
 * Production refuses to boot with `log`/`file` (see config), so a staging
 * deploy cannot silently drop password-reset mail.
 */

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * Transport headers such as `List-Unsubscribe`. HTTP JSON providers take
   * them as data, so there is no SMTP header-injection surface; CR/LF is still
   * rejected to keep a malformed capability URL from corrupting the request.
   */
  headers?: Record<string, string>;
}

function safeHeaders(headers: Record<string, string> | undefined): Array<[string, string]> {
  if (!headers) return [];
  return Object.entries(headers).map(([name, value]) => {
    if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
      throw new Error(`Unsafe mail header: ${name}`);
    }
    return [name, value];
  });
}

/** A subject or address is data, not a header: strip line breaks in the .eml. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

async function sendWithHttp(message: MailMessage): Promise<void> {
  const isPostmark = config.mail.provider === 'postmark';
  const response = await fetch(config.mail.apiUrl, {
    method: 'POST',
    // A provider that accepts the connection and then stalls must not hold the
    // outbox worker for its whole lease and invite a second replica to resend.
    signal: AbortSignal.timeout(15_000),
    headers: {
      'content-type': 'application/json',
      ...(isPostmark
        ? { 'x-postmark-server-token': config.mail.apiKey }
        : { authorization: `Bearer ${config.mail.apiKey}` }),
    },
    body: JSON.stringify(
      isPostmark
        ? {
            From: config.mail.from,
            To: message.to,
            Subject: message.subject,
            TextBody: message.text,
            ...(message.html ? { HtmlBody: message.html } : {}),
            MessageStream: 'outbound',
            ...(message.headers
              ? {
                  Headers: safeHeaders(message.headers).map(([Name, Value]) => ({ Name, Value })),
                }
              : {}),
          }
        : {
            from: config.mail.from,
            to: [message.to],
            subject: message.subject,
            text: message.text,
            html: message.html,
            ...(message.headers ? { headers: Object.fromEntries(safeHeaders(message.headers)) } : {}),
          }
    ),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Mail provider responded ${response.status}: ${body.slice(0, 200)}`);
  }
}

export async function sendMail(message: MailMessage): Promise<void> {
  // A hard bounce or spam complaint is a permanent stop. Security mail must
  // respect this too: repeatedly sending to a dead address damages the domain.
  if (config.mail.transport !== 'log') {
    const suppressed = await prisma.emailSuppression.findUnique({
      where: { email: message.to.toLowerCase() },
      select: { email: true },
    });
    if (suppressed) {
      console.info(`[mail] suppressed ${message.to} (${message.subject})`);
      return;
    }
  }

  if (config.mail.transport === 'http') {
    await sendWithHttp(message);
    return;
  }

  if (config.mail.transport === 'file') {
    await mkdir(config.mail.dir, { recursive: true });
    const body = [
      `To: ${oneLine(message.to)}`,
      `From: ${oneLine(config.mail.from)}`,
      `Subject: ${oneLine(message.subject)}`,
      ...safeHeaders(message.headers).map(([name, value]) => `${name}: ${value}`),
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      message.text,
      '',
    ].join('\n');
    const fileName = `${Date.now()}-${randomUUID()}.eml`;
    await writeFile(path.join(config.mail.dir, fileName), body, 'utf8');
    console.info(`[mail:file] ${message.subject} -> ${message.to} (${fileName})`);
    return;
  }

  console.info(`[mail:log] to=${message.to} subject="${message.subject}"\n${message.text}`);
}
