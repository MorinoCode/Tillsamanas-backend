-- CreateEnum
CREATE TYPE "ReportTargetType" AS ENUM ('PROFILE', 'MESSAGE', 'EVENT');

-- CreateEnum
CREATE TYPE "ReportStatus" AS ENUM ('PENDING', 'REVIEWED', 'DISMISSED');

-- CreateEnum
CREATE TYPE "NotificationType" AS ENUM ('EVENT_UPDATED', 'EVENT_CANCELLED', 'INVITE_RECEIVED', 'INVITE_ACCEPTED');

-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "canHostOverride" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "deletedAt" TIMESTAMP(3),
ADD COLUMN     "emailNotifications" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "eventReminders" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "guidelinesAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "guidelinesVersion" TEXT,
ADD COLUMN     "locale" TEXT NOT NULL DEFAULT 'fa',
ALTER COLUMN "city" SET DEFAULT '',
ALTER COLUMN "latitude" DROP NOT NULL,
ALTER COLUMN "latitude" DROP DEFAULT,
ALTER COLUMN "longitude" DROP NOT NULL,
ALTER COLUMN "longitude" DROP DEFAULT;

-- Existing rows get a concrete updatedAt; the client owns the column afterwards.
ALTER TABLE "Event" ALTER COLUMN "updatedAt" DROP DEFAULT;

-- Location truth: map every known city name to its centre point, and make
-- anything outside the controlled list explicitly unknown (never Stockholm).
UPDATE "User" u
SET "city" = c.name, "latitude" = c.lat, "longitude" = c.lng
FROM (VALUES
  ('stockholm','Stockholm',59.3293,18.0686),
  ('göteborg','Göteborg',57.7089,11.9746),
  ('goteborg','Göteborg',57.7089,11.9746),
  ('malmö','Malmö',55.605,13.0038),
  ('malmo','Malmö',55.605,13.0038),
  ('uppsala','Uppsala',59.8586,17.6389),
  ('västerås','Västerås',59.6099,16.5448),
  ('vasteras','Västerås',59.6099,16.5448),
  ('örebro','Örebro',59.2741,15.2066),
  ('linköping','Linköping',58.4109,15.6216),
  ('helsingborg','Helsingborg',56.0465,12.6945),
  ('jönköping','Jönköping',57.7826,14.1618),
  ('norrköping','Norrköping',58.5877,16.1924),
  ('lund','Lund',55.7047,13.191),
  ('umeå','Umeå',63.8258,20.263),
  ('gävle','Gävle',60.6749,17.1413),
  ('borås','Borås',57.721,12.9401),
  ('södertälje','Södertälje',59.1955,17.6253),
  ('eskilstuna','Eskilstuna',59.3666,16.5077),
  ('halmstad','Halmstad',56.6745,12.8578),
  ('växjö','Växjö',56.879,14.8059),
  ('karlstad','Karlstad',59.3793,13.5036),
  ('sundsvall','Sundsvall',62.3908,17.3069),
  ('luleå','Luleå',65.5848,22.1547),
  ('trollhättan','Trollhättan',58.2837,12.2886),
  ('östersund','Östersund',63.1767,14.6357),
  ('borlänge','Borlänge',60.4858,15.4371),
  ('falun','Falun',60.6036,15.6257),
  ('kalmar','Kalmar',56.6634,16.3568),
  ('kristianstad','Kristianstad',56.0294,14.1567),
  ('skellefteå','Skellefteå',64.7507,20.9528),
  ('karlskrona','Karlskrona',56.1612,15.5869),
  ('visby','Visby',57.6348,18.2948)
) AS c(lower_name, name, lat, lng)
WHERE lower(trim(u."city")) = c.lower_name;

UPDATE "User" u
SET "city" = '', "latitude" = NULL, "longitude" = NULL
WHERE NOT EXISTS (
  SELECT 1 FROM (VALUES
    ('stockholm'),('göteborg'),('goteborg'),('malmö'),('malmo'),('uppsala'),
    ('västerås'),('vasteras'),('örebro'),('linköping'),('helsingborg'),
    ('jönköping'),('norrköping'),('lund'),('umeå'),('gävle'),('borås'),
    ('södertälje'),('eskilstuna'),('halmstad'),('växjö'),('karlstad'),
    ('sundsvall'),('luleå'),('trollhättan'),('östersund'),('borlänge'),
    ('falun'),('kalmar'),('kristianstad'),('skellefteå'),('karlskrona'),('visby')
  ) AS known(lower_name)
  WHERE lower(trim(u."city")) = known.lower_name
);

-- One pending invitation per pair, regardless of who sent it. Older duplicates
-- are declined first so the unique index can be created safely.
UPDATE "Invite" i
SET "status" = 'DECLINED'
WHERE i."id" IN (
  SELECT id FROM (
    SELECT "id", ROW_NUMBER() OVER (
      PARTITION BY LEAST("senderId", "recipientId"), GREATEST("senderId", "recipientId")
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
    FROM "Invite" WHERE "status" = 'PENDING'
  ) ranked WHERE ranked.rn > 1
);

CREATE UNIQUE INDEX "Invite_one_pending_per_pair"
ON "Invite" (LEAST("senderId", "recipientId"), GREATEST("senderId", "recipientId"))
WHERE "status" = 'PENDING';


-- CreateTable
CREATE TABLE "Block" (
    "id" TEXT NOT NULL,
    "blockerId" TEXT NOT NULL,
    "blockedId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Block_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Report" (
    "id" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "targetType" "ReportTargetType" NOT NULL,
    "targetId" TEXT NOT NULL,
    "targetUserId" TEXT,
    "reason" TEXT NOT NULL,
    "details" TEXT,
    "status" "ReportStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "Report_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" "NotificationType" NOT NULL,
    "data" TEXT NOT NULL,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailOutbox" (
    "id" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "EmailOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailSuppression" (
    "email" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailSuppression_pkey" PRIMARY KEY ("email")
);

-- CreateIndex
CREATE INDEX "Block_blockedId_idx" ON "Block"("blockedId");

-- CreateIndex
CREATE UNIQUE INDEX "Block_blockerId_blockedId_key" ON "Block"("blockerId", "blockedId");

-- CreateIndex
CREATE INDEX "Report_status_createdAt_idx" ON "Report"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Report_targetType_targetId_idx" ON "Report"("targetType", "targetId");

-- CreateIndex
CREATE INDEX "Report_reporterId_idx" ON "Report"("reporterId");

-- CreateIndex
CREATE INDEX "Notification_userId_readAt_createdAt_idx" ON "Notification"("userId", "readAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailOutbox_dedupeKey_key" ON "EmailOutbox"("dedupeKey");

-- CreateIndex
CREATE INDEX "EmailOutbox_status_nextAttemptAt_idx" ON "EmailOutbox"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "Event_cancelledAt_idx" ON "Event"("cancelledAt");

-- AddForeignKey
ALTER TABLE "Block" ADD CONSTRAINT "Block_blockerId_fkey" FOREIGN KEY ("blockerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Block" ADD CONSTRAINT "Block_blockedId_fkey" FOREIGN KEY ("blockedId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_reporterId_fkey" FOREIGN KEY ("reporterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Report" ADD CONSTRAINT "Report_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

