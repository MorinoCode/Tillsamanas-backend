-- Revocable personal calendar feed capability tokens: incrementing this
-- version on password reset/change, email change or logout-all immediately
-- invalidates any previously issued `my-calendar.ics` URL.

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "calendarTokenVersion" INTEGER NOT NULL DEFAULT 1;
