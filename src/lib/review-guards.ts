/**
 * V2.2 第一批｜审核前置守卫（纯函数，无 IO、无 Prisma 依赖）
 *
 * 原则（负责人指令）：
 *  1. 证据字段非空 ≠ 审核通过；必须由管理员人工核实并勾选确认，且每次动作留痕。
 *  2. 企业复核必须依据真实认证材料，禁止只为补 approvedAt/approvedBy 而批准。
 *  3. 件号无来源文件或证据摘要时，服务端拒绝 VERIFIED。
 */

export const EVIDENCE_REASON_MIN = 2;
export const EVIDENCE_REASON_MAX = 2000;

function hasCertificatesPayload(raw: string | null | undefined): boolean {
  const s = String(raw || "").trim();
  if (!s) return false;
  if (s === "[]" || s === "{}" || s === "null") return false;
  return true;
}

export function hasSupplierEvidence(input: {
  businessLicense?: string | null;
  certificates?: string | null;
}): boolean {
  return Boolean(String(input.businessLicense || "").trim()) || hasCertificatesPayload(input.certificates);
}

/** 企业审核（PENDING → VERIFIED）前置条件。 */
export function supplierApprovalErrors(input: {
  businessLicense?: string | null;
  certificates?: string | null;
  evidenceConfirmed?: boolean;
}): string[] {
  const errors: string[] = [];
  if (!hasSupplierEvidence(input)) {
    errors.push("认证材料缺失：营业执照与证书均未上传，不能认定为已审核");
  }
  if (!input.evidenceConfirmed) {
    errors.push("必须勾选“已人工核实认证材料”后方可提交");
  }
  return errors;
}

/** 企业复核（VERIFIED → VERIFIED，刷新审批轨迹）前置条件。 */
export function supplierRereviewErrors(input: {
  verifiedStatus: string;
  businessLicense?: string | null;
  certificates?: string | null;
  evidenceConfirmed?: boolean;
  reason?: string | null;
}): string[] {
  const errors = supplierApprovalErrors(input);
  if (input.verifiedStatus !== "VERIFIED") {
    errors.push("仅 VERIFIED 企业可执行复核");
  }
  const reason = String(input.reason || "").trim();
  if (reason.length < EVIDENCE_REASON_MIN || reason.length > EVIDENCE_REASON_MAX) {
    errors.push("复核说明必填，长度需在 2-2000 字符之间");
  }
  return errors;
}

/** 件号审核（→ VERIFIED）前置条件：来源文件与证据摘要缺一不可。 */
export function partNumberApprovalErrors(input: {
  targetVerification: string;
  sourceFiles?: string | null;
  evidenceSummary?: string | null;
}): string[] {
  const errors: string[] = [];
  if (input.targetVerification !== "VERIFIED") return errors;
  if (!String(input.sourceFiles || "").trim()) {
    errors.push("缺少来源文件（sourceFiles），不能确认为 VERIFIED");
  }
  if (!String(input.evidenceSummary || "").trim()) {
    errors.push("缺少证据摘要（evidenceSummary），不能确认为 VERIFIED");
  }
  return errors;
}

/**
 * 件号公开状态规则：READY 只对 VERIFIED / UNVERIFIED 开放；
 * CONFLICT / REJECTED 以及无效请求一律 HOLD。
 * 本函数是纯函数，供服务端审核动作与回归测试共用。
 */
export function resolvePartNumberPublishStatus(input: {
  targetVerification: string;
  requestedPublish: string;
}): "READY" | "HOLD" {
  const requested = String(input.requestedPublish || "").trim();
  if (requested !== "READY") return "HOLD";
  return input.targetVerification === "VERIFIED" || input.targetVerification === "UNVERIFIED"
    ? "READY"
    : "HOLD";
}
