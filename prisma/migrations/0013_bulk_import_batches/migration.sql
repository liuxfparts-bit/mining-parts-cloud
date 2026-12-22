-- R04 / WP2 + WP3: controlled bulk preview batches and unmatched product rows.
CREATE TABLE IF NOT EXISTS "BulkImportBatch" (
  "id" SERIAL NOT NULL,
  "token" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "actorId" INTEGER NOT NULL,
  "scopeId" INTEGER,
  "summary" JSONB NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PREVIEWED',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "confirmedAt" TIMESTAMP(3),
  CONSTRAINT "BulkImportBatch_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "BulkImportBatch_token_key" ON "BulkImportBatch"("token");
CREATE INDEX IF NOT EXISTS "BulkImportBatch_kind_actor_created_idx" ON "BulkImportBatch"("kind","actorId","createdAt");

CREATE TABLE IF NOT EXISTS "ProductImportRaw" (
  "id" SERIAL NOT NULL,
  "supplierId" INTEGER NOT NULL,
  "rawPartNumber" TEXT NOT NULL,
  "rowData" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING_MATCH',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductImportRaw_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "ProductImportRaw_supplier_status_idx" ON "ProductImportRaw"("supplierId","status");
