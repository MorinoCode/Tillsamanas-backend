import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from './support/context';
import { prismaMock } from './support/prisma';
import { user } from './support/fixtures';
import { preferencesToken, unsubscribeToken } from './support/tokens';

describe('email preferences', () => {

  it('renders the HTML preference page from a valid token', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    const res = await request(app).get(`/api/v1/email/preferences?token=${preferencesToken()}`);
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns JSON preferences on Accept and rejects an invalid token', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    const res = await request(app)
      .get(`/api/v1/email/preferences?token=${preferencesToken()}`)
      .set('Accept', 'application/json');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ emailNotifications: true, eventReminders: true });

    const invalid = await request(app).get('/api/v1/email/preferences?token=bad');
    expect(invalid.status).toBe(404);
  });

  it('updates JSON preferences and clears the right queued mail', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: 'u1@example.test' }));
    prismaMock.user.update.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/email/preferences')
      .send({ token: preferencesToken(), emailNotifications: false, eventReminders: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ emailNotifications: false, eventReminders: true, weeklyDigest: false });
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalled();
  });

  it('updates HTML form preferences and handles reminders-only opt-out', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: 'u1@example.test' }));
    prismaMock.user.update.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/email/preferences')
      .type('form')
      .send({ token: preferencesToken(), emailNotifications: 'on', eventReminders: 'off' });
    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'u1' },
      data: { emailNotifications: true, eventReminders: false, weeklyDigest: false },
    });
  });

  it('keeps queued mail when both preferences stay enabled', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: 'u1@example.test' }));
    prismaMock.user.update.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/email/preferences')
      .send({ token: preferencesToken(), emailNotifications: true, eventReminders: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ emailNotifications: true, eventReminders: true, weeklyDigest: false });
    expect(prismaMock.emailOutbox.deleteMany).not.toHaveBeenCalled();
  });

  it('turns only the weekly email off and drops the queued one', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ weeklyDigest: true }));
    prismaMock.user.update.mockResolvedValue({});
    const kept = await request(app)
      .post('/api/v1/email/preferences')
      .send({ token: preferencesToken(), emailNotifications: true, eventReminders: true });
    expect(kept.body.data.weeklyDigest).toBe(true);
    expect(prismaMock.emailOutbox.deleteMany).not.toHaveBeenCalled();

    const off = await request(app)
      .post('/api/v1/email/preferences')
      .type('form')
      .send({ token: preferencesToken(), emailNotifications: 'on', eventReminders: 'on' });
    expect(off.status).toBe(200);
    expect(prismaMock.emailOutbox.deleteMany).toHaveBeenCalledWith({
      where: { userId: 'u1', kind: 'weekly_digest', status: { in: ['PENDING', 'SENDING'] } },
    });
  });

  it('shows unsubscribe without changing state and detects already-unsubscribed', async () => {
    prismaMock.user.findFirst.mockResolvedValue(
      user({ emailNotifications: false, eventReminders: false })
    );
    const res = await request(app).get(`/api/v1/email/unsubscribe?token=${unsubscribeToken()}`);
    expect(res.status).toBe(200);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('offers the one-click form while the member is still subscribed', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    const res = await request(app).get(`/api/v1/email/unsubscribe?token=${unsubscribeToken()}`);

    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain('<form method="post">');
    expect(res.text).toContain('>Unsubscribe</button>');
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it('unsubscribes via JSON and HTML, idempotently', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: 'u1@example.test' }));
    prismaMock.user.update.mockResolvedValue({});
    const json = await request(app)
      .post('/api/v1/email/unsubscribe')
      .set('Accept', 'application/json')
      .send({ token: unsubscribeToken() });
    expect(json.status).toBe(200);
    expect(json.body.data).toEqual({ emailNotifications: false, eventReminders: false, weeklyDigest: false });

    const html = await request(app)
      .post('/api/v1/email/unsubscribe')
      .type('form')
      .send({ token: unsubscribeToken() });
    expect(html.status).toBe(200);
    expect(html.type).toBe('text/html');
    expect(prismaMock.user.update).toHaveBeenCalledTimes(2);
  });

  it('unsubscribes a member without an address without clearing mail', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: null }));
    prismaMock.user.update.mockResolvedValue({});
    const res = await request(app)
      .post('/api/v1/email/unsubscribe')
      .set('Accept', 'application/json')
      .send({ token: unsubscribeToken('u1', null) });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ emailNotifications: false, eventReminders: false, weeklyDigest: false });
    expect(prismaMock.emailOutbox.deleteMany).not.toHaveBeenCalled();
  });

  it('rejects a link mailed to the old address after an email change', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user({ email: 'new@example.test' }));
    const stale = await request(app)
      .get(`/api/v1/email/preferences?token=${preferencesToken('u1', 'old@example.test')}`);
    expect(stale.status).toBe(404);

    const staleUnsub = await request(app)
      .post('/api/v1/email/unsubscribe')
      .set('Accept', 'application/json')
      .send({ token: unsubscribeToken('u1', 'old@example.test') });
    expect(staleUnsub.status).toBe(404);
  });

  it('still accepts a legacy capability token without an address binding', async () => {
    prismaMock.user.findFirst.mockResolvedValue(user());
    const res = await request(app).get(
      `/api/v1/email/preferences?token=${preferencesToken('u1', null)}`
    );
    expect(res.status).toBe(200);
  });

  it('rejects a bound token when the member has no current address or no row', async () => {
    prismaMock.user.findFirst.mockResolvedValueOnce(user({ email: null }));
    const noAddress = await request(app)
      .get(`/api/v1/email/preferences?token=${preferencesToken()}`);
    expect(noAddress.status).toBe(404);

    prismaMock.user.findFirst.mockResolvedValueOnce(null);
    const missing = await request(app)
      .get(`/api/v1/email/preferences?token=${preferencesToken()}`);
    expect(missing.status).toBe(404);
  });

  it('rejects a prefs token on the unsubscribe endpoint', async () => {
    const res = await request(app).get(`/api/v1/email/unsubscribe?token=${preferencesToken()}`);
    expect(res.status).toBe(404);
  });
});
