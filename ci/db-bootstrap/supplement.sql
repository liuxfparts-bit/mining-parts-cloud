CREATE TYPE "RelationApplicationStatus" AS ENUM ('PENDING', 'NEEDS_INFO', 'APPROVED', 'REJECTED', 'WITHDRAWN');

CREATE TYPE "InterchangeabilityLevel" AS ENUM ('NONE', 'CONDITIONAL', 'DIRECT');

ALTER TABLE "PartNumberCrossReference" ADD COLUMN     "interchangeability" "InterchangeabilityLevel" NOT NULL DEFAULT 'NONE';

CREATE TABLE "PartNumberFitmentApplication" (
    "id" SERIAL NOT NULL,
    "partNumberId" INTEGER NOT NULL,
    "supplierId" INTEGER NOT NULL,
    "submittedById" INTEGER NOT NULL,
    "equipmentModelId" INTEGER,
    "equipmentRequestId" INTEGER,
    "equipmentNameSnapshot" TEXT,
    "evidenceStatus" "ModelEvidenceStatus" NOT NULL DEFAULT 'NOT_EXPLICIT',
    "evidenceSummary" TEXT,
    "sourceReference" TEXT,
    "evidenceFiles" JSONB,
    "applicableConditions" TEXT,
    "status" "RelationApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "reviewReason" TEXT,
    "reviewedById" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "resubmissionCount" INTEGER NOT NULL DEFAULT 0,
    "reviewHistory" JSONB,
    "canonicalFitmentId" INTEGER,
    "supersedesApplicationId" INTEGER,
    "revisionNumber" INTEGER NOT NULL DEFAULT 1,
    "relationKey" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,

    CONSTRAINT "PartNumberFitmentApplication_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PartNumberCrossReferenceApplication" (
    "id" SERIAL NOT NULL,
    "sourcePartNumberId" INTEGER NOT NULL,
    "targetPartNumberId" INTEGER NOT NULL,
    "relationType" "PartNumberCrossReferenceType" NOT NULL,
    "supplierId" INTEGER NOT NULL,
    "submittedById" INTEGER NOT NULL,
    "confidence" "DataConfidence" NOT NULL DEFAULT 'MEDIUM',
    "evidenceSummary" TEXT,
    "sourceReference" TEXT,
    "evidenceFiles" JSONB,
    "applicableConditions" TEXT,
    "requestedInterchangeability" "InterchangeabilityLevel" NOT NULL DEFAULT 'NONE',
    "status" "RelationApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "reviewReason" TEXT,
    "reviewedById" INTEGER,
    "reviewedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "resubmissionCount" INTEGER NOT NULL DEFAULT 0,
    "reviewHistory" JSONB,
    "canonicalCrossReferenceId" INTEGER,
    "supersedesApplicationId" INTEGER,
    "revisionNumber" INTEGER NOT NULL DEFAULT 1,
    "relationKey" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,

    CONSTRAINT "PartNumberCrossReferenceApplication_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "s1_fact_version" (
    "id" SERIAL NOT NULL,
    "factId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "subjectType" TEXT NOT NULL DEFAULT 'PART_NUMBER',
    "subjectRef" TEXT NOT NULL,
    "brandId" INTEGER,
    "factType" TEXT NOT NULL,
    "valueJson" JSONB NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'UNKNOWN',
    "evidenceRefs" JSONB NOT NULL,
    "autoCheckStatus" TEXT NOT NULL DEFAULT 'NOT_APPLICABLE',
    "batchConfirmStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "exceptionReviewStatus" TEXT NOT NULL DEFAULT 'NOT_REQUIRED',
    "factVerificationStatus" TEXT NOT NULL DEFAULT 'UNVERIFIED',
    "publicEligibilityStatus" TEXT NOT NULL DEFAULT 'NOT_ELIGIBLE',
    "actor" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "active" BOOLEAN NOT NULL DEFAULT true,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "supersededByVersion" INTEGER,
    "dependenciesJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "s1_fact_version_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "s1_public_projection" (
    "id" SERIAL NOT NULL,
    "scene" TEXT NOT NULL,
    "entityType" TEXT NOT NULL DEFAULT 'PART_NUMBER',
    "entityId" INTEGER NOT NULL,
    "revision" INTEGER NOT NULL,
    "fieldsJson" JSONB NOT NULL,
    "dependenciesJson" JSONB NOT NULL,
    "sourceFingerprint" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "invalidatedReason" TEXT,
    "invalidatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "s1_public_projection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "s1_task" (
    "id" SERIAL NOT NULL,
    "operationId" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "intent" TEXT NOT NULL,
    "mode" TEXT NOT NULL DEFAULT 'APPLY',
    "inputHash" TEXT NOT NULL,
    "policyVersion" TEXT NOT NULL,
    "previewDigest" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RECEIVED',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "authorizedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "s1_task_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "s1_task_row" (
    "id" SERIAL NOT NULL,
    "taskId" INTEGER NOT NULL,
    "rowId" TEXT NOT NULL,
    "groupId" TEXT,
    "expectedRevision" INTEGER,
    "result" TEXT NOT NULL,
    "targetId" INTEGER,
    "targetRevision" INTEGER,
    "reasonCode" TEXT,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "s1_task_row_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PartNumberFitmentApplication_partNumberId_status_idx" ON "PartNumberFitmentApplication"("partNumberId", "status");

CREATE INDEX "PartNumberFitmentApplication_supplierId_status_idx" ON "PartNumberFitmentApplication"("supplierId", "status");

CREATE INDEX "PartNumberFitmentApplication_status_submittedAt_idx" ON "PartNumberFitmentApplication"("status", "submittedAt");

CREATE INDEX "PartNumberFitmentApplication_canonicalFitmentId_idx" ON "PartNumberFitmentApplication"("canonicalFitmentId");

CREATE INDEX "PartNumberFitmentApplication_relationKey_idx" ON "PartNumberFitmentApplication"("relationKey");

CREATE INDEX "PartNumberFitmentApplication_dedupeKey_idx" ON "PartNumberFitmentApplication"("dedupeKey");

CREATE INDEX "PartNumberCrossReferenceApplication_sourcePartNumberId_stat_idx" ON "PartNumberCrossReferenceApplication"("sourcePartNumberId", "status");

CREATE INDEX "PartNumberCrossReferenceApplication_targetPartNumberId_stat_idx" ON "PartNumberCrossReferenceApplication"("targetPartNumberId", "status");

CREATE INDEX "PartNumberCrossReferenceApplication_supplierId_status_idx" ON "PartNumberCrossReferenceApplication"("supplierId", "status");

CREATE INDEX "PartNumberCrossReferenceApplication_status_submittedAt_idx" ON "PartNumberCrossReferenceApplication"("status", "submittedAt");

CREATE INDEX "PartNumberCrossReferenceApplication_canonicalCrossReference_idx" ON "PartNumberCrossReferenceApplication"("canonicalCrossReferenceId");

CREATE INDEX "PartNumberCrossReferenceApplication_relationKey_idx" ON "PartNumberCrossReferenceApplication"("relationKey");

CREATE INDEX "PartNumberCrossReferenceApplication_dedupeKey_idx" ON "PartNumberCrossReferenceApplication"("dedupeKey");

CREATE INDEX "s1_fact_version_subjectType_subjectRef_idx" ON "s1_fact_version"("subjectType", "subjectRef");

CREATE INDEX "s1_fact_version_factType_active_idx" ON "s1_fact_version"("factType", "active");

CREATE UNIQUE INDEX "s1_fact_version_factId_version_key" ON "s1_fact_version"("factId", "version");

CREATE INDEX "s1_public_projection_scene_active_idx" ON "s1_public_projection"("scene", "active");

CREATE INDEX "s1_public_projection_entityId_idx" ON "s1_public_projection"("entityId");

CREATE UNIQUE INDEX "s1_public_projection_scene_entityType_entityId_revision_key" ON "s1_public_projection"("scene", "entityType", "entityId", "revision");

CREATE INDEX "s1_task_status_idx" ON "s1_task"("status");

CREATE UNIQUE INDEX "s1_task_actor_operationId_key" ON "s1_task"("actor", "operationId");

CREATE INDEX "s1_task_row_taskId_idx" ON "s1_task_row"("taskId");

CREATE UNIQUE INDEX "s1_task_row_taskId_rowId_key" ON "s1_task_row"("taskId", "rowId");

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_partNumberId_fkey" FOREIGN KEY ("partNumberId") REFERENCES "PartNumber"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_equipmentModelId_fkey" FOREIGN KEY ("equipmentModelId") REFERENCES "Equipment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_equipmentRequestId_fkey" FOREIGN KEY ("equipmentRequestId") REFERENCES "EquipmentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_canonicalFitmentId_fkey" FOREIGN KEY ("canonicalFitmentId") REFERENCES "PartNumberEquipment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberFitmentApplication" ADD CONSTRAINT "PartNumberFitmentApplication_supersedesApplicationId_fkey" FOREIGN KEY ("supersedesApplicationId") REFERENCES "PartNumberFitmentApplication"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_sourcePartNumberId_fkey" FOREIGN KEY ("sourcePartNumberId") REFERENCES "PartNumber"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_targetPartNumberId_fkey" FOREIGN KEY ("targetPartNumberId") REFERENCES "PartNumber"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "Supplier"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_canonicalCrossReferenc_fkey" FOREIGN KEY ("canonicalCrossReferenceId") REFERENCES "PartNumberCrossReference"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PartNumberCrossReferenceApplication" ADD CONSTRAINT "PartNumberCrossReferenceApplication_supersedesApplicationI_fkey" FOREIGN KEY ("supersedesApplicationId") REFERENCES "PartNumberCrossReferenceApplication"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "s1_public_projection" ADD CONSTRAINT "s1_public_projection_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "PartNumber"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "s1_task_row" ADD CONSTRAINT "s1_task_row_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "s1_task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
