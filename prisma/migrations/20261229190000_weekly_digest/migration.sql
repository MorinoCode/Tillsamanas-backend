-- Opt-in weekly email with the coming events in the member's city.
ALTER TABLE "User" ADD COLUMN "weeklyDigest" BOOLEAN NOT NULL DEFAULT false;
