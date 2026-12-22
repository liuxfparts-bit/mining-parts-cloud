-- KPY-OPS-04A 统一业务数据契约 V1.1 增量迁移
-- 只加列、加约束、封存原值；不删除、不批量改写任何业务字段。
-- 旧版本应用不读取新增列，迁移后仍可运行。
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TYPE public."SupplyNature" AS ENUM ('ORIGINAL', 'AFTERMARKET', 'UNCONFIRMED');
CREATE TYPE public."ProductCondition" AS ENUM ('NEW', 'USED', 'REFURBISHED', 'REMANUFACTURED', 'UNCONFIRMED');
CREATE TYPE public."NumberOwnerType" AS ENUM ('OEM', 'NON_OEM', 'UNCONFIRMED');

ALTER TABLE public."PartNumber"
  ADD COLUMN "numberOwnerType" public."NumberOwnerType" NOT NULL DEFAULT 'UNCONFIRMED';

ALTER TABLE public."Product"
  ADD COLUMN "contractVersion" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "supplyNature" public."SupplyNature",
  ADD COLUMN "productCondition" public."ProductCondition",
  ADD COLUMN "supplierPartNumber" TEXT,
  ADD COLUMN "declaredOemNumber" TEXT,
  ADD COLUMN "oemReferencePartNumberId" INTEGER
    REFERENCES public."PartNumber"(id) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "sourceEvidence" JSONB,
  ADD COLUMN "sourceVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "sourceVerifiedById" INTEGER,
  ADD COLUMN "legacyProductType" TEXT,
  ADD COLUMN "legacyOemNumber" TEXT,
  ADD COLUMN "legacyPublicExempt" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "duplicateOfProductId" INTEGER;

-- 封存原值（只写新列，不动旧列）
UPDATE public."Product" SET
  "legacyProductType" = "productType",
  "legacyOemNumber" = "oemNumber";

-- 过渡豁免：仅迁移当时已经公开（PUBLISHED + VERIFIED）的历史记录
UPDATE public."Product"
  SET "legacyPublicExempt" = true
  WHERE "contractVersion" = 1
    AND "status" = 'PUBLISHED'
    AND "verificationStatus" = 'VERIFIED';

-- 历史重复标记：同一供应商 + 同一件号下的多余行指向组内最早的一行（不删除、不合并）
UPDATE public."Product" p
  SET "duplicateOfProductId" = d."keepId"
  FROM (
    SELECT "id" AS "rowId",
           MIN("id") OVER (PARTITION BY "supplierId", "partNumberId") AS "keepId"
    FROM public."Product"
  ) d
  WHERE d."rowId" = p."id" AND d."keepId" <> p."id";

CREATE INDEX "Product_contractVersion_idx" ON public."Product"("contractVersion");

-- 解决旧唯一索引与四维判重的冲突：
-- 旧索引 (partNumberId, supplierId, oemNumber) 对空 OEM 件号不生效，无法表达四维判重，
-- 且会因 OEM 件号文本相同而误拦不同性质的产品。改为由四维唯一索引约束新契约产品，
-- 历史重复记录（contractVersion = 1）不在新索引范围内，保持不变。
-- 0001 以唯一索引形式创建；IF EXISTS 兼容约束 / 索引两种形态及已不存在的库。
ALTER TABLE public."Product"
  DROP CONSTRAINT IF EXISTS "Product_partNumberId_supplierId_oemNumber_key";
DROP INDEX IF EXISTS public."Product_partNumberId_supplierId_oemNumber_key";

CREATE UNIQUE INDEX "Product_contract_dedup_key"
  ON public."Product"("supplierId", "partNumberId", "supplyNature", "productCondition")
  WHERE "contractVersion" = 2;

ALTER TABLE public."Product"
  ADD CONSTRAINT "Product_contract_v2_fields_check"
  CHECK (
    "contractVersion" <> 2
    OR (
      "supplyNature" IS NOT NULL
      AND "productCondition" IS NOT NULL
      AND "productCondition" <> 'UNCONFIRMED'
    )
  );

COMMIT;
