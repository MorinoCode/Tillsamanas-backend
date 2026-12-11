import { describe, expect, it } from 'vitest';
import {
  accountDeletedEmail,
  appealAlertEmail,
  appealOutcomeEmail,
  emailChangeConfirmEmail,
  emailChangedEmail,
  emailVerificationEmail,
  eventCancelledEmail,
  eventReminderEmail,
  eventUpdatedEmail,
  hostReviewOutcomeEmail,
  inviteAcceptedEmail,
  inviteEmail,
  memberMailFooter,
  moderatorSecurityEmail,
  newDeviceEmail,
  passwordResetEmail,
  reportAlertEmail,
  reportOutcomeEmail,
  suspensionEmail,
  type EventChange,
} from '../../src/services/emailTemplates';
import { EMAIL_FOOTER_COPY } from '../../src/services/emailCopy';

const LANGS = ['fa', 'sv', 'en'] as const;

describe('member mail footer', () => {
  it('carries preference, unsubscribe and the security promise in each language', () => {
    for (const lang of LANGS) {
      const footer = memberMailFooter(lang, 'https://prefs.test/x', 'https://unsub.test/y');
      expect(footer).toContain('https://prefs.test/x');
      expect(footer).toContain('https://unsub.test/y');
      expect(footer).toContain(EMAIL_FOOTER_COPY[lang].preferences);
      expect(footer).toContain(EMAIL_FOOTER_COPY[lang].unsubscribe);
      expect(footer).toContain(EMAIL_FOOTER_COPY[lang].security);
    }
  });
});

describe('account lifecycle mail', () => {
  it('localizes the reset link and its 30-minute window', () => {
    for (const lang of LANGS) {
      const mail = passwordResetEmail(lang, 'https://web.test/reset?token=t');
      expect(mail.subject).toBeTruthy();
      expect(mail.text).toContain('https://web.test/reset?token=t');
      expect(mail.text).toMatch(/30|۳۰/);
    }
    expect(passwordResetEmail('en', 'L').text).toContain('ignore this email');
    expect(passwordResetEmail('fa', 'L').text).toContain('نادیده');
    expect(passwordResetEmail('sv', 'L').text).toContain('ignorera');
  });

  it('localizes verification mail and its 24-hour window', () => {
    for (const lang of LANGS) {
      const mail = emailVerificationEmail(lang, 'https://web.test/verify?token=t');
      expect(mail.subject).toBeTruthy();
      expect(mail.text).toContain('https://web.test/verify?token=t');
      expect(mail.text).toMatch(/24|۲۴/);
    }
  });

  it('states what deletion did to profile, events and messages', () => {
    expect(accountDeletedEmail('en').text).toContain('anonymised');
    expect(accountDeletedEmail('en').text).toContain('cancelled');
    expect(accountDeletedEmail('sv').subject).toContain('raderats');
    expect(accountDeletedEmail('fa').subject).toContain('حذف');
  });
});

describe('security mail', () => {
  it('names the new device, UTC time and the recovery action', () => {
    for (const lang of LANGS) {
      const mail = newDeviceEmail(lang, 'Firefox on Windows', '2026-12-06T12:00:00.000Z');
      expect(mail.subject).toBeTruthy();
      expect(mail.text).toContain('Firefox on Windows');
      expect(mail.text).toContain('2026-12-06T12:00:00.000Z');
      expect(mail.text).toMatch(/UTC/);
    }
  });

  it('keeps the two sides of an email change distinct', () => {
    for (const lang of LANGS) {
      const oldSide = emailChangeConfirmEmail(lang, 'old', 'https://web.test/old');
      const newSide = emailChangeConfirmEmail(lang, 'new', 'https://web.test/new');
      expect(oldSide.subject).not.toBe(newSide.subject);
      expect(oldSide.text).toContain('https://web.test/old');
      expect(newSide.text).toContain('https://web.test/new');
    }
  });

  it('confirms the new address after the change', () => {
    for (const lang of LANGS) {
      const mail = emailChangedEmail(lang, 'new@example.test');
      expect(mail.text).toContain('new@example.test');
    }
    expect(emailChangedEmail('en', 'new@example.test').text).toContain('session');
  });
});

describe('invitation mail', () => {
  it('distinguishes an event invite from a plan invitation', () => {
    for (const lang of LANGS) {
      const event = inviteEmail(lang, 'Sara', 'EVENT', 'Fika');
      const plan = inviteEmail(lang, 'Sara', 'PLAN', 'Fika i parken');
      expect(event.subject).toContain('Sara');
      expect(event.text).toContain('Fika');
      expect(plan.text).toContain('Fika i parken');
      expect(event.text).not.toBe(plan.text);
    }
  });

  it('confirms the accepted invitation and the unlocked chat', () => {
    for (const lang of LANGS) {
      const mail = inviteAcceptedEmail(lang, 'Sara', 'Fika');
      expect(mail.subject).toBeTruthy();
      expect(mail.text).toContain('Sara');
      expect(mail.text).toContain('Fika');
    }
  });
});

describe('event lifecycle mail', () => {
  const changes: EventChange[] = ['time', 'venue', 'city', 'capacity', 'title', 'price'];

  it('labels every material change in English', () => {
    const mail = eventUpdatedEmail(
      'en',
      'Fika',
      changes,
      'Saturday 15:00',
      'Kafé Kaka, Stockholm'
    );
    expect(mail.subject).toContain('Fika');
    for (const label of ['time', 'venue', 'city', 'capacity', 'title', 'price']) {
      expect(mail.text).toContain(label);
    }
    expect(mail.text).toContain('Saturday 15:00');
    expect(mail.text).toContain('Kafé Kaka, Stockholm');
  });

  it('handles an update with no listed change', () => {
    const mail = eventUpdatedEmail('sv', 'Fika', [], 'lördag', 'Malmö');
    expect(mail.text).toContain('Värden ändrade');
    expect(mail.text).toContain('Malmö');
  });

  it('includes a cancellation reason only when one exists', () => {
    const withReason = eventCancelledEmail('en', 'Fika', 'Saturday', 'Rain');
    expect(withReason.subject).toContain('Fika');
    expect(withReason.text).toContain('Reason: Rain');

    const without = eventCancelledEmail('en', 'Fika', 'Saturday');
    expect(without.text).not.toContain('Reason:');
    const nullReason = eventCancelledEmail('en', 'Fika', 'Saturday', null);
    expect(nullReason.text).not.toContain('Reason:');

    const fa = eventCancelledEmail('fa', 'فیکا', 'شنبه');
    expect(fa.text).toContain('لغو');
    expect(fa.text).not.toContain('دلیل:');
    const sv = eventCancelledEmail('sv', 'Fika', 'lördag');
    expect(sv.text).toContain('ställt in');
    expect(sv.text).not.toContain('Anledning:');
  });

  it('adds the calendar link to the reminder', () => {
    for (const lang of LANGS) {
      const mail = eventReminderEmail(lang, 'Fika', 'Tomorrow 15:00', 'Malmö', 'https://ics.test/e1');
      expect(mail.subject).toContain('Fika');
      expect(mail.text).toContain('https://ics.test/e1');
      expect(mail.text).toContain('Malmö');
    }
  });
});

describe('safety queue mail', () => {
  it('reports every field an operator needs and encodes the queue link', () => {
    const mail = reportAlertEmail({
      reporterId: 'u1',
      reportId: 'report/1',
      targetType: 'MESSAGE',
      targetId: 'm1',
      targetUserId: 'u2',
      reason: 'SAFETY_RISK',
      details: 'Threat',
      consoleUrl: 'https://api.test/moderation/console',
    });
    expect(mail.subject).toContain('MESSAGE');
    expect(mail.subject).toContain('SAFETY_RISK');
    expect(mail.text).toContain('Reporter: u1');
    expect(mail.text).toContain('Target user: u2');
    expect(mail.text).toContain('Details:\nThreat');
    expect(mail.text).toContain('report%2F1');
  });

  it('omits optional report fields and the target user when absent', () => {
    const mail = reportAlertEmail({
      reporterId: 'u1',
      reportId: 'r1',
      targetType: 'PROFILE',
      targetId: 'u2',
      reason: 'SPAM',
      consoleUrl: 'https://api.test/console',
    });
    expect(mail.text).not.toContain('Target user');
    expect(mail.text).not.toContain('Details:');
  });

  it('never reveals another member outcome to the reporter', () => {
    for (const lang of LANGS) {
      const resolved = reportOutcomeEmail(lang, 'RESOLVED');
      const dismissed = reportOutcomeEmail(lang, 'DISMISSED');
      expect(resolved.subject).toBe(dismissed.subject);
      expect(resolved.text).not.toBe(dismissed.text);
    }
  });

  it('states the reason, end date and appeal link of a suspension', () => {
    const until = new Date('2027-01-01T00:00:00Z');
    for (const lang of LANGS) {
      const mail = suspensionEmail(lang, {
        reason: 'Harassment',
        until,
        appealUrl: 'https://api.test/appeals?token=t',
      });
      expect(mail.subject).toBeTruthy();
      expect(mail.text).toContain('Harassment');
      expect(mail.text).toContain('2027-01-01');
      expect(mail.text).toContain('https://api.test/appeals?token=t');
    }
    const openEnded = suspensionEmail('en', {
      reason: 'Review',
      until: null,
      appealUrl: 'x',
    });
    expect(openEnded.text).toContain('until it is reviewed');
  });

  it('reports accepted and rejected appeals distinctly', () => {
    for (const lang of LANGS) {
      const accepted = appealOutcomeEmail(lang, true);
      const rejected = appealOutcomeEmail(lang, false);
      expect(accepted.subject).toBe(rejected.subject);
      expect(accepted.text).not.toBe(rejected.text);
    }
  });

  it('reports approved and rejected host reviews distinctly', () => {
    for (const lang of LANGS) {
      expect(hostReviewOutcomeEmail(lang, true).text).not.toBe(
        hostReviewOutcomeEmail(lang, false).text
      );
    }
  });

  it('alerts on every moderator security kind without secrets', () => {
    const kinds = [
      'failed_login',
      'mfa_failed',
      'new_ip',
      'recovery_code_used',
      'session_drift',
    ] as const;
    for (const kind of kinds) {
      const mail = moderatorSecurityEmail({
        kind,
        email: 'mod@example.test',
        ip: '203.0.113.9',
        userAgent: 'Firefox',
        at: new Date('2026-12-06T12:00:00Z'),
      });
      expect(mail.subject).toContain('[Tillsamanas security]');
      expect(mail.text).toContain('mod@example.test');
      expect(mail.text).toContain('203.0.113.9');
      expect(mail.text).toContain('2026-12-06T12:00:00.000Z');
      expect(mail.text).not.toMatch(/password:\s/i);
    }
    const unknown = moderatorSecurityEmail({
      kind: 'new_ip',
      email: 'mod@example.test',
      ip: null,
      userAgent: null,
      at: new Date(),
    });
    expect(unknown.text).toContain('IP: unknown');
    expect(unknown.text).toContain('Device: unknown');
  });

  it('puts the appeal in the operator queue with an encoded link', () => {
    const mail = appealAlertEmail({
      appealId: 'appeal/1',
      userId: 'u1',
      userName: 'Sara',
      userEmail: null,
      reason: 'Safety',
      until: null,
      message: 'Please review',
      consoleUrl: 'https://api.test/console',
    });
    expect(mail.subject).toContain('appeal');
    expect(mail.text).toContain('no email');
    expect(mail.text).toContain('Suspended until: review');
    expect(mail.text).toContain('Please review');
    expect(mail.text).toContain('appeal%2F1');

    const withDate = appealAlertEmail({
      appealId: 'a1',
      userId: 'u1',
      userName: 'Sara',
      userEmail: 's@example.test',
      reason: 'Safety',
      until: new Date('2027-01-01T00:00:00Z'),
      message: 'x',
      consoleUrl: 'https://api.test/console',
    });
    expect(withDate.text).toContain('2027-01-01T00:00:00.000Z');
  });
});
