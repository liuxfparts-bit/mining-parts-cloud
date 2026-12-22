export type PublicFitmentEvidenceInput = {
  evidenceStatus?: unknown;
  verificationStatus?: unknown;
  evidenceSummary?: unknown;
  sourceReference?: unknown;
  customerName?: unknown;
  mineName?: unknown;
  originalFileName?: unknown;
  sheetName?: unknown;
  rowNumber?: unknown;
  storageKey?: unknown;
  objectKey?: unknown;
  internalNote?: unknown;
};

export type PublicFitmentEvidenceLevel = "EXPLICIT" | "INFERRED" | "UNKNOWN";

export type PublicFitmentEvidence = Readonly<{
  evidenceLevel: PublicFitmentEvidenceLevel;
  evidenceLevelLabel: "明确证据" | "推断证据" | "暂无公开证据";
  sourceTypeLabel: null;
  publicReference: null;
}>;

// P3-P0-1: 与 Prisma 枚举 ModelEvidenceStatus 对齐（EXPLICIT / INFERRED / NOT_EXPLICIT）。
// 证据等级只描述「型号关联依据的性质」，不代表原厂授权、库存状态或适配关系审核结论。
// 未知、空值或任何未识别取值一律降级为最保守的「暂无公开证据」，绝不向上夸大。
const EVIDENCE_LEVELS: Readonly<Record<string, PublicFitmentEvidenceLevel>> = {
  EXPLICIT: "EXPLICIT",
  INFERRED: "INFERRED",
  NOT_EXPLICIT: "UNKNOWN",
};

const EVIDENCE_LEVEL_LABELS: Readonly<
  Record<PublicFitmentEvidenceLevel, PublicFitmentEvidence["evidenceLevelLabel"]>
> = {
  EXPLICIT: "明确证据",
  INFERRED: "推断证据",
  UNKNOWN: "暂无公开证据",
};

export function toPublicFitmentEvidence(
  input: PublicFitmentEvidenceInput,
): PublicFitmentEvidence {
  const normalized =
    typeof input.evidenceStatus === "string"
      ? input.evidenceStatus.trim().toUpperCase()
      : "";

  const evidenceLevel = EVIDENCE_LEVELS[normalized] ?? "UNKNOWN";

  return Object.freeze({
    evidenceLevel,
    evidenceLevelLabel: EVIDENCE_LEVEL_LABELS[evidenceLevel],
    sourceTypeLabel: null,
    publicReference: null,
  });
}
