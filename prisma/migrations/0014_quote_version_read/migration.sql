-- C3b READ candidate: independently reviewed migration; resubmission remains disabled.
-- Production application requires separate authorization and historical data preflight.
-- Single transaction: establish all new protections BEFORE dropping the old 2-column unique.
BEGIN;

ALTER TABLE "Quote" ADD COLUMN "versionNo" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "Quote" ADD COLUMN "previousQuoteId" INTEGER;
ALTER TABLE "Quote" ADD COLUMN "resubmissionRequestId" TEXT;
ALTER TABLE "Quote" ADD COLUMN "resubmissionRequestHash" TEXT;
ALTER TABLE "Quote" ADD COLUMN "resubmittedByUserId" INTEGER;

ALTER TABLE "Quote" ADD CONSTRAINT "Quote_versionNo_positive_chk"
  CHECK ("versionNo" > 0);
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_version_chain_meta_chk"
  CHECK (("versionNo" = 1 AND "previousQuoteId" IS NULL AND "resubmissionRequestId" IS NULL
          AND "resubmissionRequestHash" IS NULL AND "resubmittedByUserId" IS NULL)
      OR ("versionNo" > 1 AND "previousQuoteId" IS NOT NULL AND "resubmissionRequestId" IS NOT NULL
          AND "resubmissionRequestHash" IS NOT NULL AND "resubmittedByUserId" IS NOT NULL));

ALTER TABLE "Quote" ADD CONSTRAINT "Quote_rfqId_supplierId_versionNo_key"
  UNIQUE ("rfqId", "supplierId", "versionNo");
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_rfqId_supplierId_id_key"
  UNIQUE ("rfqId", "supplierId", "id");
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_previousQuoteId_key"
  UNIQUE ("previousQuoteId");
-- Prisma 5.22 requires a unique tuple on the defining side for a 1-to-1 compound self-relation.
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_previousQuoteId_rfqId_supplierId_key"
  UNIQUE ("previousQuoteId", "rfqId", "supplierId");
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_supplierId_resubmissionRequestId_key"
  UNIQUE ("supplierId", "resubmissionRequestId");

-- Composite FK: previous must belong to the same RFQ and the same supplier enterprise.
ALTER TABLE "Quote" ADD CONSTRAINT "Quote_previousQuoteId_rfqId_supplierId_fkey"
  FOREIGN KEY ("previousQuoteId", "rfqId", "supplierId")
  REFERENCES "Quote"("id", "rfqId", "supplierId")
  ON DELETE RESTRICT ON UPDATE RESTRICT;

-- SQL-only partial unique indexes (not representable in Prisma schema).
CREATE UNIQUE INDEX "Quote_one_nonwithdrawn_per_rfq_supplier_idx"
  ON "Quote"("rfqId", "supplierId") WHERE "status" <> 'WITHDRAWN';
CREATE UNIQUE INDEX "Quote_one_accepted_per_rfq_idx"
  ON "Quote"("rfqId") WHERE "status" = 'ACCEPTED';

-- Minimal chain guard: gap, previous status, latest-only, history immutability.
CREATE OR REPLACE FUNCTION c3b_precheck_quote_chain_guard() RETURNS trigger AS $$
DECLARE prev "Quote"%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."versionNo" = 1 AND EXISTS (
      SELECT 1 FROM "Quote" WHERE "rfqId" = NEW."rfqId" AND "supplierId" = NEW."supplierId"
    ) THEN
      RAISE EXCEPTION 'C3B_V1_DUPLICATE' USING ERRCODE = '23514', CONSTRAINT = 'C3B_V1_DUPLICATE';
    END IF;
    IF NEW."versionNo" > 1 THEN
      SELECT * INTO prev FROM "Quote" WHERE "id" = NEW."previousQuoteId" FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'C3B_PREV_MISSING' USING ERRCODE = '23503', CONSTRAINT = 'C3B_PREV_MISSING'; END IF;
      IF prev."status" <> 'WITHDRAWN' THEN RAISE EXCEPTION 'C3B_PREV_NOT_WITHDRAWN' USING ERRCODE = '23514', CONSTRAINT = 'C3B_PREV_NOT_WITHDRAWN'; END IF;
      IF prev."versionNo" <> NEW."versionNo" - 1 THEN RAISE EXCEPTION 'C3B_VERSION_GAP' USING ERRCODE = '23514', CONSTRAINT = 'C3B_VERSION_GAP'; END IF;
      IF prev."rfqId" <> NEW."rfqId" OR prev."supplierId" <> NEW."supplierId" THEN
        RAISE EXCEPTION 'C3B_PREV_OWNER_MISMATCH' USING ERRCODE = '23503', CONSTRAINT = 'C3B_PREV_OWNER_MISMATCH';
      END IF;
      IF prev."businessAuthenticity" <> 'REAL' THEN RAISE EXCEPTION 'C3B_PREV_NOT_REAL' USING ERRCODE = '23514', CONSTRAINT = 'C3B_PREV_NOT_REAL'; END IF;
      IF EXISTS (SELECT 1 FROM "Quote" WHERE "rfqId" = NEW."rfqId" AND "supplierId" = NEW."supplierId"
                 AND "versionNo" >= NEW."versionNo") THEN
        RAISE EXCEPTION 'C3B_NOT_LATEST' USING ERRCODE = '23514', CONSTRAINT = 'C3B_NOT_LATEST';
      END IF;
    END IF;
  ELSE
    IF OLD."status" <> 'PENDING' OR OLD."versionNo" < (
      SELECT COALESCE(MAX("versionNo"), 1) FROM "Quote" WHERE "rfqId" = OLD."rfqId" AND "supplierId" = OLD."supplierId"
    ) THEN
      RAISE EXCEPTION 'C3B_HISTORY_IMMUTABLE' USING ERRCODE = '23514', CONSTRAINT = 'C3B_HISTORY_IMMUTABLE';
    END IF;
    IF NEW."versionNo" <> OLD."versionNo" OR NEW."previousQuoteId" IS DISTINCT FROM OLD."previousQuoteId"
       OR NEW."rfqId" <> OLD."rfqId" OR NEW."supplierId" <> OLD."supplierId" THEN
      RAISE EXCEPTION 'C3B_VERSION_IMMUTABLE' USING ERRCODE = '23514', CONSTRAINT = 'C3B_VERSION_IMMUTABLE';
    END IF;
    IF EXISTS (SELECT 1 FROM "Quote" WHERE "previousQuoteId" = OLD."id" AND "id" <> OLD."id") THEN
      RAISE EXCEPTION 'C3B_HAS_SUCCESSOR' USING ERRCODE = '23514', CONSTRAINT = 'C3B_HAS_SUCCESSOR';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "C3B_QUOTE_CHAIN_GUARD" BEFORE INSERT OR UPDATE ON "Quote"
  FOR EACH ROW EXECUTE FUNCTION c3b_precheck_quote_chain_guard();

-- Only after every new protection exists: retire the old 2-column unique in the same transaction.
ALTER TABLE "Quote" DROP CONSTRAINT "Quote_rfqId_supplierId_key";

COMMIT;
