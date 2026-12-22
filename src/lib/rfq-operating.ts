/**
 * ============================================================================
 * KPY-KNOWLEDGE-RFQ-UNIFIED-IMPL-01 / C-F02
 * 正式经营入口适配层（REAL 门禁）
 * ----------------------------------------------------------------------------
 * 背景：
 *  - 冻结的 rfq-supplier-access.ts 中，供应商对 visibility=PUBLIC 的 RFQ
 *    不校验 businessAuthenticity（历史 TEST 流程的例外），因此
 *    "供应商可访问" ≠ "该 RFQ 属于正式经营"。
 *  - D12：REAL 进入正式经营；TEST/UNKNOWN 保留专用隔离与审计恢复能力。
 *
 * 本层不修改冻结规则，而是在**经营入口**叠加 REAL 门禁：
 *  - 供应商发现/详情、定向邀请/报价提交、采购方比价与选定、导出与相关附件；
 *  - 管理员与发布者本人的审计读取不受影响（由各自入口单独处理）。
 *
 * 使用方式：
 *  - 查询条件用 `OPERATING_RFQ_WHERE`（列表类）；
 *  - 单对象用 `isOperatingRfq` / `requireOperatingRfq`；
 *  - 供应商授权用 `canSupplierOperateRfq`（先 REAL，再调用冻结判定）。
 * ============================================================================
 */
import type { Prisma } from "@prisma/client";
import { canSupplierAccessRfq, type RfqAccessUser } from "@/lib/rfq-supplier-access";

/** 正式经营真实性标记（与 D12 一致）。 */
export const OPERATING_AUTHENTICITY = "REAL" as const;

/** 列表类经营入口的唯一真实性条件。 */
export const OPERATING_AUTHENTICITY_WHERE = {
  businessAuthenticity: OPERATING_AUTHENTICITY,
} satisfies Prisma.RFQWhereInput;

/** 该 RFQ 是否属于正式经营。 */
export function isOperatingRfq(rfq: { businessAuthenticity?: unknown }): boolean {
  return rfq.businessAuthenticity === OPERATING_AUTHENTICITY;
}

/** 历史/未确认记录：仅用于审计与恢复，不进入经营流程。 */
export function isHistoricalRfq(rfq: { businessAuthenticity?: unknown }): boolean {
  return rfq.businessAuthenticity === "TEST" || rfq.businessAuthenticity === "UNKNOWN";
}

/**
 * 供应商经营入口授权：**先**要求 REAL，再使用冻结的可见性判定。
 *
 * 顺序不能反：若先调用冻结判定，PUBLIC 的历史记录会直接放行，
 * 从而把 TEST/UNKNOWN 混入正式报价流程。
 */
export function canSupplierOperateRfq(
  rfq: { visibility: unknown; matchedSuppliers?: unknown; businessAuthenticity?: unknown },
  supplierId: unknown
): boolean {
  if (!isOperatingRfq(rfq)) return false;
  return canSupplierAccessRfq(rfq as { visibility: unknown; matchedSuppliers?: unknown }, supplierId);
}

/** 报价提交/邀请接受等写入口使用：不满足即拒绝（调用方映射为 403/404）。 */
export function assertOperatingRfq(rfq: { businessAuthenticity?: unknown }): void {
  if (!isOperatingRfq(rfq)) {
    const error = new Error("该询价不属于正式经营记录，不能执行报价或选定");
    (error as Error & { code?: string }).code = "RFQ_NOT_OPERATING";
    throw error;
  }
}

/**
 * 采购方经营视图（比价/选定）授权：发布者本人或同企业成员，且必须 REAL。
 * 与冻结的 canBuyerAccessRfq 保持同一归属口径，但额外要求正式经营真实性。
 */
export function canBuyerOperateRfq(
  rfq: { userID?: number | null; companyID?: number | null; businessAuthenticity?: unknown },
  buyer: Pick<RfqAccessUser, "id" | "buyerCompanyId">
): boolean {
  if (!isOperatingRfq(rfq)) return false;
  if (rfq.userID === buyer.id) return true;
  return (
    typeof rfq.companyID === "number" &&
    rfq.companyID > 0 &&
    typeof buyer.buyerCompanyId === "number" &&
    rfq.companyID === buyer.buyerCompanyId
  );
}
