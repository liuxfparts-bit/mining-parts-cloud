import type { Prisma } from "@prisma/client";

/**
 * ============================================================
 * KPY-OPS-04A 统一业务数据契约 V1.1 — 单一规则来源
 *
 * 三个互相独立的维度：
 *   A 件号身份      —— 件号库的事（核验状态 + 编号归属），不决定产品的供货性质
 *   B 供货性质      —— ORIGINAL / AFTERMARKET / UNCONFIRMED
 *   C 产品状态      —— NEW / USED / REFURBISHED / REMANUFACTURED（UNCONFIRMED 仅历史）
 *
 * 本文件不放宽 G1–G4 任何规则，只在 G3 之上追加 G3b。
 * ============================================================
 */

export const SUPPLY_NATURE_VALUES = ["ORIGINAL", "AFTERMARKET", "UNCONFIRMED"] as const;
export const PRODUCT_CONDITION_VALUES = ["NEW", "USED", "REFURBISHED", "REMANUFACTURED"] as const;
/** 供应商可选的产品状态（不含仅历史使用的 UNCONFIRMED）。 */
export const SELECTABLE_PRODUCT_CONDITIONS = ["NEW", "USED", "REFURBISHED", "REMANUFACTURED"] as const;
export const NUMBER_OWNER_TYPE_VALUES = ["OEM", "NON_OEM", "UNCONFIRMED"] as const;

export const NATURE_CN: Record<string, string> = {
  ORIGINAL: "原厂来源",
  AFTERMARKET: "非原厂替代件",
  UNCONFIRMED: "来源待确认",
};

export const CONDITION_CN: Record<string, string> = {
  NEW: "全新",
  USED: "二手",
  REFURBISHED: "翻新",
  REMANUFACTURED: "再制造",
  UNCONFIRMED: "成色未说明",
};

/**
 * 对外展示标签。R4：“原厂正品”只用于“原厂来源 + 全新 + 来源已核实”；
 * 原厂来源的二手、翻新、再制造写作“原厂来源”，不带“正品”。
 */
export function supplyLabel(input: {
  supplyNature: string | null | undefined;
  productCondition: string | null | undefined;
  sourceVerified?: boolean;
}): string {
  const nature = input.supplyNature || "UNCONFIRMED";
  const condition = input.productCondition || "UNCONFIRMED";
  if (nature === "UNCONFIRMED") return "来源待确认";
  if (condition === "UNCONFIRMED") {
    return nature === "ORIGINAL" ? "原厂来源 · 成色未说明" : "替代件 · 成色未说明";
  }
  const cond = CONDITION_CN[condition] || condition;
  if (nature === "ORIGINAL") {
    return condition === "NEW" && input.sourceVerified ? "原厂正品 · 全新" : `原厂来源 · ${cond}`;
  }
  return `替代件 · ${cond}`;
}

/**
 * 历史产品（contractVersion = 1）的只读映射。不写库、不作为核验依据。
 * 历史默认值 AFTERMARKET 与供应商自称 OEM 都不足以认定来源，一律不判为原厂正品或全新。
 */
export function legacySupply(productType: string | null | undefined): {
  supplyNature: string;
  productCondition: string;
} {
  const t = String(productType || "").trim();
  const lower = t.toLowerCase();
  if (t === "Used") return { supplyNature: "UNCONFIRMED", productCondition: "USED" };
  if (t === "Reconditioned") return { supplyNature: "UNCONFIRMED", productCondition: "REMANUFACTURED" };
  if (lower === "oem") return { supplyNature: "UNCONFIRMED", productCondition: "UNCONFIRMED" };
  // Aftermarket / AFTERMARKET / OEM Compatible / Replacement：供应商声明为非原厂
  return { supplyNature: "AFTERMARKET", productCondition: "UNCONFIRMED" };
}

/** 由供应商在新契约下选择供货性质与状态时，写入旧字段 productType 的兼容值。 */
export function legacyProductTypeFor(supplyNature: string, productCondition: string): string {
  if (supplyNature === "UNCONFIRMED") return "UNCONFIRMED";
  if (productCondition === "USED") return "Used";
  if (productCondition === "REFURBISHED" || productCondition === "REMANUFACTURED") return "Reconditioned";
  return supplyNature === "ORIGINAL" ? "OEM" : "Aftermarket";
}

export type ResolvedSupply = {
  contractVersion: number;
  supplyNature: string;
  productCondition: string;
  label: string;
  /** CONTRACT = 按新契约提交；LEGACY = 历史映射；EXEMPT = 历史已公开的过渡豁免 */
  basis: "CONTRACT" | "LEGACY" | "EXEMPT";
};

export function resolveSupply(product: {
  contractVersion?: number | null;
  supplyNature?: string | null;
  productCondition?: string | null;
  productType?: string | null;
  sourceVerifiedAt?: Date | string | null;
  legacyPublicExempt?: boolean | null;
}): ResolvedSupply {
  const verified = Boolean(product.sourceVerifiedAt);
  if (Number(product.contractVersion) === 2) {
    const nature = product.supplyNature || "UNCONFIRMED";
    const condition = product.productCondition || "UNCONFIRMED";
    return {
      contractVersion: 2,
      supplyNature: nature,
      productCondition: condition,
      label: supplyLabel({ supplyNature: nature, productCondition: condition, sourceVerified: verified }),
      basis: "CONTRACT",
    };
  }
  const mapped = legacySupply(product.productType);
  return {
    contractVersion: 1,
    ...mapped,
    label: supplyLabel({ supplyNature: mapped.supplyNature, productCondition: mapped.productCondition }),
    basis: product.legacyPublicExempt ? "EXEMPT" : "LEGACY",
  };
}

// ---------- G3b：新契约产品的公开发布条件（只加不减） ----------

export const G3B_DEFINITE_CONDITIONS = ["NEW", "USED", "REFURBISHED", "REMANUFACTURED"] as const;

/**
 * Prisma WHERE：满足下列任一即可公开——
 *   1) 迁移时已公开的历史记录（legacyPublicExempt，仅该记录及现有状态）；
 *   2) 按新契约提交：供货性质为原厂或替代件、产品状态明确，
 *      且原厂来源的来源证据已由管理员核实。
 */
export const G3B_PUBLIC_CONTRACT_WHERE = {
  OR: [
    { legacyPublicExempt: true },
    {
      contractVersion: 2,
      supplyNature: { in: ["ORIGINAL", "AFTERMARKET"] },
      productCondition: { in: [...G3B_DEFINITE_CONDITIONS] },
      OR: [{ supplyNature: "AFTERMARKET" }, { supplyNature: "ORIGINAL", sourceVerifiedAt: { not: null } }],
    },
  ],
} satisfies Prisma.ProductWhereInput;

export type ContractQualificationFields = {
  contractVersion: number;
  supplyNature: string | null;
  productCondition: string | null;
  sourceVerifiedAt: Date | string | null;
  legacyPublicExempt: boolean;
};

export function productG3bErrors(input: ContractQualificationFields): string[] {
  const errors: string[] = [];
  if (input.legacyPublicExempt) return errors;
  if (input.contractVersion !== 2) {
    errors.push("产品尚未按统一数据契约补全供货性质与产品状态，不能公开发布");
    return errors;
  }
  if (input.supplyNature === "UNCONFIRMED" || !input.supplyNature) {
    errors.push("供货性质为“来源待确认”，不能公开发布");
  }
  if (!input.productCondition || !G3B_DEFINITE_CONDITIONS.includes(input.productCondition as never)) {
    errors.push("产品状态未明确，不能公开发布");
  }
  if (input.supplyNature === "ORIGINAL" && !input.sourceVerifiedAt) {
    errors.push("原厂来源未经管理员核实，不能公开发布");
  }
  return errors;
}

// ---------- 原厂参考件号 ----------

/** 已核验的原厂参考件号：编号归属为原厂 + 件号身份已核验 + 可公开。三者缺一不可。 */
export function isVerifiedOemReference(partNumber: {
  numberOwnerType?: string | null;
  verificationStatus?: string | null;
  publishStatus?: string | null;
}): boolean {
  return (
    partNumber.numberOwnerType === "OEM" &&
    partNumber.verificationStatus === "VERIFIED" &&
    partNumber.publishStatus === "READY"
  );
}

export type OemReferenceResolution =
  | { kind: "LINKED_IS_REFERENCE"; partNumberId: number; number: string }
  | { kind: "MATCHED_VERIFIED_REFERENCE"; partNumberId: number; number: string }
  | { kind: "LINKED_PART_NUMBER_NOT_SELECTABLE" }
  | { kind: "NONE" };

function normalizeNumber(value: string | null | undefined): string {
  return String(value || "").trim().toUpperCase().replace(/[\s\-_/.·,，()（）[\]]/g, "");
}

/**
 * 解析产品对应的原厂参考件号。绝不只凭编号字符串相同自动建立关联：
 * 候选必须是已核验的原厂参考件号，且与关联件号同品牌，或两者之间存在已核验的交叉引用关系。
 * 任何不满足的情况一律返回 NONE，供应商申报的原厂件号只作为“未核验”文本保存。
 */
export async function resolveOemReference(input: {
  linkedPartNumberId: number;
  declaredOemNumber: string | null;
  tx: Pick<Prisma.TransactionClient, "partNumber" | "partNumberCrossReference">;
}): Promise<OemReferenceResolution> {
  const linked = await input.tx.partNumber.findUnique({
    where: { id: input.linkedPartNumberId },
    select: { id: true, number: true, brandId: true, numberOwnerType: true, verificationStatus: true, publishStatus: true },
  });
  if (!linked) return { kind: "LINKED_PART_NUMBER_NOT_SELECTABLE" };
  if (isVerifiedOemReference(linked)) {
    return { kind: "LINKED_IS_REFERENCE", partNumberId: linked.id, number: linked.number };
  }

  const declared = String(input.declaredOemNumber || "").trim();
  if (!declared) return { kind: "NONE" };

  const candidates = await input.tx.partNumber.findMany({
    where: {
      numberOwnerType: "OEM",
      verificationStatus: "VERIFIED",
      publishStatus: "READY",
      OR: [{ number: { equals: declared, mode: "insensitive" } }],
    },
    select: { id: true, number: true, brandId: true, normalizedPartNumber: true },
    take: 20,
  });
  const normalizedDeclared = normalizeNumber(declared);
  const byNumber = candidates.filter(
    (c) => c.number.toUpperCase() === declared.toUpperCase() || normalizeNumber(c.normalizedPartNumber || c.number) === normalizedDeclared
  );
  if (byNumber.length === 0) return { kind: "NONE" };

  const qualified: typeof candidates = [];
  for (const candidate of byNumber) {
    if (candidate.id === linked.id) {
      qualified.push(candidate);
      continue;
    }
    const sameBrand = candidate.brandId != null && candidate.brandId === linked.brandId;
    const relation = sameBrand
      ? true
      : await input.tx.partNumberCrossReference.findFirst({
          where: {
            verificationStatus: "VERIFIED",
            OR: [
              { sourcePartNumberId: linked.id, targetPartNumberId: candidate.id },
              { sourcePartNumberId: candidate.id, targetPartNumberId: linked.id },
            ],
          },
          select: { id: true },
        });
    if (relation) qualified.push(candidate);
  }
  // 多个候选时不自动选择，交由管理员核验后处理。
  if (qualified.length !== 1) return { kind: "NONE" };
  return { kind: "MATCHED_VERIFIED_REFERENCE", partNumberId: qualified[0].id, number: qualified[0].number };
}

// ---------- 四维最小判重 ----------

export const PRODUCT_DEDUP_KEY_LABEL = "供应商 + 关联件号 + 供货性质 + 产品状态";

export type ProductDedupKey = {
  supplierId: number;
  partNumberId: number;
  supplyNature: string;
  productCondition: string;
};

/** 查找四维完全相同的其他产品。只在新契约产品之间判重（历史重复记录保持不变）。 */
export async function findContractDuplicate(
  tx: Pick<Prisma.TransactionClient, "product">,
  key: ProductDedupKey,
  excludeProductId?: number
) {
  return tx.product.findFirst({
    where: {
      supplierId: key.supplierId,
      partNumberId: key.partNumberId,
      supplyNature: key.supplyNature as never,
      productCondition: key.productCondition as never,
      contractVersion: 2,
      ...(excludeProductId ? { id: { not: excludeProductId } } : {}),
    },
    select: { id: true, name: true, status: true, verificationStatus: true },
  });
}

// ---------- 来源证据 ----------

export const SOURCE_EVIDENCE_SCOPE = "product-source-evidence";

export type SourceEvidenceItem = { url: string; name: string; size: number; mime: string; uploadedAt: string };

/** 读取已保存的来源证据清单；格式异常按空处理（不抛错、不放宽）。 */
export function parseSourceEvidence(value: unknown): SourceEvidenceItem[] {
  if (!value) return [];
  let raw: unknown = value;
  if (typeof value === "string") {
    try {
      raw = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is SourceEvidenceItem =>
      !!item && typeof item === "object" && typeof (item as SourceEvidenceItem).url === "string" && (item as SourceEvidenceItem).url.length > 0
  );
}
