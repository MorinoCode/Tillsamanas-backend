import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from './support/context';
import { asMod, authAs, authAsReauthenticated } from './support/moderator';
import { prismaMock } from './support/prisma';

const BASE = '/api/v1/moderation/home-members';
const text = { name: ' Sara ', city: 'Uppsala' };
const member = {
  isActive: true,
  imageUrl: '/assets/images/a.jpg',
  age: 29,
  content: { fa: text, sv: text, en: { ...text, bio: 'Fika', interests: ['Poetry'] } },
};
const post = (url: string, body: object = {}) => asMod(request(app).post(url)).send(body);

describe('public home members', () => {
  it('serves only active cards, and a new version right after a write', async () => {
    prismaMock.homeMember.findMany.mockResolvedValueOnce([{ id: 'p1' }]);
    const first = await request(app).get('/api/v1/home-members');
    expect(first.body).toEqual({ success: true, data: [{ id: 'p1' }] });
    expect(prismaMock.homeMember.findMany.mock.calls[0][0]).toMatchObject({
      where: { isActive: true },
    });

    authAsReauthenticated();
    prismaMock.homeMember.deleteMany.mockResolvedValue({ count: 1 });
    expect((await post(`${BASE}/p1/delete`)).status).toBe(200);
    prismaMock.homeMember.findMany.mockResolvedValueOnce([]);
    expect((await request(app).get('/api/v1/home-members')).body.data).toEqual([]);
  });

  it('reports a database failure', async () => {
    prismaMock.homeMember.findMany.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).get('/api/v1/home-members')).status).toBe(500);
  });
});

describe('home member administration', () => {
  it('refuses a missing session, and any write without a recent password check', async () => {
    expect((await request(app).get(BASE)).status).toBe(401);
    authAs();
    for (const url of [BASE, `${BASE}/p1`, `${BASE}/p1/delete`]) {
      expect((await post(url, member)).body.code, url).toBe('REAUTH_REQUIRED');
    }
  });

  it('lists every card', async () => {
    authAs();
    prismaMock.homeMember.findMany.mockResolvedValueOnce([{ id: 'p1', isActive: false }]);
    expect((await asMod(request(app).get(BASE))).body.data).toHaveLength(1);
    prismaMock.homeMember.findMany.mockRejectedValueOnce(new Error('down'));
    expect((await asMod(request(app).get(BASE))).status).toBe(500);
  });

  it('creates a trimmed card and audits it', async () => {
    authAsReauthenticated();
    prismaMock.homeMember.create.mockResolvedValue({ id: 'p9' });
    expect((await post(BASE, member)).status).toBe(201);
    const { data } = prismaMock.homeMember.create.mock.calls[0][0];
    expect(data.age).toBe(29);
    expect(data.content.fa).toEqual({ name: 'Sara', city: 'Uppsala', bio: '', interests: [] });
    expect(prismaMock.moderationAction.create.mock.calls[0][0].data).toMatchObject({
      action: 'HOME_MEMBER_CREATED',
      targetType: 'HOME_MEMBER',
      targetId: 'p9',
      moderatorId: 'm1',
    });
  });

  it('rejects a minor, an unsafe image, too many interests and a missing language', async () => {
    authAsReauthenticated();
    const bad = [
      { ...member, age: 17 },
      { ...member, imageUrl: 'http://plain.test/a.jpg' },
      { ...member, content: { ...member.content, en: { ...text, interests: ['a', 'b', 'c', 'd'] } } },
      { ...member, content: { ...member.content, sv: { ...text, name: ' ' } } },
      { ...member, content: { fa: text, en: text } },
    ];
    for (const body of bad) expect((await post(BASE, body)).status).toBe(400);
    expect(prismaMock.homeMember.create).not.toHaveBeenCalled();
  });

  it('updates a card, and answers 404 for an unknown one', async () => {
    authAsReauthenticated();
    prismaMock.homeMember.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.homeMember.findUnique.mockResolvedValue({ id: 'p1' });
    const res = await post(`${BASE}/p1`, { ...member, age: null });
    expect(res.body).toEqual({ success: true, data: { id: 'p1' } });

    prismaMock.homeMember.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await post(`${BASE}/nope`, member)).status).toBe(404);
    expect((await post(`${BASE}/p1`, {})).status).toBe(400);
    expect(prismaMock.moderationAction.create).toHaveBeenCalledTimes(1);
  });

  it('answers 404 or 500 when a delete finds nothing or fails', async () => {
    authAsReauthenticated();
    prismaMock.homeMember.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect((await post(`${BASE}/nope/delete`)).status).toBe(404);
    prismaMock.homeMember.deleteMany.mockRejectedValueOnce(new Error('down'));
    expect((await post(`${BASE}/p1/delete`)).status).toBe(500);
  });
});
