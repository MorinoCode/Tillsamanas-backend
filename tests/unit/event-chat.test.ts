import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEventFindUnique = vi.fn();
const mockAttendeeFindUnique = vi.fn();
const mockBlockCount = vi.fn();
const mockBlockFindMany = vi.fn();
const mockChatFindMany = vi.fn();
const mockChatFindUnique = vi.fn();
const mockChatCreate = vi.fn();
const mockEmit = vi.fn();
const mockTo = vi.fn(() => ({ emit: mockEmit }));

vi.mock('../../src/db/prisma', () => ({
  prisma: {
    event: { findUnique: (...args: unknown[]) => mockEventFindUnique(...args) },
    eventAttendee: { findUnique: (...args: unknown[]) => mockAttendeeFindUnique(...args) },
    block: {
      count: (...args: unknown[]) => mockBlockCount(...args),
      findMany: (...args: unknown[]) => mockBlockFindMany(...args),
    },
    eventChatMessage: {
      findMany: (...args: unknown[]) => mockChatFindMany(...args),
      findUnique: (...args: unknown[]) => mockChatFindUnique(...args),
      create: (...args: unknown[]) => mockChatCreate(...args),
    },
  },
}));

vi.mock('../../src/modules/chat/chat.gateway', () => ({
  getSocketIO: () => ({ to: mockTo }),
}));

import { eventChatHandlers, isEventChatArchived } from '../../src/modules/events/events.chat';

function makeRes() {
  const res: any = { statusCode: 200, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

describe('event group chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBlockCount.mockResolvedValue(0);
    mockBlockFindMany.mockResolvedValue([]);
  });

  it('marks chat archived when cancelled or more than 24h past end', () => {
    const now = Date.UTC(2026, 5, 10, 12, 0, 0);
    expect(
      isEventChatArchived(
        {
          startsAt: new Date(now - 2 * 3600_000),
          endsAt: new Date(now + 3600_000),
          cancelledAt: null,
        },
        now
      )
    ).toBe(false);
    expect(
      isEventChatArchived(
        {
          startsAt: new Date(now + 3600_000),
          endsAt: null,
          cancelledAt: new Date(now - 1000),
        },
        now
      )
    ).toBe(true);
    expect(
      isEventChatArchived(
        {
          startsAt: new Date(now - 30 * 3600_000),
          endsAt: new Date(now - 25 * 3600_000),
          cancelledAt: null,
        },
        now
      )
    ).toBe(true);
  });

  it('forbids non-approved users from reading event chat', async () => {
    mockEventFindUnique.mockResolvedValue({
      id: 'ev-1',
      hostId: 'host-1',
      startsAt: new Date(Date.now() + 3600_000),
      endsAt: null,
      cancelledAt: null,
      hiddenAt: null,
    });
    mockAttendeeFindUnique.mockResolvedValue({ status: 'PENDING' });

    const res = makeRes();
    await eventChatHandlers.listEventChat(
      { user: { id: 'guest-1' }, params: { id: 'ev-1' }, query: {} } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('EVENT_CHAT_FORBIDDEN');
  });

  it('creates a message for an approved guest and broadcasts to the event room', async () => {
    const now = new Date();
    mockEventFindUnique.mockResolvedValue({
      id: 'ev-1',
      hostId: 'host-1',
      startsAt: new Date(now.getTime() + 3600_000),
      endsAt: null,
      cancelledAt: null,
      hiddenAt: null,
    });
    mockAttendeeFindUnique.mockResolvedValue({ status: 'APPROVED' });
    mockChatFindUnique.mockResolvedValue(null);
    mockChatCreate.mockResolvedValue({
      id: 'msg-1',
      eventId: 'ev-1',
      channel: 'CHAT',
      senderId: 'guest-1',
      editedAt: null,
      deletedAt: null,
      replyTo: null,
      text: 'We are by the metro exit!',
      clientMessageId: 'cid-1',
      hiddenAt: null,
      createdAt: now,
      sender: { name: 'Sara', avatarUrl: '/a.png', deletedAt: null },
    });

    const res = makeRes();
    await eventChatHandlers.sendEventChatMessage(
      {
        user: { id: 'guest-1' },
        params: { id: 'ev-1' },
        body: { text: 'We are by the metro exit!', clientMessageId: 'cid-1' },
      } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.data.text).toBe('We are by the metro exit!');
    expect(mockTo).toHaveBeenCalledWith('event_chat_ev-1');
    expect(mockEmit).toHaveBeenCalledWith(
      'event_chat_message',
      expect.objectContaining({ id: 'msg-1', senderName: 'Sara' })
    );
  });

  it('rejects sending to an archived event chat with 409', async () => {
    mockEventFindUnique.mockResolvedValue({
      id: 'ev-1',
      hostId: 'host-1',
      startsAt: new Date(Date.now() - 48 * 3600_000),
      endsAt: new Date(Date.now() - 44 * 3600_000),
      cancelledAt: null,
      hiddenAt: null,
    });
    const res = makeRes();
    await eventChatHandlers.sendEventChatMessage(
      { user: { id: 'host-1' }, params: { id: 'ev-1' }, body: { text: 'Late msg' } } as any,
      res,
      vi.fn()
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('EVENT_CHAT_ARCHIVED');
  });
});
