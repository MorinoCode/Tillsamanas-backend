import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../controllers/support/context';
import { prismaMock } from '../controllers/support/prisma';
import { user } from '../controllers/support/fixtures';
import { unsubscribeToken } from '../controllers/support/tokens';
import { unsubscribePage } from '../../src/services/emailPreferences';

describe('unsubscribe page capability separation', () => {
  it('never mints or links a preferences token from an unsubscribe token', async () => {
    prismaMock.user.findFirst.mockResolvedValue(
      user({ emailNotifications: true, eventReminders: true })
    );
    const landing = await request(app).get(`/api/v1/email/unsubscribe?token=${unsubscribeToken()}`);
    expect(landing.status).toBe(200);
    expect(landing.text).not.toContain('/email/preferences');
    expect(prismaMock.user.update).not.toHaveBeenCalled();

    prismaMock.user.update.mockResolvedValue({});
    const done = await request(app)
      .post('/api/v1/email/unsubscribe')
      .type('form')
      .send({ token: unsubscribeToken() });
    expect(done.status).toBe(200);
    expect(done.text).not.toContain('/email/preferences');
  });

  it('renders the manage link only when a preferences link is supplied', () => {
    const withoutLink = unsubscribePage({ token: 't', lang: 'en', already: false });
    expect(withoutLink).not.toContain('/email/preferences');

    const withLink = unsubscribePage({
      token: 't',
      preferencesHref: '/email/preferences?token=prefs-token',
      lang: 'en',
      already: false,
      done: true,
    });
    expect(withLink).toContain('href="/email/preferences?token=prefs-token"');
  });
});
