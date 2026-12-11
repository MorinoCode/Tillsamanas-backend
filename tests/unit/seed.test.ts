import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/db/prisma', async () => ({
  prisma: (await import('../services/support/db')).serviceDb,
}));

import { resetServiceDb, serviceDb } from '../services/support/db';

const ORIGINAL_ENV = {
  SEED_DEMO_DATA: process.env.SEED_DEMO_DATA,
  ALLOW_DESTRUCTIVE_SEED: process.env.ALLOW_DESTRUCTIVE_SEED,
  DATABASE_URL: process.env.DATABASE_URL,
  NODE_ENV: process.env.NODE_ENV,
};

function restoreEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function configureSeedData(): void {
  for (const name of [
    'message',
    'chatConversation',
    'invite',
    'eventAttendee',
    'event',
    'user',
  ]) {
    serviceDb[name].deleteMany.mockResolvedValue({ count: 0 });
  }
  serviceDb.user.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  serviceDb.event.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  serviceDb.invite.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  serviceDb.chatConversation.create.mockImplementation(async ({ data }: any) => ({ ...data }));
  serviceDb.$disconnect.mockResolvedValue(undefined);
}

async function loadSeed(): Promise<void> {
  vi.resetModules();
  await import('../../src/seed/seed');
}

async function waitForDisconnect(): Promise<void> {
  await vi.waitFor(() => expect(serviceDb.$disconnect).toHaveBeenCalled());
}

beforeEach(() => {
  resetServiceDb();
  configureSeedData();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  restoreEnv();
  vi.restoreAllMocks();
});

describe('demo seed', () => {
  it('does nothing unless demo data is explicitly requested', async () => {
    delete process.env.SEED_DEMO_DATA;
    await loadSeed();
    await waitForDisconnect();

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining('Seed skipped: this seed writes demo content only')
    );
    expect(serviceDb.user.deleteMany).not.toHaveBeenCalled();
    expect(serviceDb.user.create).not.toHaveBeenCalled();
  });

  it('refuses a remote database in production without the destructive opt-in', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.env.SEED_DEMO_DATA = '1';
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = 'postgresql://user:pass@db.example.com:5432/app';
    delete process.env.ALLOW_DESTRUCTIVE_SEED;

    await loadSeed();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Refusing to seed: DATABASE_URL points at "db.example.com"'),
      })
    );
    expect(serviceDb.user.deleteMany).not.toHaveBeenCalled();
    await waitForDisconnect();
  });

  it('treats an unparseable database URL as unsafe', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.env.SEED_DEMO_DATA = '1';
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'not a url';
    delete process.env.ALLOW_DESTRUCTIVE_SEED;

    await loadSeed();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('an unknown host'),
      })
    );
    await waitForDisconnect();
  });

  it('seeds the full demo graph against a local compose database', async () => {
    process.env.SEED_DEMO_DATA = '1';
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://user:pass@postgres:5432/app';
    delete process.env.ALLOW_DESTRUCTIVE_SEED;

    await loadSeed();
    await vi.waitFor(() =>
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('seeded successfully with Users, Events, Invites and Unlocked Chats')
      )
    );
    await waitForDisconnect();

    expect(serviceDb.user.deleteMany).toHaveBeenCalledTimes(1);
    expect(serviceDb.event.deleteMany).toHaveBeenCalledTimes(1);
    expect(serviceDb.invite.deleteMany).toHaveBeenCalledTimes(1);
    expect(serviceDb.chatConversation.deleteMany).toHaveBeenCalledTimes(1);
    expect(serviceDb.message.deleteMany).toHaveBeenCalledTimes(1);

    const deletionOrder = [
      'message',
      'chatConversation',
      'invite',
      'eventAttendee',
      'event',
      'user',
    ].map((name) => serviceDb[name].deleteMany.mock.invocationCallOrder[0]);
    expect(deletionOrder).toEqual([...deletionOrder].sort((a, b) => a - b));

    const users = serviceDb.user.create.mock.calls.map(([args]: any[]) => args.data);
    expect(users.map((user: any) => user.id)).toEqual([
      'current_user_me',
      'user_keyvan',
      'user_parinaz',
      'user_cherno',
      'user_banafsheh',
    ]);
    expect(users[0]).toMatchObject({
      email: 'sam@tillsamanas.se',
      city: 'Stockholm',
      isDemo: true,
    });

    const events = serviceDb.event.create.mock.calls.map(([args]: any[]) => args.data);
    expect(events.map((event: any) => event.id)).toEqual([
      'event_mafia',
      'event_vessbroz',
      'event_bar_hopping',
    ]);
    for (const event of events) {
      expect(event.startsAt).toBeInstanceOf(Date);
      expect(event.endsAt).toBeInstanceOf(Date);
      expect(event.startsAt.getTime()).toBeGreaterThan(Date.now());
      expect(event.hostId).toBeTruthy();
    }
    expect(events[0].attendees.create).toHaveLength(3);
    expect(events[2].attendees.create).toEqual([
      { userId: 'user_keyvan' },
      { userId: 'current_user_me' },
    ]);

    const invites = serviceDb.invite.create.mock.calls.map(([args]: any[]) => args.data);
    expect(invites.map((invite: any) => invite.id)).toEqual(['inv_1', 'inv_2']);
    expect(invites[1]).toMatchObject({ status: 'ACCEPTED', planType: 'Coffee' });

    const conversation = serviceDb.chatConversation.create.mock.calls[0][0].data;
    expect(conversation).toMatchObject({
      id: 'chat_parinaz',
      pairKey: 'current_user_me:user_parinaz',
      inviteId: 'inv_2',
    });
    expect(conversation.messages.create).toHaveLength(2);
  });

  it('honours the explicit opt-in for a non-local database', async () => {
    process.env.SEED_DEMO_DATA = '1';
    process.env.ALLOW_DESTRUCTIVE_SEED = '1';
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = 'postgresql://user:pass@db.example.com:5432/app';

    await loadSeed();
    await vi.waitFor(() =>
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining('seeded successfully with Users, Events, Invites and Unlocked Chats')
      )
    );
    await waitForDisconnect();

    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('ALLOW_DESTRUCTIVE_SEED=1')
    );
    expect(serviceDb.user.create).toHaveBeenCalledTimes(5);
  });

  it('names an unset database URL and NODE_ENV in the refusal', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.env.SEED_DEMO_DATA = '1';
    delete process.env.DATABASE_URL;
    delete process.env.NODE_ENV;
    delete process.env.ALLOW_DESTRUCTIVE_SEED;

    await loadSeed();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(/an unknown host[\s\S]*NODE_ENV unset/),
      })
    );
    expect(serviceDb.user.deleteMany).not.toHaveBeenCalled();
    await waitForDisconnect();
  });

  it('exits 1 and disconnects when seeding fails midway', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    process.env.SEED_DEMO_DATA = '1';
    process.env.NODE_ENV = 'test';
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/app';
    serviceDb.event.create.mockRejectedValue(new Error('insert failed'));

    await loadSeed();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'insert failed' })
    );
    expect(serviceDb.user.create).toHaveBeenCalledTimes(5);
    await waitForDisconnect();
  });
});
