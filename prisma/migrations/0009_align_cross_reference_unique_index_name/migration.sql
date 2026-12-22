-- DEP-01: align the unique-index name with the unchanged Prisma Schema.
-- Preserve the original 0001-0008 SQL and checksums.
-- KPY-OPS-04A: made idempotent. Production already carries the final index name
-- (created by an earlier out-of-band change) while this migration was never recorded,
-- so the rename must only run when the OLD index name still exists.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public' AND indexname = 'PartNumberCrossReference_sourcePartNumberId_targetPartNumberId_'
  ) THEN
    EXECUTE 'ALTER INDEX public."PartNumberCrossReference_sourcePartNumberId_targetPartNumberId_" RENAME TO "PartNumberCrossReference_sourcePartNumberId_targetPartNumbe_key"';
  END IF;
END $$;
COMMIT;
