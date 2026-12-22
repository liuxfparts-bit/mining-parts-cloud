// 买家企业认证材料规则（纯函数，便于隔离环境单测与服务端复用）
// 规则：
// 1. 提交认证：企业名称必填，且统一社会信用代码 / 营业执照照片至少一项。
// 2. 管理员批准：普通/铜牌至少一项材料；银牌/金牌必须两项材料齐全。
// 3. 不在此处修改任何历史认证记录。

export const BUYER_CERTIFICATION_LEVELS = ["NORMAL", "BRONZE", "SILVER", "GOLD"] as const;
export type BuyerCertificationLevel = (typeof BUYER_CERTIFICATION_LEVELS)[number];

export type BuyerCertificationValidation =
  | { ok: true }
  | { ok: false; code: string; message: string };

export type BuyerCertificationApprovalValidation =
  | { ok: true; level: BuyerCertificationLevel }
  | { ok: false; code: string; message: string };

function nonEmpty(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function normalizeBuyerCertificationLevel(value: unknown): BuyerCertificationLevel | null {
  const level = String(value || "").trim().toUpperCase();
  return (BUYER_CERTIFICATION_LEVELS as readonly string[]).includes(level)
    ? (level as BuyerCertificationLevel)
    : null;
}

export function buyerCompanyMaterialState(company: {
  unifiedCode?: string | null;
  licenseImage?: string | null;
}): { hasUnifiedCode: boolean; hasLicenseImage: boolean; hasAnyMaterial: boolean; hasBothMaterials: boolean } {
  const hasUnifiedCode = nonEmpty(company.unifiedCode);
  const hasLicenseImage = nonEmpty(company.licenseImage);
  return {
    hasUnifiedCode,
    hasLicenseImage,
    hasAnyMaterial: hasUnifiedCode || hasLicenseImage,
    hasBothMaterials: hasUnifiedCode && hasLicenseImage,
  };
}

export function validateBuyerCompanySubmission(input: {
  companyName?: string | null;
  unifiedCode?: string | null;
  licenseImage?: string | null;
}): BuyerCertificationValidation {
  if (!nonEmpty(input.companyName)) {
    return { ok: false, code: "BUYER_COMPANY_NAME_REQUIRED", message: "请填写企业名称" };
  }

  const material = buyerCompanyMaterialState(input);
  if (!material.hasAnyMaterial) {
    return {
      ok: false,
      code: "BUYER_MATERIAL_REQUIRED",
      message: "企业认证至少需要提供统一社会信用代码或营业执照照片中的一项",
    };
  }

  return { ok: true };
}

export function validateBuyerCompanyApproval(input: {
  level?: string | null;
  unifiedCode?: string | null;
  licenseImage?: string | null;
}): BuyerCertificationApprovalValidation {
  const level = normalizeBuyerCertificationLevel(input.level);
  if (!level) {
    return { ok: false, code: "BUYER_LEVEL_INVALID", message: "企业会员等级无效，请选择普通、铜牌、银牌或金牌" };
  }

  const material = buyerCompanyMaterialState(input);
  const requiresBoth = level === "SILVER" || level === "GOLD";

  if (requiresBoth && !material.hasBothMaterials) {
    return {
      ok: false,
      code: "BUYER_LEVEL_MATERIAL_REQUIRED",
      message: `${level === "GOLD" ? "金牌" : "银牌"}认证必须同时提供统一社会信用代码和营业执照照片`,
    };
  }

  if (!requiresBoth && !material.hasAnyMaterial) {
    return {
      ok: false,
      code: "BUYER_MATERIAL_REQUIRED",
      message: "企业认证至少需要提供统一社会信用代码或营业执照照片中的一项",
    };
  }

  return { ok: true, level };
}

/** 历史认证资料缺失清单用：只读标识，不修改数据。 */
export function missingBuyerCertificationMaterials(company: {
  unifiedCode?: string | null;
  licenseImage?: string | null;
}): string[] {
  const material = buyerCompanyMaterialState(company);
  const missing: string[] = [];
  if (!material.hasUnifiedCode) missing.push("统一社会信用代码");
  if (!material.hasLicenseImage) missing.push("营业执照照片");
  return missing;
}
