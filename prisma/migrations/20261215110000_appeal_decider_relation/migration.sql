-- AlterTable
ALTER TABLE "ModerationAppeal"
  ADD CONSTRAINT "ModerationAppeal_decidedBy_fkey"
  FOREIGN KEY ("decidedBy") REFERENCES "Moderator"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- CreateIndex
CREATE INDEX "ModerationAppeal_decidedBy_idx" ON "ModerationAppeal"("decidedBy");
