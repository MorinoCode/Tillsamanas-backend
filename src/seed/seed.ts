import { prisma } from '../db/prisma';

/**
 * This script empties the database before it inserts anything. A single
 * `npm run db:seed` with a production DATABASE_URL in the environment would
 * delete every member, event, invite and message, so it refuses to run against
 * anything that is not the local development database unless the operator says
 * so explicitly.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
// `docker compose` reaches the database by service name, from inside the
// compose network — still a development database, never a deployed one.
const COMPOSE_HOSTS = new Set(['postgres', 'postgresql', 'db', 'database']);

function assertSafeToSeed(): void {
  if (process.env.ALLOW_DESTRUCTIVE_SEED === '1') {
    console.warn('⚠️  ALLOW_DESTRUCTIVE_SEED=1: wiping the configured database before seeding.');
    return;
  }

  let hostname = '';
  try {
    hostname = new URL(process.env.DATABASE_URL ?? '').hostname;
  } catch {
    hostname = '';
  }

  const isLocal =
    LOOPBACK_HOSTS.has(hostname) ||
    hostname.endsWith('.localhost') ||
    (COMPOSE_HOSTS.has(hostname) && process.env.NODE_ENV !== 'production');

  if (process.env.NODE_ENV === 'production' || !isLocal) {
    throw new Error(
      [
        `Refusing to seed: DATABASE_URL points at "${hostname || 'an unknown host'}"`,
        `(${process.env.NODE_ENV ?? 'NODE_ENV unset'}).`,
        'Seeding deletes every user, event, invite, chat and message first.',
        'Run it against the local development database, or set ALLOW_DESTRUCTIVE_SEED=1 if this database may be wiped.',
      ].join(' ')
    );
  }
}

/**
 * Everything below is sample content: invented people, gatherings, invites and
 * chat. It only runs when the operator asks for it, so a plain `npm run db:seed`
 * can never put a fabricated gathering in front of a real visitor, and can never
 * wipe a database by accident.
 */
const DEMO_ENABLED = process.env.SEED_DEMO_DATA === '1';

const STOCKHOLM_TZ = 'Europe/Stockholm';

/**
 * A Stockholm wall-clock time as the UTC instant it names. The seed used to
 * call setHours(), so running it in a UTC container (CI, Docker) stored 19:00Z
 * and the site rendered 20:00 — a demo event an hour off its own poster.
 */
function stockholmInstant(year: number, month: number, day: number, hour: number): Date {
  const guess = Date.UTC(year, month - 1, day, hour, 0, 0);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: STOCKHOLM_TZ,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(guess)).map((part) => [part.type, part.value])
  );
  const wallClock = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute),
    Number(parts.second)
  );
  return new Date(guess - (wallClock - guess));
}

/** A future instant relative to the run, so the demo calendar is never stale. */
function inDays(days: number, hour: number): Date {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: STOCKHOLM_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  const [year, month, day] = today.split('-').map(Number);
  const target = new Date(Date.UTC(year, month - 1, day + days));
  return stockholmInstant(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate(), hour);
}

async function main() {
  if (!DEMO_ENABLED) {
    console.log(
      'Seed skipped: this seed writes demo content only. Run SEED_DEMO_DATA=1 npm run db:seed to load it (it wipes the database first).'
    );
    return;
  }

  assertSafeToSeed();
  console.log('🌱 Starting Tillsamanas Sweden database seed (demo data)...');

  // 1. Clean existing records
  await prisma.message.deleteMany();
  await prisma.chatConversation.deleteMany();
  await prisma.invite.deleteMany();
  await prisma.eventAttendee.deleteMany();
  await prisma.event.deleteMany();
  await prisma.user.deleteMany();

  // 2. Seed Users
  const sam = await prisma.user.create({
    data: {
      id: 'current_user_me',
      email: 'sam@tillsamanas.se',
      phone: '+46700000001',
      name: 'Sam',
      age: 28,
      isVerified: true,
      isDemo: true,
      avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=600&q=80',
      photos: JSON.stringify(['https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=600&q=80']),
      city: 'Stockholm',
      latitude: 59.3293,
      longitude: 18.0686,
      languages: 'FA,SV,EN',
      bio: 'Living in Stockholm, love Persian poetry, indie music, and weekend fikas. Looking to meet genuine friends in Sweden.',
      interests: 'Coffee / Fika,Persian music,Poetry,Design,Nature',
      isHosting: false
    }
  });

  const keyvan = await prisma.user.create({
    data: {
      id: 'user_keyvan',
      phone: '+46700000002',
      name: 'Keyvan',
      age: 29,
      isVerified: true,
      isDemo: true,
      avatarUrl: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=600&q=80',
      photos: JSON.stringify([
        'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?auto=format&fit=crop&w=800&q=80',
        'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?auto=format&fit=crop&w=800&q=80'
      ]),
      city: 'Stockholm',
      latitude: 59.3325,
      longitude: 18.0649,
      languages: 'FA,EN,SV',
      bio: 'Software developer & tea enthusiast. Moved to Sweden 3 years ago. Always down for good conversations and live acoustic sets.',
      interests: 'Coffee,Persian music,Persian poetry,Books,Cinema',
      isHosting: false
    }
  });

  const parinaz = await prisma.user.create({
    data: {
      id: 'user_parinaz',
      phone: '+46700000003',
      name: 'Parinaz',
      age: 26,
      isVerified: true,
      isDemo: true,
      avatarUrl: 'https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=600&q=80',
      photos: JSON.stringify(['https://images.unsplash.com/photo-1517841905240-472988babdf9?auto=format&fit=crop&w=800&q=80']),
      city: 'Stockholm',
      latitude: 59.3400,
      longitude: 18.0500,
      languages: 'FA,SV,EN',
      bio: 'Architect working in Vasastan. Passionate about Persian food, gallery visits, and discovering cozy spots in Gamla Stan.',
      interests: 'Architecture,Persian food,Art galleries,Photography',
      isHosting: false
    }
  });

  const cherno = await prisma.user.create({
    data: {
      id: 'user_cherno',
      phone: '+46700000004',
      name: 'Cherno',
      age: 28,
      isVerified: true,
      isDemo: true,
      avatarUrl: 'https://images.unsplash.com/photo-1539571696357-5a69c17a67c6?auto=format&fit=crop&w=600&q=80',
      photos: JSON.stringify(['https://images.unsplash.com/photo-1539571696357-5a69c17a67c6?auto=format&fit=crop&w=800&q=80']),
      city: 'Göteborg',
      latitude: 57.7089,
      longitude: 11.9746,
      languages: 'FA,EN,SV',
      bio: 'DJ & music producer. Organizing Persian nightlife and electronic music sessions across Gothenburg and Stockholm.',
      interests: 'Concerts,Nightlife,Electronic Music,Travel',
      isHosting: true
    }
  });

  const banafsheh = await prisma.user.create({
    data: {
      id: 'user_banafsheh',
      phone: '+46700000005',
      name: 'Banafsheh',
      age: 27,
      isVerified: true,
      isDemo: true,
      avatarUrl: 'https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=600&q=80',
      photos: JSON.stringify(['https://images.unsplash.com/photo-1494790108377-be9c29b29330?auto=format&fit=crop&w=800&q=80']),
      city: 'Malmö',
      latitude: 55.6050,
      longitude: 13.0038,
      languages: 'FA,SV,EN',
      bio: 'Medical researcher at Lund University. Weekends are for vinyl hunting, Persian breakfast (Halim!), and seaside cycling.',
      interests: 'Coffee,Live music,Vinyl,Cycling,Cooking',
      isHosting: false
    }
  });

  // 3. Seed Events
  const eventMafia = await prisma.event.create({
    data: {
      id: 'event_mafia',
      isDemo: true,
      title: 'دورهمی مافیا | آشنایی با ایرانی‌های استکهلم',
      persianTitle: 'دورهمی و بازی مافیا با بچه‌های ایرانی سوئد',
      category: 'GAMES',
      // Future instants: the public feed only shows what can still be attended.
      startsAt: inDays(7, 19),
      endsAt: inDays(7, 22),
      city: 'Stockholm',
      venue: 'Södermalm Kulturhus',
      priceSEK: 0,
      isFree: true,
      hostId: sam.id,
      imageUrl: 'https://images.unsplash.com/photo-1511193311914-0346f16efe90?auto=format&fit=crop&w=800&q=80',
      spotsLeft: 5,
      description: 'یک عصر جمعه پرهیجان با بازی مافیا و سناریوهای حرفه‌ای در جمع صمیمی ایرانیان استکهلم. چای و شیرینی سنتی فراهم است!',
      attendees: {
        create: [
          { userId: sam.id },
          { userId: keyvan.id },
          { userId: parinaz.id }
        ]
      }
    }
  });

  const eventVessbroz = await prisma.event.create({
    data: {
      id: 'event_vessbroz',
      isDemo: true,
      title: 'VESSBROZ - Swedish Autumn Edition',
      persianTitle: 'کنسرت و پارتی الکترونیک برادران وسبروز',
      category: 'NIGHTLIFE',
      startsAt: inDays(14, 23),
      endsAt: inDays(15, 3),
      city: 'Stockholm',
      venue: 'Slaktkyrkan',
      priceSEK: 350,
      isFree: false,
      hostId: cherno.id,
      imageUrl: 'https://images.unsplash.com/photo-1470225620780-dba8ba36b745?auto=format&fit=crop&w=800&q=80',
      spotsLeft: 12,
      description: 'Exciting electronic night with Persian DJ duo VESSBROZ live in Stockholm. Expect deep bass and Persian hooks.',
      attendees: {
        create: [
          { userId: cherno.id }
        ]
      }
    }
  });

  const eventBarHopping = await prisma.event.create({
    data: {
      id: 'event_bar_hopping',
      isDemo: true,
      title: '🍸 Södermalm Bar Hopping & Mingel',
      persianTitle: 'بارگردی و شب‌نشینی در محله سودرمالم',
      category: 'NIGHTLIFE',
      startsAt: inDays(21, 21),
      endsAt: inDays(22, 0),
      city: 'Stockholm',
      venue: 'Medborgarplatsen',
      priceSEK: 0,
      isFree: true,
      hostId: keyvan.id,
      imageUrl: 'https://images.unsplash.com/photo-1514933651103-005eec06c04b?auto=format&fit=crop&w=800&q=80',
      spotsLeft: 5,
      description: 'Let\'s explore the best craft bars in Södermalm together. Relaxed atmosphere and friendly Iranians meeting in real life.',
      attendees: {
        create: [
          { userId: keyvan.id },
          { userId: sam.id }
        ]
      }
    }
  });

  // 4. Seed Invites & Unlocked Conversation
  const inviteCherno = await prisma.invite.create({
    data: {
      id: 'inv_1',
      type: 'EVENT',
      senderId: cherno.id,
      recipientId: sam.id,
      eventId: eventVessbroz.id,
      status: 'PENDING'
    }
  });

  const inviteParinaz = await prisma.invite.create({
    data: {
      id: 'inv_2',
      type: 'PLAN',
      senderId: parinaz.id,
      recipientId: sam.id,
      planType: 'Coffee',
      planWhen: 'Next week',
      planLocation: 'Södermalm, Stockholm',
      planNote: 'Hej Sam! Saw you like Persian poetry, let\'s grab a fika next week!',
      status: 'ACCEPTED'
    }
  });

  // Since inviteParinaz is ACCEPTED, create its unlocked ChatConversation
  const conversation = await prisma.chatConversation.create({
    data: {
      id: 'chat_parinaz',
      user1Id: parinaz.id,
      user2Id: sam.id,
      pairKey: [parinaz.id, sam.id].sort().join(':'),
      inviteId: inviteParinaz.id,
      contextType: 'PLAN',
      contextTitle: '☕ Coffee, next week · Södermalm, Stockholm',
      messages: {
        create: [
          {
            senderId: parinaz.id,
            text: 'سلام سام! دعوت فیکا رو قبول کردم. دوشنبه یا سه‌شنبه عصر کافه روبه‌روی اودنپلان چطوره؟',
            isRead: true
          },
          {
            senderId: sam.id,
            text: 'سلام پریناز! عالیه، سه‌شنبه ساعت ۵ خیلی خوبه. مشتاقم ببینمت!',
            isRead: true
          }
        ]
      }
    }
  });

  console.log('✅ Tillsamanas database seeded successfully with Users, Events, Invites and Unlocked Chats!');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

