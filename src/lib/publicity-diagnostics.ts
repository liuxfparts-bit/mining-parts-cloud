/**
 * V2.2 第一批｜公开判定诊断（只读纯函数）
 *
 * 目的：让「为什么这条记录没有公开」在后台可见，且与
 *   lib/public-product.ts（PUBLIC_SUPPLIER_*、PUBLIC_PRODUCT_*）
 *   lib/part-number.ts（PUBLIC_PN_WHERE、PUBLIC_FITMENT_WHERE）
 * 的 where 条件逐条同源。
 *
 * 约束：本文件只做判定展示，不参与任何写入，也不改变公开规则。
 */

export type PublicityCheck = {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
};

export type PublicitySummary = {
  ok: boolean;
  firstFailure: PublicityCheck | null;
  failures: PublicityCheck[];
};

export function summarizePublicity(checks: PublicityCheck[]): PublicitySummary {
  const failures = checks.filter((c) => !c.ok);
  return { ok: failures.length === 0, firstFailure: failures[0] ?? null, failures };
}

/** 与企业公开规则（G1-plus / PUBLIC_SUPPLIER_WHERE）对应。 */
export function supplierPublicityChecks(input: {
  verifiedStatus: string;
  approvedAt: Date | string | null;
  approvedBy: number | null;
  businessLicense: string | null;
  disabledUsers: number;
  publicProductCount: number;
}): PublicityCheck[] {
  const verified = input.verifiedStatus === "VERIFIED";
  return [
    { key: "verifiedStatus", label: "企业认证 VERIFIED", ok: verified, detail: `当前 ${input.verifiedStatus}` },
    { key: "approvedAt", label: "审批时间 approvedAt", ok: input.approvedAt != null, detail: input.approvedAt ? String(input.approvedAt) : "为空（历史数据未走新审核链）" },
    { key: "approvedBy", label: "审批人 approvedBy", ok: input.approvedBy != null, detail: input.approvedBy != null ? `#${input.approvedBy}` : "为空" },
    { key: "businessLicense", label: "营业执照", ok: Boolean(String(input.businessLicense || "").trim()), detail: String(input.businessLicense || "").trim() ? "已上传" : "为空" },
    { key: "disabledUsers", label: "无禁用账号", ok: input.disabledUsers === 0, detail: `禁用账号 ${input.disabledUsers} 个` },
    { key: "publicProducts", label: "至少 1 条公开产品", ok: input.publicProductCount > 0, detail: `公开产品 ${input.publicProductCount} 条` },
  ];
}

/** 与产品公开规则（G3 / PUBLIC_PRODUCT_WHERE）逐条对应（不含审核附加项 name/type）。 */
export function productPublicityChecks(input: {
  status: string;
  verificationStatus: string;
  partNumberVerificationStatus: string;
  partNumberPublishStatus: string;
  supplierVerifiedStatus: string;
  supplierApprovedAt: Date | string | null;
  supplierApprovedBy: number | null;
  supplierBusinessLicense: string | null;
  disabledSupplierUsers: number;
}): PublicityCheck[] {
  return [
    { key: "status", label: "产品状态 PUBLISHED", ok: input.status === "PUBLISHED", detail: `当前 ${input.status}` },
    { key: "verificationStatus", label: "产品验证 VERIFIED", ok: input.verificationStatus === "VERIFIED", detail: `当前 ${input.verificationStatus}` },
    { key: "pnVerified", label: "件号 VERIFIED", ok: input.partNumberVerificationStatus === "VERIFIED", detail: `当前 ${input.partNumberVerificationStatus}` },
    { key: "pnReady", label: "件号 READY", ok: input.partNumberPublishStatus === "READY", detail: `当前 ${input.partNumberPublishStatus}` },
    { key: "supplierVerified", label: "供应商 VERIFIED", ok: input.supplierVerifiedStatus === "VERIFIED", detail: `当前 ${input.supplierVerifiedStatus}` },
    { key: "supplierApprovedAt", label: "供应商 approvedAt", ok: input.supplierApprovedAt != null, detail: input.supplierApprovedAt ? String(input.supplierApprovedAt) : "为空" },
    { key: "supplierApprovedBy", label: "供应商 approvedBy", ok: input.supplierApprovedBy != null, detail: input.supplierApprovedBy != null ? `#${input.supplierApprovedBy}` : "为空" },
    { key: "supplierBusinessLicense", label: "供应商营业执照", ok: Boolean(String(input.supplierBusinessLicense || "").trim()), detail: String(input.supplierBusinessLicense || "").trim() ? "已上传" : "为空" },
    { key: "disabledSupplierUsers", label: "供应商无禁用账号", ok: input.disabledSupplierUsers === 0, detail: `禁用账号 ${input.disabledSupplierUsers} 个` },
  ];
}

import { supplierG1Errors, type SupplierQualificationFields } from "@/lib/public-qualification";

/**
 * 件号申请 → 正式件号 → 关联产品 → 供应商公开目录 的整链路诊断。
 * 只用于后台展示，不参与任何写入，也不改变 G1–G5 公开规则。
 *
 * 说明：KPY-OPS-01 后件号公开展示允许 UNVERIFIED + READY，但技术核验状态
 * 仍单独展示为“待核实”，不作为公开阻塞项；G3/G4 仍要求严格 VERIFIED+READY。
 */
export function partNumberRequestPublicityChecks(input: {
  requestStatus: string;
  partNumberExists: boolean;
  pnVerificationStatus: string | null;
  pnPublishStatus: string | null;
  supplier: SupplierQualificationFields;
  productExists: boolean;
  productStatus: string | null;
  productVerificationStatus: string | null;
  publicProductCount: number;
}): PublicityCheck[] {
  const supplierErrors = supplierG1Errors(input.supplier);
  const pnPublic =
    input.pnPublishStatus === "READY" &&
    (input.pnVerificationStatus === "VERIFIED" || input.pnVerificationStatus === "UNVERIFIED");
  const pnTechnicalLabel =
    input.pnVerificationStatus === "VERIFIED"
      ? "VERIFIED（已核验）"
      : input.pnVerificationStatus === "UNVERIFIED"
        ? "UNVERIFIED（前台标注待核实）"
        : String(input.pnVerificationStatus || "未创建");

  return [
    {
      key: "requestStatus",
      label: "申请审核状态",
      ok: input.requestStatus === "APPROVED",
      detail: `当前 ${input.requestStatus}`,
    },
    {
      key: "partNumberExists",
      label: "关联正式件号",
      ok: input.partNumberExists,
      detail: input.partNumberExists ? "已关联" : "尚未创建正式件号",
    },
    {
      key: "partNumberPublic",
      label: "件号公开状态 READY",
      ok: pnPublic,
      detail: `当前 ${input.pnPublishStatus || "无"} / ${input.pnVerificationStatus || "无"}`,
    },
    {
      key: "partNumberTechnical",
      label: "件号技术核验（仅展示）",
      ok: true,
      detail: pnTechnicalLabel,
    },
    {
      key: "supplierG1",
      label: "供应商 G1 企业认证",
      ok: supplierErrors.length === 0,
      detail: supplierErrors.length === 0 ? "通过" : supplierErrors.join("；"),
    },
    {
      key: "productExists",
      label: "关联产品",
      ok: input.productExists,
      detail: input.productExists ? "已创建" : "尚未创建产品",
    },
    {
      key: "productPublished",
      label: "关联产品发布状态 PUBLISHED",
      ok: input.productStatus === "PUBLISHED",
      detail: `当前 ${input.productStatus || "无"}`,
    },
    {
      key: "productVerified",
      label: "关联产品核验 VERIFIED",
      ok: input.productVerificationStatus === "VERIFIED",
      detail: `当前 ${input.productVerificationStatus || "无"}`,
    },
    {
      key: "supplierPublicDirectory",
      label: "供应商公开目录（至少 1 条 G3 产品）",
      ok: input.publicProductCount > 0,
      detail: `公开产品 ${input.publicProductCount} 条`,
    },
  ];
}

/**
 * 与适配公开规则（PUBLIC_FITMENT_WHERE）对应：
 *   verificationStatus=VERIFIED + equipmentModel.status=ACTIVE
 * 注意：evidenceStatus（EXPLICIT/INFERRED/NOT_EXPLICIT）不参与公开门槛，
 * 只作为证据展示信息；不得据此推断“有证据=已审核”。
 */
export function fitmentPublicityChecks(input: {
  verificationStatus: string;
  equipmentStatus: string;
  evidenceStatus?: string | null;
}): PublicityCheck[] {
  return [
    { key: "fitmentVerified", label: "适配关系 VERIFIED", ok: input.verificationStatus === "VERIFIED", detail: `当前 ${input.verificationStatus}` },
    { key: "equipmentActive", label: "设备 ACTIVE", ok: input.equipmentStatus === "ACTIVE", detail: `当前 ${input.equipmentStatus}` },
    { key: "evidenceStatusInfo", label: "证据等级（仅展示，不参与公开门槛）", ok: true, detail: `当前 ${input.evidenceStatus || "-"}` },
  ];
}
