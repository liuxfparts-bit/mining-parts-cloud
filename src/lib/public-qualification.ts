import type { Prisma } from "@prisma/client";
import { G3B_PUBLIC_CONTRACT_WHERE } from "@/lib/supply-contract";

/**
 * ============================================================
 * V2.2 Phase 1 — Canonical public qualification rules (G1–G5)
 *
 * G1-plus: a supplier identity may be public only when ALL of:
 *   - verifiedStatus = VERIFIED
 *   - approvedAt and approvedBy are present (formal approval trail)
 *   - businessLicense is a non-empty value
 *   - no DISABLED user is bound to the supplier
 * G2: a part number may be public only when VERIFIED + READY.
 * G3: a product may be public only when PUBLISHED + VERIFIED,
 *     and both its supplier (G1-plus) and part number (G2) qualify.
 * G4: a supplier may be listed publicly only when G1-plus + at least one G3 product.
 * G5: a fitment may be public only when VERIFIED + equipment ACTIVE.
 *
 * This file is the single source of truth for both Prisma WHERE constants and
 * human-readable diagnostics. Missing dependencies fail closed.
 * ============================================================
 */

export const G1_SUPPLIER_IDENTITY_WHERE = {
  verifiedStatus: "VERIFIED",
  approvedAt: { not: null },
  approvedBy: { not: null },
  AND: [
    { businessLicense: { not: null } },
    { businessLicense: { not: "" } },
  ],
  users: { none: { status: "DISABLED" } },
} satisfies Prisma.SupplierWhereInput;

/** Backwards-compatible name used by existing public-product constants. */
export const PUBLIC_SUPPLIER_IDENTITY_WHERE = G1_SUPPLIER_IDENTITY_WHERE;

/**
 * Strict G2 trust gate: VERIFIED + READY.
 * Keep this for G3/G4 product trust and trusted supplier capability.
 */
export const G2_PART_NUMBER_WHERE = {
  verificationStatus: "VERIFIED",
  publishStatus: "READY",
} satisfies Prisma.PartNumberWhereInput;

/**
 * Public knowledge-base display gate: READY, with either VERIFIED or
 * UNVERIFIED. UNVERIFIED records remain visibly uncertified on public pages.
 * This gate must not be used as a trust gate for G3/G4 or supplier capability.
 */
export const PUBLIC_PN_DISPLAY_WHERE = {
  verificationStatus: { in: ["VERIFIED", "UNVERIFIED"] },
  publishStatus: "READY",
} satisfies Prisma.PartNumberWhereInput;

/** Public display gate used by public pages and search. */
export const PUBLIC_PN_WHERE = PUBLIC_PN_DISPLAY_WHERE;

export const G5_FITMENT_WHERE = {
  verificationStatus: "VERIFIED",
  equipmentModel: { status: "ACTIVE" },
} satisfies Prisma.PartNumberEquipmentWhereInput;

export const G3_TRUSTED_PRODUCT_CORE_WHERE = {
  verificationStatus: "VERIFIED",
  supplier: G1_SUPPLIER_IDENTITY_WHERE,
} satisfies Prisma.ProductWhereInput;

/** Trusted capability evidence includes the parent part-number gate. */
export const G3_TRUSTED_PRODUCT_WHERE = {
  ...G3_TRUSTED_PRODUCT_CORE_WHERE,
  partNumber: G2_PART_NUMBER_WHERE,
} satisfies Prisma.ProductWhereInput;

/**
 * Nested product query must still enforce G2 on its part number. The public
 * PN display gate now also includes UNVERIFIED + READY, so the product gate
 * cannot rely on the parent query alone.
 */
/**
 * KPY-OPS-04A：G3 之上追加 G3b（统一数据契约）。只加不减：
 * 新契约产品必须供货性质明确、产品状态明确，原厂来源须来源已核实；
 * 迁移时已公开的历史记录按过渡豁免保持公开。
 */
export const G3_PUBLIC_PRODUCT_WHERE_NESTED = {
  status: "PUBLISHED",
  ...G3_TRUSTED_PRODUCT_CORE_WHERE,
  partNumber: G2_PART_NUMBER_WHERE,
  ...G3B_PUBLIC_CONTRACT_WHERE,
} satisfies Prisma.ProductWhereInput;

export const G3_PUBLIC_PRODUCT_WHERE = {
  status: "PUBLISHED",
  ...G3_TRUSTED_PRODUCT_WHERE,
  ...G3B_PUBLIC_CONTRACT_WHERE,
} satisfies Prisma.ProductWhereInput;

export const G4_PUBLIC_SUPPLIER_WHERE = {
  ...G1_SUPPLIER_IDENTITY_WHERE,
  products: { some: G3_PUBLIC_PRODUCT_WHERE },
} satisfies Prisma.SupplierWhereInput;

export type SupplierQualificationFields = {
  verifiedStatus: string;
  approvedAt: Date | string | null;
  approvedBy: number | null;
  businessLicense: string | null;
  disabledUserCount: number;
};

export function hasText(value: string | null | undefined): boolean {
  return Boolean(String(value || "").trim());
}

export function supplierG1Errors(input: SupplierQualificationFields): string[] {
  const errors: string[] = [];
  if (input.verifiedStatus !== "VERIFIED") {
    errors.push("企业尚未 VERIFIED");
  }
  if (input.approvedAt == null) {
    errors.push("企业缺少审批时间 approvedAt");
  }
  if (input.approvedBy == null) {
    errors.push("企业缺少审批人 approvedBy");
  }
  if (!hasText(input.businessLicense)) {
    errors.push("企业营业执照为空");
  }
  if (input.disabledUserCount > 0) {
    errors.push(`企业存在已禁用账号 ${input.disabledUserCount} 个`);
  }
  return errors;
}

export function isSupplierG1Qualified(input: SupplierQualificationFields): boolean {
  return supplierG1Errors(input).length === 0;
}

export type ProductQualificationFields = {
  status: string;
  verificationStatus: string;
  partNumberVerificationStatus: string;
  partNumberPublishStatus: string;
  supplier: SupplierQualificationFields;
};

export function productG3Errors(input: ProductQualificationFields): string[] {
  const errors: string[] = [];
  if (input.status !== "PUBLISHED") {
    errors.push("产品状态不是 PUBLISHED");
  }
  if (input.verificationStatus !== "VERIFIED") {
    errors.push("产品核验状态不是 VERIFIED");
  }
  if (input.partNumberVerificationStatus !== "VERIFIED") {
    errors.push("关联件号尚未 VERIFIED");
  }
  if (input.partNumberPublishStatus !== "READY") {
    errors.push("关联件号尚未 READY");
  }
  errors.push(...supplierG1Errors(input.supplier));
  return errors;
}

export function isProductG3Qualified(input: ProductQualificationFields): boolean {
  return productG3Errors(input).length === 0;
}

export type FitmentQualificationFields = {
  verificationStatus: string;
  equipmentStatus: string;
};

export function fitmentG5Errors(input: FitmentQualificationFields): string[] {
  const errors: string[] = [];
  if (input.verificationStatus !== "VERIFIED") {
    errors.push("适配关系尚未 VERIFIED");
  }
  if (input.equipmentStatus !== "ACTIVE") {
    errors.push("设备型号不是 ACTIVE");
  }
  return errors;
}

export function isFitmentG5Qualified(input: FitmentQualificationFields): boolean {
  return fitmentG5Errors(input).length === 0;
}
