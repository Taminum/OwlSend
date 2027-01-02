-- AlterTable
ALTER TABLE "transfers" ADD COLUMN     "client_transfer_id" TEXT,
ADD COLUMN     "self_send" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "saved_name" TEXT;

-- CreateIndex
CREATE INDEX "transfers_client_transfer_id_idx" ON "transfers"("client_transfer_id");
