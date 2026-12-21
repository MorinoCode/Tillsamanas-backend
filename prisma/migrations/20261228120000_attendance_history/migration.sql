-- Phase 2a: append-only join and cancellation facts for host decision context.

CREATE TYPE "AttendanceKind" AS ENUM ('JOINED', 'CANCELLED');
CREATE TYPE "AttendanceActor" AS ENUM ('MEMBER', 'HOST', 'SYSTEM');

CREATE TABLE "AttendanceRecord" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "AttendanceKind" NOT NULL,
    "actor" "AttendanceActor" NOT NULL,
    "leadMinutes" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceRecord_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AttendanceRecord_userId_createdAt_idx" ON "AttendanceRecord"("userId", "createdAt");
CREATE INDEX "AttendanceRecord_eventId_userId_idx" ON "AttendanceRecord"("eventId", "userId");

ALTER TABLE "AttendanceRecord"
    ADD CONSTRAINT "AttendanceRecord_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "AttendanceRecord"
    ADD CONSTRAINT "AttendanceRecord_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- No route updates or deletes these rows. The trigger makes that structural:
-- even the migration owner cannot rewrite history by accident. A DELETE is
-- allowed only when its Event or User row is already gone: that is the
-- ON DELETE CASCADE of a hard purge (test cleanup), never a history rewrite.
CREATE FUNCTION "AttendanceRecord_append_only"() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE'
       AND (
         NOT EXISTS (SELECT 1 FROM "Event" WHERE "id" = OLD."eventId")
         OR NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = OLD."userId")
       ) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'AttendanceRecord is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AttendanceRecord_no_update_delete"
    BEFORE UPDATE OR DELETE ON "AttendanceRecord"
    FOR EACH ROW EXECUTE FUNCTION "AttendanceRecord_append_only"();
