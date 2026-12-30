-- Partial composite index for discoverable Nearby members.
-- Excludes private, demo, and erased accounts so the index stays compact
-- and serves city-bucketed fair ranking (isVerified DESC, updatedAt DESC, id ASC)
-- without a full-table Haversine scan or heap sort.
CREATE INDEX IF NOT EXISTS "User_nearby_active_idx"
  ON "User" ("city", "isVerified" DESC, "updatedAt" DESC, "id" ASC)
  WHERE "isPrivateMode" = false
    AND "isDemo" = false
    AND "deletedAt" IS NULL;
