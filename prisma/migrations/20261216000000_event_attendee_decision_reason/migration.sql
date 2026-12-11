-- The host can explain an approve/decline decision. This belongs to the
-- current attendance row; it is not an append-only history model.
ALTER TABLE "EventAttendee" ADD COLUMN "decisionReason" TEXT;
