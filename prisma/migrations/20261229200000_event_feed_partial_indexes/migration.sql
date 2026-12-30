-- Partial composite indexes for keyset-paginated public & authenticated event feeds.
-- Every public/member feed query filters `WHERE "hiddenAt" IS NULL` and orders
-- by `("startsAt", "id")`. Including the tie-breaker `"id"` and excluding hidden
-- rows at the index level eliminates in-memory sorts and shrinks the index footprint.

CREATE INDEX IF NOT EXISTS "Event_feed_visible_starts_id_idx"
  ON "Event" ("startsAt" ASC, "id" ASC)
  WHERE "hiddenAt" IS NULL;

CREATE INDEX IF NOT EXISTS "Event_feed_visible_city_starts_id_idx"
  ON "Event" ("city", "startsAt" ASC, "id" ASC)
  WHERE "hiddenAt" IS NULL;

CREATE INDEX IF NOT EXISTS "Event_feed_visible_city_cat_starts_id_idx"
  ON "Event" ("city", "category", "startsAt" ASC, "id" ASC)
  WHERE "hiddenAt" IS NULL;
