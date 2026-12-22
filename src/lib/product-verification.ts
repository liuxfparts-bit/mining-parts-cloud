import { supplierG1Errors } from "@/lib/public-qualification";

export const PRODUCT_TRUST_FIELDS = [
  "partNumberId",
  "supplierId",
  "name",
  "nameEn",
  "productType",
  "oemNumber",
  "description",
  "specification",
  "material",
  "application",
  "images",
  "datasheet",
  "drawing",
  // KPY-OPS-04A：供货性质、产品状态、原厂参考件号、申报原厂件号、来源证据
  // 任一发生实质性变化，原审核结果不得沿用；价格、库存、交期等商业字段不在此列。
  "supplyNature",
  "productCondition",
  "oemReferencePartNumberId",
  "declaredOemNumber",
  "sourceEvidence",
] as const;

export const PRODUCT_COMMERCIAL_FIELDS = [
  "price",
  "currency",
  "moq",
  "stockStatus",
  "stock",
  "leadTime",
  "warranty",
] as const;

export type ProductTrustField = (typeof PRODUCT_TRUST_FIELDS)[number];

type ComparableProduct = Record<string, unknown>;

function comparable(value: unknown) {
  if (value === undefined) return "__UNSET__";
  if (value === null) return null;
  if (typeof value === "string") return value.trim();
  // 来源证据等结构化字段：按规范化 JSON 比较，键顺序不同不算变化。
  if (typeof value === "object") return JSON.stringify(value, Object.keys(value as object).sort());
  return value;
}

export function changedProductTrustFields(
  current: ComparableProduct,
  proposed: ComparableProduct
): ProductTrustField[] {
  return PRODUCT_TRUST_FIELDS.filter((field) => {
    if (proposed[field] === undefined) return false;
    return comparable(current[field]) !== comparable(proposed[field]);
  });
}

export type ProductApprovalDependencySnapshot = {
  partNumberVerificationStatus: string;
  partNumberPublishStatus: string;
  supplierVerifiedStatus: string;
  supplierApprovedAt: Date | string | null;
  supplierApprovedBy: number | null;
  supplierBusinessLicense: string | null;
  disabledSupplierUsers: number;
};

export function productApprovalDependencyErrors(
  snapshot: ProductApprovalDependencySnapshot
): string[] {
  const errors: string[] = [];
  if (snapshot.partNumberVerificationStatus !== "VERIFIED") {
    errors.push("关联件号尚未 VERIFIED");
  }
  if (snapshot.partNumberPublishStatus !== "READY") {
    errors.push("关联件号尚未 READY");
  }
  errors.push(
    ...supplierG1Errors({
      verifiedStatus: snapshot.supplierVerifiedStatus,
      approvedAt: snapshot.supplierApprovedAt,
      approvedBy: snapshot.supplierApprovedBy,
      businessLicense: snapshot.supplierBusinessLicense,
      disabledUserCount: snapshot.disabledSupplierUsers,
    })
  );
  return errors;
}
