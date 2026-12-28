import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import request from 'supertest';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { app } from './support/context';
import { authHeader, loginAs } from './support/http';
import { asMod, authAs, authAsReauthenticated } from './support/moderator';
import { prismaMock } from './support/prisma';

const BASE = '/api/v1/moderation/home-cards';
const text = { title: ' Fika ', buttonLabel: 'Open' };
const card = {
  isActive: true,
  imageUrl: '/assets/images/a.jpg',
  linkUrl: '/events',
  content: { fa: text, sv: text, en: { ...text, stats: [{ value: '20 kr' }] } },
};
const post = (url: string, body: object = {}) => asMod(request(app).post(url)).send(body);

describe('public home cards', () => {
  it('serves only active cards in order, and a new version right after a write', async () => {
    prismaMock.homeCard.findMany.mockResolvedValueOnce([{ id: 'c1' }]);
    const first = await request(app).get('/api/v1/home-cards');
    expect(first.body).toEqual({ success: true, data: [{ id: 'c1' }] });
    expect(prismaMock.homeCard.findMany.mock.calls[0][0]).toMatchObject({
      where: { isActive: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });

    authAsReauthenticated();
    prismaMock.homeCard.deleteMany.mockResolvedValue({ count: 1 });
    expect((await post(`${BASE}/c1/delete`)).status).toBe(200);
    prismaMock.homeCard.findMany.mockResolvedValueOnce([]);
    expect((await request(app).get('/api/v1/home-cards')).body.data).toEqual([]);
  });

  it('reports a database failure', async () => {
    prismaMock.homeCard.findMany.mockRejectedValueOnce(new Error('down'));
    expect((await request(app).get('/api/v1/home-cards')).status).toBe(500);
  });
});

describe('home card administration', () => {
  it('refuses a missing session, and any write without a recent password check', async () => {
    expect((await request(app).get(BASE)).status).toBe(401);
    authAs();
    for (const url of [BASE, `${BASE}/image`, `${BASE}/order`, `${BASE}/c1`, `${BASE}/c1/delete`]) {
      const res = await post(url, card);
      expect(res.body.code, url).toBe('REAUTH_REQUIRED');
    }
  });

  it('lists every card', async () => {
    authAs();
    prismaMock.homeCard.findMany.mockResolvedValueOnce([{ id: 'c1', isActive: false }]);
    expect((await asMod(request(app).get(BASE))).body.data).toHaveLength(1);
    prismaMock.homeCard.findMany.mockRejectedValueOnce(new Error('down'));
    expect((await asMod(request(app).get(BASE))).status).toBe(500);
  });

  it('appends a trimmed card and audits it', async () => {
    authAsReauthenticated();
    prismaMock.homeCard.create.mockResolvedValue({ id: 'c9' });
    prismaMock.homeCard.aggregate.mockResolvedValueOnce({ _max: { position: null } });
    expect((await post(BASE, card)).status).toBe(201);
    prismaMock.homeCard.aggregate.mockResolvedValueOnce({ _max: { position: 4 } });
    await post(BASE, card);
    const [first, second] = prismaMock.homeCard.create.mock.calls.map(([arg]: any) => arg.data);
    expect(first.position).toBe(0);
    expect(second.position).toBe(5);
    expect(first.content.en).toEqual({
      title: 'Fika',
      subtitle: '',
      description: '',
      buttonLabel: 'Open',
      stats: [{ value: '20 kr', label: '' }],
    });
    expect(prismaMock.moderationAction.create.mock.calls[0][0].data).toMatchObject({
      action: 'HOME_CARD_CREATED',
      targetId: 'c9',
      moderatorId: 'm1',
    });
  });

  it('rejects unsafe links, unsafe images and a missing language', async () => {
    authAsReauthenticated();
    const bad = [
      { ...card, linkUrl: 'javascript:alert(1)' },
      { ...card, linkUrl: '//evil.test' },
      { ...card, linkUrl: '/\\evil.test' },
      { ...card, linkUrl: 'http://plain.test' },
      { ...card, imageUrl: 'http://plain.test/a.jpg' },
      { ...card, content: { fa: text, en: text } },
      { ...card, content: { ...card.content, sv: { ...text, title: ' ' } } },
    ];
    for (const body of bad) expect((await post(BASE, body)).status).toBe(400);
    expect(prismaMock.homeCard.create).not.toHaveBeenCalled();
  });

  it('updates a card, and answers 404 for an unknown one', async () => {
    authAsReauthenticated();
    prismaMock.homeCard.updateMany.mockResolvedValueOnce({ count: 1 });
    prismaMock.homeCard.findUnique.mockResolvedValue({ id: 'c1' });
    const imageUrl = 'http://localhost:4000/uploads/home/a.webp';
    const res = await post(`${BASE}/c1`, { ...card, imageUrl, linkUrl: 'https://ok.test/x' });
    expect(res.body).toEqual({ success: true, data: { id: 'c1' } });

    prismaMock.homeCard.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await post(`${BASE}/nope`, card)).status).toBe(404);
    expect((await post(`${BASE}/c1`, {})).status).toBe(400);
    expect(prismaMock.moderationAction.create).toHaveBeenCalledTimes(1);
  });

  it('answers 404 or 500 when a delete finds nothing or fails', async () => {
    authAsReauthenticated();
    prismaMock.homeCard.deleteMany.mockResolvedValueOnce({ count: 0 });
    expect((await post(`${BASE}/nope/delete`)).status).toBe(404);
    prismaMock.homeCard.deleteMany.mockRejectedValueOnce(new Error('down'));
    expect((await post(`${BASE}/c1/delete`)).status).toBe(500);
  });

  it('saves an order only when it names every card exactly once', async () => {
    authAsReauthenticated();
    prismaMock.homeCard.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    for (const ids of [['a'], ['a', 'a'], ['a', 'x']]) {
      expect((await post(`${BASE}/order`, { ids })).status).toBe(409);
    }
    expect(prismaMock.homeCard.update).not.toHaveBeenCalled();
    expect((await post(`${BASE}/order`, { ids: ['b', 'a'] })).status).toBe(200);
    expect(prismaMock.homeCard.update.mock.calls.map(([arg]: any) => arg)).toEqual([
      { where: { id: 'b' }, data: { position: 0 } },
      { where: { id: 'a' }, data: { position: 1 } },
    ]);
    expect((await post(`${BASE}/order`, {})).status).toBe(400);
  });
});

describe('home card images', () => {
  const originalUploadDir = process.env.UPLOAD_DIR;
  let dir = '';
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'home-card-'));
    process.env.UPLOAD_DIR = dir;
  });
  afterEach(async () => {
    if (originalUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = originalUploadDir;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('stores an admin image in its own folder and keeps members out of it', async () => {
    const png = await sharp({
      create: { width: 40, height: 40, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    authAsReauthenticated();
    const res = await asMod(request(app).post(`${BASE}/image`)).type('image/png').send(png);
    expect(res.status).toBe(201);
    expect(res.body.data.path).toMatch(/^\/uploads\/home\/.+\.webp$/);
    expect((await request(app).get(res.body.data.path)).status).toBe(200);

    const member = await request(app)
      .post('/api/v1/uploads/image?kind=home')
      .set(authHeader(loginAs()))
      .type('image/png')
      .send(png);
    expect(member.body.code).toBe('INVALID_UPLOAD_KIND');
  });
});
