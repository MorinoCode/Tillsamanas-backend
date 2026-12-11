-- Seeded members are fixtures, not neighbours. Discovery must never present
-- them as real people; events already carry the explicit `isDemo` flag, and
-- profiles now use the same boundary.

ALTER TABLE "User" ADD COLUMN "isDemo" BOOLEAN NOT NULL DEFAULT false;

-- The seed uses stable ids, so this is deterministic on an existing demo DB.
UPDATE "User"
SET "isDemo" = true
WHERE "id" IN ('current_user_me', 'user_keyvan', 'user_parinaz', 'user_cherno', 'user_banafsheh');
