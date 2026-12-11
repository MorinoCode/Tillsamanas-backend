-- Optional host-provided cancellation reason, shown only on the event detail
-- and in the cancellation notification/mail.
ALTER TABLE "Event" ADD COLUMN "cancelledReason" TEXT;