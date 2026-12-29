-- KPY-NEW-RFQ-C4-FIX-02 D01/D02: deadline provenance for newly submitted RFQs.
-- Additive-only migration. Existing rows remain NULL; do not infer or backfill timezone.
BEGIN;

ALTER TABLE "RFQ" ADD COLUMN "deadlineSource" TEXT;
ALTER TABLE "RFQ" ADD COLUMN "deadlineTimeZone" TEXT;
ALTER TABLE "RFQ" ADD COLUMN "deadlineLocalValue" TEXT;
ALTER TABLE "RFQ" ADD COLUMN "deadlineRecordedAt" TIMESTAMP(3);

COMMIT;
