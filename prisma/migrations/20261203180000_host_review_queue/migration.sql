-- The hosting gate is "verified email OR manual review". This queue is the
-- member-facing request path; approval remains `User.canHostOverride`.
CREATE TYPE "HostReviewStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "HostReviewRequest" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "note" TEXT,
  "status" "HostReviewStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedAt" TIMESTAMP(3),
  "reviewedBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "HostReviewRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "HostReviewRequest_status_createdAt_idx"
  ON "HostReviewRequest"("status", "createdAt");
CREATE INDEX "HostReviewRequest_userId_createdAt_idx"
  ON "HostReviewRequest"("userId", "createdAt");

ALTER TABLE "HostReviewRequest"
  ADD CONSTRAINT "HostReviewRequest_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
