/**
 * ============================================================
 * 产品资料审核（V2.2 产品审核闭环 + KPY-OPS-04A 统一数据契约）
 *
 * 审核与公开发布分离：
 *   - 资料审核只判断供应商提交的资料是否足以进入核验记录；
 *   - 是否对采购商公开仍由 canonical G1–G3 加 G3b 决定；
 *   - 这里不复制、不放宽 G1–G4 任何规则。
 *
 * KPY-OPS-04A：
 *   - 按新契约提交的产品（contractVersion = 2）不再受“产品类型 / OEM 件号 / 件号 OEM 属性”约束，
 *     改为校验供货性质与产品状态；件号库的 OEM 属性不参与产品审核。
 *   - 历史产品（contractVersion = 1）沿用原规则，直到供应商实质性编辑补全。
 * ============================================================
 */

import { PRODUCT_CONDITION_VALUES, SUPPLY_NATURE_VALUES } from "@/lib/supply-contract";

export const PRODUCT_TYPE_VALUES = [
  "AFTERMARKET",
  "Aftermarket",
  "OEM",
  "OEM Compatible",
  "Replacement",
  "Used",
  "Reconditioned",
] as const;

export type ProductReviewInput = {
  name: string | null;
  productType: string | null;
  description: string | null;
  specification?: string | null;
  material?: string | null;
  application?: string | null;
  images: string | null;
  datasheet?: string | null;
  drawing?: string | null;
  oemNumber?: string | null;
  partNumberOemStatus?: string | null;
  contractVersion?: number | null;
  supplyNature?: string | null;
  productCondition?: string | null;
  legacyPublicExempt?: boolean | null;
};

function text(value: unknown): string {
  return String(value || "").trim();
}

export function storedImageCount(images: string | null | undefined): number {
  if (!images) return 0;
  try {
    const parsed = JSON.parse(String(images));
    if (Array.isArray(parsed)) return parsed.filter((item) => text(item)).length;
  } catch {
    // 兼容历史逗号分隔格式
  }
  return String(images)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean).length;
}

/**
 * 阻止“资料审核通过”的最低资料项。
 * 规格、材质、应用、图纸等属于提高可信度的补充项，未填写时不阻断资料审核，
 * 但会在管理员页面列为待补充项。
 */
export function productReviewErrors(input: ProductReviewInput): string[] {
  const errors: string[] = [];
  if (!text(input.name)) errors.push("产品名称为空");
  if (text(input.description).length < 5) errors.push("产品描述缺失或少于 5 字");
  // D03：图片为选填资料，缺图不得单独阻断资料审核或公开发布。


  if (Number(input.contractVersion) === 2) {
    // 新契约：只校验供货性质与产品状态；来源证据是否充分由管理员核实，不在此机械拦截。
    if (!SUPPLY_NATURE_VALUES.includes(input.supplyNature as (typeof SUPPLY_NATURE_VALUES)[number])) {
      errors.push("供货性质未选择或不在允许范围");
    }
    if (!PRODUCT_CONDITION_VALUES.includes(input.productCondition as (typeof PRODUCT_CONDITION_VALUES)[number])) {
      errors.push("产品状态未选择或不在允许范围");
    }
    return errors;
  }

  // 历史产品：不享受过渡豁免的，审核通过前必须先按新契约补全。
  if (!input.legacyPublicExempt) {
    errors.push("历史产品尚未按统一数据契约补全供货性质与产品状态，需供应商编辑后重新提交");
    return errors;
  }
  if (!PRODUCT_TYPE_VALUES.includes(input.productType as (typeof PRODUCT_TYPE_VALUES)[number])) {
    errors.push("产品类型不在允许范围");
  }
  if (input.productType === "OEM") {
    if (!text(input.oemNumber)) errors.push("原厂件 OEM 声明缺少 OEM 件号");
    if (text(input.partNumberOemStatus) !== "OEM") {
      errors.push(`原厂件 OEM 声明与关联件号属性冲突（件号为 ${text(input.partNumberOemStatus) || "未标注"}，不是 OEM）`);
    }
  }
  return errors;
}

/** 不阻断审核、但管理员应看到并要求供应商补充的资料项。 */
export function productReviewWarnings(input: Pick<ProductReviewInput, "specification" | "material" | "application" | "datasheet" | "drawing" | "description" | "contractVersion" | "productCondition" | "images">): string[] {
  const warnings: string[] = [];
  if (storedImageCount(input.images) === 0) warnings.push("未上传产品图片（选填，不影响审核与发布）");
  if (!text(input.specification)) warnings.push("规格型号未填写");
  if (!text(input.material)) warnings.push("材质未填写");
  if (!text(input.application)) warnings.push("适用场景/设备未填写");
  if (!text(input.datasheet)) warnings.push("资料链接未填写");
  if (!text(input.drawing)) warnings.push("图纸链接未填写");
  if (text(input.description).length < 20) warnings.push("产品描述少于 20 字");
  // 首版为建议项：非全新产品应说明成色、维修或再制造过程。
  if (Number(input.contractVersion) === 2 && ["USED", "REFURBISHED", "REMANUFACTURED"].includes(String(input.productCondition))) {
    warnings.push("非全新产品建议补充成色、维修或再制造过程说明");
  }
  return warnings;
}
