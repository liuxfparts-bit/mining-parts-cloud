-- R04 / D05: explicit quotation validity. Historical NULL means unknown and is never backfilled.
ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "validUntil" TIMESTAMP(3);

COMMENT ON COLUMN "Quote"."validUntil" IS 'R04: quotation validity; NULL means unknown for historical quotes';
