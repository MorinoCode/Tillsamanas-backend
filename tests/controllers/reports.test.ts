import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { app, config } from './support/context';
import { prismaMock } from './support/prisma';
import { NOW, user, participant, event, message } from './support/fixtures';
import { authHeader, loginAs } from './support/http';
import { REPORT_REASONS } from '../../src/services/guidelines';

describe('reports', () => {
  const reason = REPORT_REASONS[0];

  it('rejects an invalid report body', async () => {
    const token = loginAs();
    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'NOPE' });
    expect(res.status).toBe(400);
  });

  it('rate limits the eleventh report in a day', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(10);
    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(res.status).toBe(429);
  });

  it('rejects self-reports and missing profiles', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    const self = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u1', reason });
    expect(self.status).toBe(400);

    prismaMock.user.findUnique.mockResolvedValue(null);
    const missing = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(missing.status).toBe(404);
  });

  it('stores a profile report snapshot and queues one alert', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2', email: 'u2@example.test' }));
    prismaMock.report.create.mockResolvedValue({ id: 'r1', status: 'PENDING', createdAt: NOW });
    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason, details: 'spam' });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ id: 'r1', status: 'PENDING' });
    expect(prismaMock.report.create.mock.calls[0][0].data.evidence.profile.email).toBe('u2@example.test');
    expect(prismaMock.emailOutbox.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: [expect.objectContaining({ kind: 'safety_report' })] })
    );
  });

  it('rejects a message the reporter cannot see or sent themselves', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.message.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'MESSAGE', targetId: 'm1', reason });
    expect(missing.status).toBe(404);

    prismaMock.message.findUnique.mockResolvedValueOnce(
      message({ conversation: { user1Id: 'u2', user2Id: 'u3', user1: participant(), user2: participant() } })
    );
    const outsider = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'MESSAGE', targetId: 'm1', reason });
    expect(outsider.status).toBe(404);

    prismaMock.message.findUnique.mockResolvedValueOnce(
      message({
        senderId: 'u1',
        conversation: { user1Id: 'u1', user2Id: 'u2', user1: participant(), user2: participant() },
      })
    );
    const own = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'MESSAGE', targetId: 'm1', reason });
    expect(own.status).toBe(400);
  });

  it('stores a message report with its conversation snapshot', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.message.findUnique.mockResolvedValue(
      message({
        senderId: 'u2',
        conversation: {
          id: 'c1',
          user1Id: 'u1',
          user2Id: 'u2',
          contextType: 'EVENT',
          contextTitle: 'Fika',
          user1: participant({ id: 'u1' }),
          user2: participant({ id: 'u2' }),
        },
      })
    );
    prismaMock.report.create.mockResolvedValue({ id: 'r2', status: 'PENDING', createdAt: NOW });
    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'MESSAGE', targetId: 'm1', reason });
    expect(res.status).toBe(201);
    expect(prismaMock.report.create.mock.calls[0][0].data.targetUserId).toBe('u2');
  });

  it('rejects unknown and own events and stores a valid event report', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValueOnce(null);
    const missing = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });
    expect(missing.status).toBe(404);

    prismaMock.event.findUnique.mockResolvedValueOnce(event({ hostId: 'u1' }));
    const own = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });
    expect(own.status).toBe(400);

    prismaMock.event.findUnique.mockResolvedValueOnce(event());
    prismaMock.report.create.mockResolvedValue({ id: 'r3', status: 'PENDING', createdAt: NOW });
    const ok = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });
    expect(ok.status).toBe(201);
  });

  it('stores a null event end time in the report snapshot', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValueOnce(event({ endsAt: null }));
    prismaMock.report.create.mockResolvedValue({ id: 'r-null-end', status: 'PENDING', createdAt: NOW });

    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });

    expect(res.status).toBe(201);
    expect(prismaMock.report.create.mock.calls[0][0].data.evidence.event.endsAt).toBeNull();
  });

  it('rejects a report that races account erasure and rolls back a failed alert queue', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2' }));
    const liveLock = { '?column?': 1, id: 'u1', deletedAt: null, password: 'hash:correct' };
    prismaMock.$queryRaw
      .mockResolvedValueOnce([liveLock])
      .mockResolvedValueOnce([{ id: 'u1', deletedAt: NOW }]);
    const deleted = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(deleted.status).toBe(401);
    expect(prismaMock.report.create).not.toHaveBeenCalled();
    expect(prismaMock.emailOutbox.createMany).not.toHaveBeenCalled();

    prismaMock.$queryRaw.mockResolvedValueOnce([liveLock]).mockResolvedValueOnce([]);
    const missing = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(missing.status).toBe(401);

    prismaMock.report.create.mockResolvedValue({ id: 'r1', status: 'PENDING', createdAt: NOW });
    prismaMock.emailOutbox.createMany.mockRejectedValueOnce(new Error('queue down'));
    const failed = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(failed.status).toBe(500);
  });

  it('still returns 201 when the alert queue is down or no recipient is configured', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.user.findUnique.mockResolvedValue(user({ id: 'u2' }));
    prismaMock.report.create.mockResolvedValue({ id: 'r1', status: 'PENDING', createdAt: NOW });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    prismaMock.emailOutbox.createMany.mockResolvedValueOnce({ count: 0 });
    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(res.status).toBe(201);
    consoleError.mockRestore();

    config.reportEmail = '';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const noRecipient = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'PROFILE', targetId: 'u2', reason });
    expect(noRecipient.status).toBe(201);
    warn.mockRestore();
  });

  it('does not store private event fields the reporter could not see', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u2', privateVenue: 'Secret', privateDetails: 'Door code' })
    );
    prismaMock.eventAttendee.findUnique.mockResolvedValue(null);
    prismaMock.report.create.mockResolvedValue({ id: 'r4', status: 'PENDING', createdAt: NOW });

    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });

    expect(res.status).toBe(201);
    const evidence = prismaMock.report.create.mock.calls[0][0].data.evidence.event;
    expect(evidence.privateVenue).toBeNull();
    expect(evidence.privateDetails).toBeNull();
    expect(evidence.privateVenueHistory).toEqual([]);
  });

  it('keeps private event fields for an approved attendee', async () => {
    const token = loginAs();
    prismaMock.report.count.mockResolvedValue(0);
    prismaMock.event.findUnique.mockResolvedValue(
      event({ hostId: 'u2', privateVenue: 'Secret', privateDetails: 'Door code' })
    );
    prismaMock.eventAttendee.findUnique.mockResolvedValue({ status: 'APPROVED' });
    prismaMock.report.create.mockResolvedValue({ id: 'r5', status: 'PENDING', createdAt: NOW });

    const res = await request(app)
      .post('/api/v1/reports')
      .set(authHeader(token))
      .send({ targetType: 'EVENT', targetId: 'e1', reason });

    expect(res.status).toBe(201);
    const evidence = prismaMock.report.create.mock.calls[0][0].data.evidence.event;
    expect(evidence.privateVenue).toBe('Secret');
    expect(evidence.privateDetails).toBe('Door code');
  });
});
