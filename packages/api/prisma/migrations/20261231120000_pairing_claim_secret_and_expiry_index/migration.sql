-- AlterTable
ALTER TABLE "pairing_requests" ADD COLUMN "claim_secret_hash" TEXT;

-- CreateIndex
CREATE INDEX "pairing_requests_expires_at_idx" ON "pairing_requests"("expires_at");
